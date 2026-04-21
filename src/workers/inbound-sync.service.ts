import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { HCMSyncCursor } from '../database/entities/hcm-sync-cursor.entity';
import { HcmClientService } from '../hcm/hcm-client.service';
import { LedgerService } from '../domain/ledger/ledger.service';
import { LedgerCause } from '../common/enums';
import { EventBusService } from './event-bus.service';

const BATCH_FULL_SCOPE = 'BATCH_FULL';

@Injectable()
export class InboundSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InboundSyncService.name);
  private intervalHandle: ReturnType<typeof setInterval> | null = null;

  constructor(
    @InjectRepository(HCMSyncCursor)
    private readonly cursorRepo: Repository<HCMSyncCursor>,
    private readonly hcmClient: HcmClientService,
    private readonly ledgerService: LedgerService,
    private readonly eventBus: EventBusService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    const intervalMs = this.config.get<number>('BATCH_SYNC_INTERVAL_MS', 900_000);
    this.intervalHandle = setInterval(() => this.ingestBatch(), intervalMs);
  }

  onModuleDestroy() {
    if (this.intervalHandle) clearInterval(this.intervalHandle);
  }

  /** Fetch and ingest a full batch from HCM. Returns count of records processed. */
  async ingestBatch(): Promise<number> {
    const batch = await this.hcmClient.fetchBatch();

    const cursor = await this.getCursor(BATCH_FULL_SCOPE);

    // C7: stale-snapshot rejection
    if (batch.snapshotClock <= cursor.lastClock) {
      this.logger.warn(`Stale batch rejected: got clock ${batch.snapshotClock}, last known ${cursor.lastClock}`);
      this.eventBus.emit('metrics', { name: 'batch_stale_rejected', inc: 1 });
      return 0;
    }

    let processed = 0;
    const CHUNK_SIZE = 500;

    for (let i = 0; i < batch.records.length; i += CHUNK_SIZE) {
      const chunk = batch.records.slice(i, i + CHUNK_SIZE);
      for (const record of chunk) {
        const tuple = {
          employeeId: record.employeeId,
          locationId: record.locationId,
          leaveType: record.leaveType,
        };

        // Check per-record clock (C7)
        const lastHcmClock = await this.ledgerService.getLastHcmClock(tuple);
        if (record.clock <= lastHcmClock) {
          this.logger.debug(`Skipping stale record for ${record.employeeId}/${record.leaveType} clock ${record.clock}`);
          continue;
        }

        const fold = await this.ledgerService.foldLedger(tuple);
        const delta = record.balance - fold.hcmBase;

        if (Math.abs(delta) > 0.001) {
          await this.ledgerService.appendEntry({
            ...tuple,
            deltaDays: delta,
            cause: LedgerCause.HCM_BATCH_SYNC,
            causedById: `batch-${batch.snapshotClock}`,
            causedByType: 'HcmBatch',
            hcmClock: record.clock,
          });
          this.eventBus.emit('balance.updated', { employeeId: record.employeeId, leaveType: record.leaveType });
        }
        processed++;
      }
    }

    await this.saveCursor(BATCH_FULL_SCOPE, batch.snapshotClock);
    this.logger.log(`Batch sync complete: ${processed} records processed, clock=${batch.snapshotClock}`);
    return processed;
  }

  /** Apply a single realtime HCM read to the ledger (C3, C7). */
  async applyRealtimeRead(
    employeeId: string,
    locationId: string,
    leaveType: string,
    hcmValue: number,
    hcmClock: number,
  ): Promise<void> {
    const tuple = { employeeId, locationId, leaveType };
    const lastHcmClock = await this.ledgerService.getLastHcmClock(tuple);

    if (hcmClock < lastHcmClock) {
      this.logger.debug(`Out-of-order realtime read discarded for ${employeeId}/${leaveType}`);
      return;
    }

    const fold = await this.ledgerService.foldLedger(tuple);
    const delta = hcmValue - fold.hcmBase;

    if (Math.abs(delta) > 0.001) {
      await this.ledgerService.appendEntry({
        ...tuple,
        deltaDays: delta,
        cause: LedgerCause.HCM_REALTIME_SYNC,
        causedById: `realtime-${Date.now()}`,
        causedByType: 'HcmRealtime',
        hcmClock,
      });
      this.eventBus.emit('balance.updated', { employeeId, leaveType });
    }
  }

  private async getCursor(scope: string): Promise<{ lastClock: number }> {
    const cursor = await this.cursorRepo.findOne({ where: { resourceScope: scope } });
    return { lastClock: cursor?.lastClock ?? 0 };
  }

  private async saveCursor(scope: string, clock: number): Promise<void> {
    await this.cursorRepo.save({
      resourceScope: scope,
      lastClock: clock,
      lastSyncedAt: new Date().toISOString(),
    });
  }
}
