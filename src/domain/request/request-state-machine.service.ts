import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID as uuidv4 } from 'crypto';
import { TimeOffRequest } from '../../database/entities/time-off-request.entity';
import { TimeOffRequestTransition } from '../../database/entities/time-off-request-transition.entity';
import { HCMOutboxEntry } from '../../database/entities/hcm-outbox-entry.entity';
import { LedgerService } from '../ledger/ledger.service';
import {
  LedgerCause,
  OutboxOperation,
  OutboxStatus,
  TimeOffRequestState,
} from '../../common/enums';

export class InvalidTransitionError extends Error {
  constructor(
    public readonly currentState: TimeOffRequestState,
    public readonly attempted: string,
  ) {
    super(`Cannot perform '${attempted}' on request in state ${currentState}`);
  }
}

export class StaleVersionError extends Error {
  constructor(
    public readonly expectedVersion: number,
    public readonly currentVersion: number,
  ) {
    super(`Stale version: expected ${expectedVersion}, got ${currentVersion}`);
  }
}

@Injectable()
export class RequestStateMachineService {
  private readonly logger = new Logger(RequestStateMachineService.name);

  constructor(
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    @InjectRepository(TimeOffRequestTransition)
    private readonly transitionRepo: Repository<TimeOffRequestTransition>,
    @InjectRepository(HCMOutboxEntry)
    private readonly outboxRepo: Repository<HCMOutboxEntry>,
    private readonly ledgerService: LedgerService,
  ) {}

