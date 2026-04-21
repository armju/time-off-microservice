import { Resolver, Query, Mutation, Args, ID, Int, Subscription } from '@nestjs/graphql';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  GqlTimeOffRequest,
  GqlTimeOffRequestTransition,
  GqlEmployee,
  SubmitTimeOffRequestInput,
  ApproveTimeOffRequestInput,
  RejectTimeOffRequestInput,
  CancelTimeOffRequestInput,
  SubmitTimeOffRequestResult,
  ApproveTimeOffRequestResult,
  CancelTimeOffRequestResult,
  GqlTimeOffRequestSubmitted,
  GqlInsufficientBalance,
  GqlInvalidDimensionCombination,
  GqlOverlappingRequest,
  GqlPastDateNotAllowed,
  GqlInvalidDateRange,
  GqlDuplicateIdempotencyKey,
  GqlTimeOffRequestApproved,
  GqlTimeOffRequestApprovalFailed,
  GqlStaleVersion,
  GqlSelfApprovalNotAllowed,
  GqlRequestNotFound,
  GqlTimeOffRequestCancellationInitiated,
  GqlRequestNotCancellable,
  GqlCancellationWindowClosed,
} from '../types/gql-types';
import { TimeOffRequest } from '../../database/entities/time-off-request.entity';
import { TimeOffRequestTransition } from '../../database/entities/time-off-request-transition.entity';
import { EmployeeRef } from '../../database/entities/employee-ref.entity';
import { SubmitRequestService } from '../../domain/request/submit-request.service';
import { RequestStateMachineService, InvalidTransitionError, StaleVersionError } from '../../domain/request/request-state-machine.service';
import { EventBusService } from '../../workers/event-bus.service';
import { LeaveType } from '../../common/enums';

function mapRequest(req: TimeOffRequest, employee: GqlEmployee, transitions: GqlTimeOffRequestTransition[]): GqlTimeOffRequest {
  return {
    id: req.id,
    employee,
    locationId: req.locationId,
    leaveType: req.leaveType as LeaveType,
    startDate: req.startDate,
    endDate: req.endDate,
    dayCount: req.dayCount,
    state: req.state,
    reason: req.reason,
    createdAt: req.createdAt,
    updatedAt: req.updatedAt,
    transitions,
  };
}

@Resolver(() => GqlTimeOffRequest)
export class TimeOffResolver {
  constructor(
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    @InjectRepository(TimeOffRequestTransition)
    private readonly transitionRepo: Repository<TimeOffRequestTransition>,
    @InjectRepository(EmployeeRef)
    private readonly employeeRepo: Repository<EmployeeRef>,
    private readonly submitService: SubmitRequestService,
    private readonly stateMachine: RequestStateMachineService,
    private readonly eventBus: EventBusService,
  ) {}

  // ──────────────────────── Queries ────────────────────────

  @Query(() => GqlTimeOffRequest, { nullable: true })
  async timeOffRequest(@Args('id', { type: () => ID }) id: string): Promise<GqlTimeOffRequest | null> {
    const req = await this.requestRepo.findOne({ where: { id } });
    if (!req) return null;
    return this.hydrateRequest(req);
  }

  @Query(() => [GqlTimeOffRequest])
  async myTimeOffRequests(
    @Args('employeeId', { type: () => ID }) employeeId: string,
  ): Promise<GqlTimeOffRequest[]> {
    const requests = await this.requestRepo.find({ where: { employeeId }, order: { createdAt: 'DESC' } });
    return Promise.all(requests.map((r) => this.hydrateRequest(r)));
  }

  @Query(() => [GqlTimeOffRequest])
  async teamTimeOffRequests(
    @Args('managerId', { type: () => ID }) managerId: string,
  ): Promise<GqlTimeOffRequest[]> {
    const reports = await this.employeeRepo.find({ where: { managerId } });
    const reportIds = reports.map((e) => e.id);
    if (reportIds.length === 0) return [];
    const requests = await this.requestRepo
      .createQueryBuilder('r')
      .where('r.employeeId IN (:...ids)', { ids: reportIds })
      .orderBy('r.createdAt', 'DESC')
      .getMany();
    return Promise.all(requests.map((r) => this.hydrateRequest(r)));
  }

  // ──────────────────────── Mutations ────────────────────────

  @Mutation(() => SubmitTimeOffRequestResult)
  async submitTimeOffRequest(
    @Args('input') input: SubmitTimeOffRequestInput,
  ): Promise<typeof SubmitTimeOffRequestResult> {
    const result = await this.submitService.submit({
      employeeId: input.employeeId,
      locationId: input.locationId,
      leaveType: input.leaveType,
      startDate: input.startDate,
      endDate: input.endDate,
      reason: input.reason,
      submittedBy: input.employeeId,
      idempotencyKey: input.idempotencyKey,
    });

    switch (result.type) {
      case 'SUBMITTED': {
        const gql = await this.hydrateRequest(result.request);
        this.eventBus.emit('request.updated', { requestId: result.request.id });
        this.eventBus.emit('balance.updated', { employeeId: input.employeeId, leaveType: input.leaveType });
        return Object.assign(new GqlTimeOffRequestSubmitted(), { request: gql });
      }
      case 'INSUFFICIENT_BALANCE':
        return Object.assign(new GqlInsufficientBalance(), {
          message: 'Insufficient balance',
          availableDays: result.availableDays,
          requestedDays: result.requestedDays,
          leaveType: result.leaveType,
        });
      case 'INVALID_DIMENSION':
        return Object.assign(new GqlInvalidDimensionCombination(), {
          message: 'Invalid dimension combination',
          employeeId: result.employeeId,
          locationId: result.locationId,
          leaveType: result.leaveType,
        });
      case 'OVERLAPPING_REQUEST':
        return Object.assign(new GqlOverlappingRequest(), {
          message: 'Overlapping request exists',
          overlappingRequestId: result.overlappingRequestId,
        });
      case 'PAST_DATE':
        return Object.assign(new GqlPastDateNotAllowed(), {
          message: 'Start date is in the past',
          earliestAllowedDate: result.earliestAllowedDate,
        });
      case 'INVALID_DATE_RANGE':
        return Object.assign(new GqlInvalidDateRange(), { message: 'Invalid date range: end must be >= start' });
      case 'DUPLICATE_IDEMPOTENCY_KEY':
        return Object.assign(new GqlDuplicateIdempotencyKey(), {
          message: 'Duplicate idempotency key',
          existingRequestId: result.existingRequestId,
        });
    }
  }

