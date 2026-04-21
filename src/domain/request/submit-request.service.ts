import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID as uuidv4 } from 'crypto';
import { TimeOffRequest } from '../../database/entities/time-off-request.entity';
import { BalanceProjection } from '../../database/entities/balance-projection.entity';
import { LedgerService } from '../ledger/ledger.service';
import { CalendarService } from '../calendar/calendar.service';
import { DimensionValidatorService } from '../validator/dimension-validator.service';
import { LedgerCause, LeaveType, TimeOffRequestState } from '../../common/enums';

export type SubmitResult =
  | { type: 'SUBMITTED'; request: TimeOffRequest }
  | { type: 'INSUFFICIENT_BALANCE'; availableDays: number; requestedDays: number; leaveType: string }
  | { type: 'INVALID_DIMENSION'; employeeId: string; locationId: string; leaveType: string }
  | { type: 'OVERLAPPING_REQUEST'; overlappingRequestId: string }
  | { type: 'PAST_DATE'; earliestAllowedDate: string }
  | { type: 'INVALID_DATE_RANGE' }
  | { type: 'DUPLICATE_IDEMPOTENCY_KEY'; existingRequestId: string };

@Injectable()
export class SubmitRequestService {
  constructor(
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    @InjectRepository(BalanceProjection)
    private readonly projectionRepo: Repository<BalanceProjection>,
    private readonly ledgerService: LedgerService,
    private readonly calendarService: CalendarService,
    private readonly dimensionValidator: DimensionValidatorService,
  ) {}

  async submit(input: {
    employeeId: string;
    locationId: string;
    leaveType: string;
    startDate: string;
    endDate: string;
    reason?: string;
    submittedBy: string;
    idempotencyKey: string;
  }): Promise<SubmitResult> {
    // Check idempotency
    const existing = await this.requestRepo.findOne({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) {
      return { type: 'DUPLICATE_IDEMPOTENCY_KEY', existingRequestId: existing.id };
    }

    // Validate date range
    if (!this.calendarService.isValidRange(input.startDate, input.endDate)) {
      return { type: 'INVALID_DATE_RANGE' };
    }

    // Get timezone for the dimension
    const timezone = await this.dimensionValidator.getTimezone({
      employeeId: input.employeeId,
      locationId: input.locationId,
      leaveType: input.leaveType,
    });

    // Check past date (C10)
    if (this.calendarService.isDateInPast(input.startDate, timezone)) {
      return {
        type: 'PAST_DATE',
        earliestAllowedDate: this.calendarService.earliestAllowedDate(timezone),
      };
    }

    // Validate dimension combination (C8)
    const isValidDimension = await this.dimensionValidator.isValid({
      employeeId: input.employeeId,
      locationId: input.locationId,
      leaveType: input.leaveType,
    });
    if (!isValidDimension) {
      return {
        type: 'INVALID_DIMENSION',
        employeeId: input.employeeId,
        locationId: input.locationId,
        leaveType: input.leaveType,
      };
    }

    // Count days (server-side, never trust client)
    const dayCount = this.calendarService.countDays(input.startDate, input.endDate);

    // Check for overlapping active requests
    const overlapping = await this.findOverlapping(input.employeeId, input.startDate, input.endDate);
    if (overlapping) {
      return { type: 'OVERLAPPING_REQUEST', overlappingRequestId: overlapping.id };
    }

    // Check balance (I1)
    const projection = await this.ledgerService.getProjection({
      employeeId: input.employeeId,
      locationId: input.locationId,
      leaveType: input.leaveType,
    });
    const available = projection?.availableDays ?? 0;
    if (available < dayCount) {
      return {
        type: 'INSUFFICIENT_BALANCE',
        availableDays: available,
        requestedDays: dayCount,
        leaveType: input.leaveType,
      };
    }

    // Create request + reservation in a single logical operation
    const requestId = uuidv4();
    const now = new Date().toISOString();
    const request = this.requestRepo.create({
      id: requestId,
      employeeId: input.employeeId,
      locationId: input.locationId,
      leaveType: input.leaveType as LeaveType,
      startDate: input.startDate,
      endDate: input.endDate,
      dayCount,
      state: TimeOffRequestState.PENDING_APPROVAL,
      submittedBy: input.submittedBy,
      approvedBy: null,
      reason: input.reason ?? null,
      version: 0,
      idempotencyKey: input.idempotencyKey,
      createdAt: now,
      updatedAt: now,
    });

    await this.requestRepo.save(request);

    // Append reservation ledger entry (negative delta)
    await this.ledgerService.appendEntry({
      employeeId: input.employeeId,
      locationId: input.locationId,
      leaveType: input.leaveType,
      deltaDays: -dayCount,
      cause: LedgerCause.REQUEST_RESERVATION,
      causedById: requestId,
      causedByType: 'TimeOffRequest',
    });

    return { type: 'SUBMITTED', request };
  }

  private async findOverlapping(
    employeeId: string,
    startDate: string,
    endDate: string,
  ): Promise<TimeOffRequest | null> {
    const activeStates = [
      TimeOffRequestState.PENDING_APPROVAL,
      TimeOffRequestState.APPROVED_PENDING_HCM,
      TimeOffRequestState.CONFIRMED,
      TimeOffRequestState.CANCEL_REQUESTED,
    ];

    const candidates = await this.requestRepo
      .createQueryBuilder('r')
      .where('r.employeeId = :employeeId', { employeeId })
      .andWhere('r.state IN (:...states)', { states: activeStates })
      .andWhere('r.startDate <= :endDate AND r.endDate >= :startDate', { startDate, endDate })
      .getOne();

    return candidates ?? null;
  }
}