  async approve(
    requestId: string,
    approverId: string,
    expectedVersion: number,
    comment?: string,
  ): Promise<TimeOffRequest> {
    const req = await this.getRequest(requestId);
    this.assertVersion(req, expectedVersion);
    this.assertState(req, TimeOffRequestState.PENDING_APPROVAL, 'approve');

    if (req.submittedBy === approverId && !this.isAdminOverride(approverId)) {
      throw new Error('SELF_APPROVAL_NOT_ALLOWED');
    }

    // Create outbox entry in same logical operation
    const outboxEntry = this.outboxRepo.create({
      id: uuidv4(),
      operation: OutboxOperation.DEDUCT,
      payload: JSON.stringify({
        employeeId: req.employeeId,
        locationId: req.locationId,
        leaveType: req.leaveType,
        days: req.dayCount,
        requestId: req.id,
      }),
      causedByRequestId: req.id,
      status: OutboxStatus.PENDING,
      attempts: 0,
      nextAttemptAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    req.state = TimeOffRequestState.APPROVED_PENDING_HCM;
    req.approvedBy = approverId;
    req.version += 1;
    req.updatedAt = new Date().toISOString();

    await this.requestRepo.save(req);
    await this.outboxRepo.save(outboxEntry);
    await this.recordTransition(req.id, TimeOffRequestState.PENDING_APPROVAL, TimeOffRequestState.APPROVED_PENDING_HCM, approverId, comment);

    return req;
  }

  async reject(
    requestId: string,
    managerId: string,
    expectedVersion: number,
    reason: string,
  ): Promise<TimeOffRequest> {
    const req = await this.getRequest(requestId);
    this.assertVersion(req, expectedVersion);
    this.assertState(req, TimeOffRequestState.PENDING_APPROVAL, 'reject');

    // Release the reservation
    await this.ledgerService.appendEntry({
      employeeId: req.employeeId,
      locationId: req.locationId,
      leaveType: req.leaveType,
      deltaDays: req.dayCount, // positive = credit back
      cause: LedgerCause.REQUEST_REJECTION_RELEASE,
      causedById: req.id,
      causedByType: 'TimeOffRequest',
    });

    const prev = req.state;
    req.state = TimeOffRequestState.REJECTED_BY_MANAGER;
    req.version += 1;
    req.updatedAt = new Date().toISOString();

    await this.requestRepo.save(req);
    await this.recordTransition(req.id, prev, TimeOffRequestState.REJECTED_BY_MANAGER, managerId, reason);

    return req;
  }

  async confirmByHcm(requestId: string, outboxEntryId: string): Promise<TimeOffRequest> {
    const req = await this.getRequest(requestId);
    this.assertState(req, TimeOffRequestState.APPROVED_PENDING_HCM, 'confirmByHcm');

    // Release reservation + record HCM deduction
    await this.ledgerService.appendEntry({
      employeeId: req.employeeId,
      locationId: req.locationId,
      leaveType: req.leaveType,
      deltaDays: req.dayCount,
      cause: LedgerCause.REQUEST_CONFIRMATION_RELEASE,
      causedById: req.id,
      causedByType: 'TimeOffRequest',
    });
    await this.ledgerService.appendEntry({
      employeeId: req.employeeId,
      locationId: req.locationId,
      leaveType: req.leaveType,
      deltaDays: -req.dayCount,
      cause: LedgerCause.HCM_REALTIME_SYNC,
      causedById: outboxEntryId,
      causedByType: 'HCMOutboxEntry',
    });

    const prev = req.state;
    req.state = TimeOffRequestState.CONFIRMED;
    req.version += 1;
    req.updatedAt = new Date().toISOString();

    await this.requestRepo.save(req);
    await this.recordTransition(req.id, prev, TimeOffRequestState.CONFIRMED, null, 'HCM confirmed');

    return req;
  }

  async rejectByHcm(requestId: string): Promise<TimeOffRequest> {
    const req = await this.getRequest(requestId);

    await this.ledgerService.appendEntry({
      employeeId: req.employeeId,
      locationId: req.locationId,
      leaveType: req.leaveType,
      deltaDays: req.dayCount,
      cause: LedgerCause.REQUEST_REJECTION_RELEASE,
      causedById: req.id,
      causedByType: 'TimeOffRequest',
    });

    const prev = req.state;
    req.state = TimeOffRequestState.REJECTED_BY_HCM;
    req.version += 1;
    req.updatedAt = new Date().toISOString();

    await this.requestRepo.save(req);
    await this.recordTransition(req.id, prev, TimeOffRequestState.REJECTED_BY_HCM, null, 'HCM rejected');

    return req;
  }

  async markHcmUnreachable(requestId: string): Promise<TimeOffRequest> {
    const req = await this.getRequest(requestId);

    const prev = req.state;
    req.state = TimeOffRequestState.FAILED_HCM_UNREACHABLE;
    req.version += 1;
    req.updatedAt = new Date().toISOString();

    await this.requestRepo.save(req);
    await this.recordTransition(req.id, prev, TimeOffRequestState.FAILED_HCM_UNREACHABLE, null, 'HCM unreachable after max retries');

    return req;
  }

  async initiateCancellation(
    requestId: string,
    requesterId: string,
    expectedVersion: number,
    reason?: string,
    timezone = 'UTC',
  ): Promise<TimeOffRequest> {
    const req = await this.getRequest(requestId);
    this.assertVersion(req, expectedVersion);
    this.assertState(req, TimeOffRequestState.CONFIRMED, 'cancel');

    const today = new Date().toISOString().slice(0, 10);
    if (req.startDate <= today) {
      throw new Error('CANCELLATION_WINDOW_CLOSED');
    }

    const outboxEntry = this.outboxRepo.create({
      id: uuidv4(),
      operation: OutboxOperation.CREDIT,
      payload: JSON.stringify({
        employeeId: req.employeeId,
        locationId: req.locationId,
        leaveType: req.leaveType,
        days: req.dayCount,
        requestId: req.id,
      }),
      causedByRequestId: req.id,
      status: OutboxStatus.PENDING,
      attempts: 0,
      nextAttemptAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const prev = req.state;
    req.state = TimeOffRequestState.CANCEL_REQUESTED;
    req.version += 1;
    req.updatedAt = new Date().toISOString();

    await this.requestRepo.save(req);
    await this.outboxRepo.save(outboxEntry);
    await this.recordTransition(req.id, prev, TimeOffRequestState.CANCEL_REQUESTED, requesterId, reason);

    return req;
  }

  async confirmCancellation(requestId: string, outboxEntryId: string): Promise<TimeOffRequest> {
    const req = await this.getRequest(requestId);

    await this.ledgerService.appendEntry({
      employeeId: req.employeeId,
      locationId: req.locationId,
      leaveType: req.leaveType,
      deltaDays: req.dayCount,
      cause: LedgerCause.REQUEST_CANCELLATION,
      causedById: req.id,
      causedByType: 'TimeOffRequest',
    });

    const prev = req.state;
    req.state = TimeOffRequestState.CANCELLED;
    req.version += 1;
    req.updatedAt = new Date().toISOString();

    await this.requestRepo.save(req);
    await this.recordTransition(req.id, prev, TimeOffRequestState.CANCELLED, null, 'Cancellation confirmed by HCM');

    return req;
  }

  async markCancelFailed(requestId: string): Promise<TimeOffRequest> {
    const req = await this.getRequest(requestId);

    const prev = req.state;
    req.state = TimeOffRequestState.CANCEL_FAILED;
    req.version += 1;
    req.updatedAt = new Date().toISOString();

    await this.requestRepo.save(req);
    await this.recordTransition(req.id, prev, TimeOffRequestState.CANCEL_FAILED, null, 'HCM unreachable for cancellation');

    return req;
  }

  async getRequest(requestId: string): Promise<TimeOffRequest> {
    const req = await this.requestRepo.findOne({ where: { id: requestId } });
    if (!req) throw new Error(`Request not found: ${requestId}`);
    return req;
  }

  private assertState(req: TimeOffRequest, expected: TimeOffRequestState, action: string): void {
    if (req.state !== expected) {
      throw new InvalidTransitionError(req.state, action);
    }
  }

  private assertVersion(req: TimeOffRequest, expectedVersion: number): void {
    if (req.version !== expectedVersion) {
      throw new StaleVersionError(expectedVersion, req.version);
    }
  }

  private isAdminOverride(_userId: string): boolean {
    return false; // Simplified: no admin override in this scope
  }

  private async recordTransition(
    requestId: string,
    fromState: TimeOffRequestState | null,
    toState: TimeOffRequestState,
    triggeredBy: string | null,
    reason?: string,
  ): Promise<void> {
    const t = this.transitionRepo.create({
      id: uuidv4(),
      requestId,
      fromState,
      toState,
      triggeredBy,
      reason: reason ?? null,
      occurredAt: new Date().toISOString(),
    });
    await this.transitionRepo.save(t);
  }
}
