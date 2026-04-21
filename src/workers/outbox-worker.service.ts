import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { HCMOutboxEntry } from '../database/entities/hcm-outbox-entry.entity';
import { OutboxStatus } from '../common/enums';
import { HcmClientService, HcmPermanentError, HcmRetryableError } from '../hcm/hcm-client.service';
import { RequestStateMachineService } from '../domain/request/request-state-machine.service';
import { LedgerService } from '../domain/ledger/ledger.service';
import { EventBusService } from './event-bus.service';

const MAX_ATTEMPTS = 8;

@Injectable()
export class OutboxWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxWorkerService.name);
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    @InjectRepository(HCMOutboxEntry)
    private readonly outboxRepo: Repository<HCMOutboxEntry>,
    private readonly hcmClient: HcmClientService,
    private readonly stateMachine: RequestStateMachineService,
    private readonly ledgerService: LedgerService,
    private readonly eventBus: EventBusService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    const tickMs = this.config.get<number>('OUTBOX_WORKER_TICK_MS', 500);
    this.intervalHandle = setInterval(() => this.tick(), tickMs);
  }

  onModuleDestroy() {
    if (this.intervalHandle) clearInterval(this.intervalHandle);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.processNext();
    } catch (err) {
      this.logger.error('Outbox worker tick error', err);
    } finally {
      this.running = false;
    }
  }

  async processNext(): Promise<boolean> {
    const entry = await this.claimNext();
    if (!entry) return false;
    await this.processEntry(entry);
    return true;
  }

  private async claimNext(): Promise<HCMOutboxEntry | null> {
    const now = new Date().toISOString();
    // SQLite serializes writes so BEGIN IMMEDIATE is implicit via TypeORM transaction
    const entry = await this.outboxRepo
      .createQueryBuilder('e')
      .where('e.status IN (:...statuses)', { statuses: [OutboxStatus.PENDING, OutboxStatus.FAILED_RETRYABLE] })
      .andWhere('e.nextAttemptAt <= :now', { now })
      .orderBy('e.nextAttemptAt', 'ASC')
      .limit(1)
      .getOne();

    if (!entry) return null;

    await this.outboxRepo.update(entry.id, {
      status: OutboxStatus.IN_FLIGHT,
      attempts: entry.attempts + 1,
      updatedAt: new Date().toISOString(),
    });

    entry.status = OutboxStatus.IN_FLIGHT;
    entry.attempts += 1;
    return entry;
  }

  private async processEntry(entry: HCMOutboxEntry): Promise<void> {
    const payload = JSON.parse(entry.payload) as {
      employeeId: string;
      locationId: string;
      leaveType: string;
      days: number;
      requestId: string;
    };

    try {
      // Capture pre-write HCM base from ledger projection (needed for verification)
      const projection = await this.ledgerService.getProjection({
        employeeId: payload.employeeId,
        locationId: payload.locationId,
        leaveType: payload.leaveType,
      });
      const preWriteHcmBase = projection?.hcmBaseDays ?? 0;

      let hcmResponse: { balance: number; clock: number };

      if (entry.operation === 'DEDUCT') {
        hcmResponse = await this.hcmClient.deduct(
          payload.employeeId,
          payload.locationId,
          payload.leaveType,
          payload.days,
          entry.id,
        );
      } else {
        hcmResponse = await this.hcmClient.credit(
          payload.employeeId,
          payload.locationId,
          payload.leaveType,
          payload.days,
          entry.id,
        );
      }

      // Post-write verification (C2)
      const verificationResult = await this.verifyReadAfterWrite(entry, payload, preWriteHcmBase);

      if (verificationResult === 'VERIFIED_OK') {
        await this.markSucceeded(entry, hcmResponse);
        if (payload.requestId) {
          if (entry.operation === 'DEDUCT') {
            await this.stateMachine.confirmByHcm(payload.requestId, entry.id);
          } else {
            await this.stateMachine.confirmCancellation(payload.requestId, entry.id);
          }
          this.eventBus.emit('request.updated', { requestId: payload.requestId });
          this.eventBus.emit('balance.updated', { employeeId: payload.employeeId, leaveType: payload.leaveType });
        }
      } else if (verificationResult === 'VERIFIED_HCM_DID_NOT_APPLY') {
        this.logger.warn(`HCM silent no-op for outbox ${entry.id} (C2)`);
        await this.scheduleRetry(entry, 'SILENT_NO_OP');
      } else {
        // VERIFIED_HCM_APPLIED_WRONG_VALUE
        this.logger.error(`HCM applied wrong value for outbox ${entry.id} — escalating`);
        await this.markNeedsManual(entry, 'HCM_MISAPPLIED');
        if (payload.requestId) {
          await this.stateMachine.markHcmUnreachable(payload.requestId);
        }
      }
    } catch (err) {
      if (err instanceof HcmPermanentError) {
        await this.markFailed(entry, String(err.message));
        if (payload.requestId) {
          await this.stateMachine.rejectByHcm(payload.requestId);
        }
      } else if (err instanceof HcmRetryableError || err instanceof Error) {
        if (entry.attempts >= MAX_ATTEMPTS) {
          await this.markNeedsManual(entry, String(err.message));
          if (payload.requestId) {
            await this.stateMachine.markHcmUnreachable(payload.requestId);
          }
        } else {
          await this.scheduleRetry(entry, String(err.message));
        }
      }
    }
  }

  private async verifyReadAfterWrite(
    entry: HCMOutboxEntry,
    payload: { employeeId: string; locationId: string; leaveType: string; days: number },
    preWriteHcmBase: number,
  ): Promise<'VERIFIED_OK' | 'VERIFIED_HCM_DID_NOT_APPLY' | 'VERIFIED_HCM_APPLIED_WRONG_VALUE'> {
    try {
      const expectedDelta = entry.operation === 'DEDUCT' ? -payload.days : payload.days;
      const expectedBalance = preWriteHcmBase + expectedDelta;

      const actual = await this.hcmClient.getBalance(payload.employeeId, payload.locationId, payload.leaveType);

      if (Math.abs(actual.balance - expectedBalance) < 0.01) return 'VERIFIED_OK';
      if (Math.abs(actual.balance - preWriteHcmBase) < 0.01) return 'VERIFIED_HCM_DID_NOT_APPLY';
      return 'VERIFIED_HCM_APPLIED_WRONG_VALUE';
    } catch {
      // If verification read fails, treat as retryable
      return 'VERIFIED_HCM_DID_NOT_APPLY';
    }
  }

  private async markSucceeded(entry: HCMOutboxEntry, response: { balance: number; clock: number }): Promise<void> {
    await this.outboxRepo.update(entry.id, {
      status: OutboxStatus.SUCCEEDED,
      hcmResponseSnapshot: JSON.stringify(response),
      verifiedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  private async scheduleRetry(entry: HCMOutboxEntry, reason: string): Promise<void> {
    const backoffMs = Math.min(Math.pow(2, entry.attempts) * 500 + Math.random() * 200, 5 * 60 * 1000);
    const nextAttemptAt = new Date(Date.now() + backoffMs).toISOString();
    await this.outboxRepo.update(entry.id, {
      status: OutboxStatus.FAILED_RETRYABLE,
      lastError: reason,
      nextAttemptAt,
      updatedAt: new Date().toISOString(),
    });
  }

  private async markFailed(entry: HCMOutboxEntry, reason: string): Promise<void> {
    await this.outboxRepo.update(entry.id, {
      status: OutboxStatus.FAILED_PERMANENT,
      lastError: reason,
      updatedAt: new Date().toISOString(),
    });
  }

  private async markNeedsManual(entry: HCMOutboxEntry, reason: string): Promise<void> {
    await this.outboxRepo.update(entry.id, {
      status: OutboxStatus.NEEDS_MANUAL,
      lastError: reason,
      updatedAt: new Date().toISOString(),
    });
  }
}