  @Mutation(() => ApproveTimeOffRequestResult)
  async approveTimeOffRequest(
    @Args('input') input: ApproveTimeOffRequestInput,
  ): Promise<typeof ApproveTimeOffRequestResult> {
    try {
      const req = await this.stateMachine.approve(
        input.requestId,
        'manager-placeholder',
        input.expectedVersion,
        input.comment,
      );
      const gql = await this.hydrateRequest(req);
      this.eventBus.emit('request.updated', { requestId: req.id });
      return Object.assign(new GqlTimeOffRequestApproved(), { request: gql });
    } catch (err) {
      if (err instanceof StaleVersionError) {
        return Object.assign(new GqlStaleVersion(), {
          message: err.message,
          expectedVersion: err.expectedVersion,
          currentVersion: err.currentVersion,
        });
      }
      if (err instanceof InvalidTransitionError) {
        return Object.assign(new GqlTimeOffRequestApprovalFailed(), {
          message: err.message,
          currentState: err.currentState,
        });
      }
      if (err instanceof Error && err.message === 'SELF_APPROVAL_NOT_ALLOWED') {
        return Object.assign(new GqlSelfApprovalNotAllowed(), { message: 'Self-approval is not allowed' });
      }
      if (err instanceof Error && err.message.startsWith('Request not found')) {
        return Object.assign(new GqlRequestNotFound(), { message: err.message, requestId: input.requestId });
      }
      throw err;
    }
  }

  @Mutation(() => CancelTimeOffRequestResult)
  async cancelTimeOffRequest(
    @Args('input') input: CancelTimeOffRequestInput,
  ): Promise<typeof CancelTimeOffRequestResult> {
    try {
      const req = await this.stateMachine.initiateCancellation(
        input.requestId,
        'requester-placeholder',
        input.expectedVersion,
        input.reason,
      );
      const gql = await this.hydrateRequest(req);
      this.eventBus.emit('request.updated', { requestId: req.id });
      return Object.assign(new GqlTimeOffRequestCancellationInitiated(), { request: gql });
    } catch (err) {
      if (err instanceof StaleVersionError) {
        return Object.assign(new GqlStaleVersion(), {
          message: err.message,
          expectedVersion: err.expectedVersion,
          currentVersion: err.currentVersion,
        });
      }
      if (err instanceof InvalidTransitionError) {
        return Object.assign(new GqlRequestNotCancellable(), {
          message: err.message,
          currentState: err.currentState,
        });
      }
      if (err instanceof Error && err.message === 'CANCELLATION_WINDOW_CLOSED') {
        const req = await this.requestRepo.findOne({ where: { id: input.requestId } });
        return Object.assign(new GqlCancellationWindowClosed(), {
          message: 'Cancellation window is closed — request already started',
          requestStartDate: req?.startDate ?? '',
        });
      }
      if (err instanceof Error && err.message.startsWith('Request not found')) {
        return Object.assign(new GqlRequestNotFound(), { message: err.message, requestId: input.requestId });
      }
      throw err;
    }
  }

  // ──────────────────────── Subscriptions ────────────────────────

  @Subscription(() => GqlTimeOffRequest, {
    filter: (payload: { requestId: string }, variables: { requestId: string }) =>
      payload.requestId === variables.requestId,
    resolve: (payload: { requestId: string; request: GqlTimeOffRequest }) => payload.request,
  })
  timeOffRequestUpdated(@Args('requestId', { type: () => ID }) _requestId: string) {
    const asyncIterator = this.eventBus.asyncIterator<{ requestId: string; request: GqlTimeOffRequest }>('request.updated');
    return asyncIterator;
  }

  // ──────────────────────── Helpers ────────────────────────

  private async hydrateRequest(req: TimeOffRequest): Promise<GqlTimeOffRequest> {
    const employee = await this.employeeRepo.findOne({ where: { id: req.employeeId } });
    const transitions = await this.transitionRepo.find({
      where: { requestId: req.id },
      order: { occurredAt: 'ASC' },
    });

    const gqlEmployee: GqlEmployee = employee
      ? { id: employee.id, locationId: employee.locationId, displayName: employee.displayName }
      : { id: req.employeeId, locationId: req.locationId, displayName: 'Unknown' };

    const gqlTransitions: GqlTimeOffRequestTransition[] = transitions.map((t) => ({
      id: t.id,
      fromState: t.fromState,
      toState: t.toState,
      triggeredBy: t.triggeredBy,
      reason: t.reason,
      occurredAt: t.occurredAt,
    }));

    return mapRequest(req, gqlEmployee, gqlTransitions);
  }
}
