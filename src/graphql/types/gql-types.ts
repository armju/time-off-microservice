import { ObjectType, Field, ID, Float, Int, InputType, createUnionType, InterfaceType } from '@nestjs/graphql';
import { LeaveType, TimeOffRequestState, BalanceFreshness } from '../../common/enums';
import { registerEnumType } from '@nestjs/graphql';

registerEnumType(LeaveType, { name: 'LeaveType' });
registerEnumType(TimeOffRequestState, { name: 'TimeOffRequestState' });
registerEnumType(BalanceFreshness, { name: 'BalanceFreshness' });

// ──────────────────────── Core types ────────────────────────

@ObjectType()
export class GqlEmployee {
  @Field(() => ID)
  id: string;

  @Field()
  locationId: string;

  @Field()
  displayName: string;
}

@ObjectType()
export class GqlBalance {
  @Field(() => GqlEmployee)
  employee: GqlEmployee;

  @Field()
  locationId: string;

  @Field(() => LeaveType)
  leaveType: LeaveType;

  @Field(() => Float)
  hcmBaseDays: number;

  @Field(() => Float)
  reservedDays: number;

  @Field(() => Float)
  availableDays: number;

  @Field()
  lastSyncedAt: string;

  @Field(() => BalanceFreshness)
  freshness: BalanceFreshness;
}

@ObjectType()
export class GqlTimeOffRequestTransition {
  @Field(() => ID)
  id: string;

  @Field(() => TimeOffRequestState, { nullable: true })
  fromState: TimeOffRequestState | null;

  @Field(() => TimeOffRequestState)
  toState: TimeOffRequestState;

  @Field(() => String, { nullable: true })
  triggeredBy: string | null;

  @Field(() => String, { nullable: true })
  reason: string | null;

  @Field()
  occurredAt: string;
}

@ObjectType()
export class GqlTimeOffRequest {
  @Field(() => ID)
  id: string;

  @Field(() => GqlEmployee)
  employee: GqlEmployee;

  @Field()
  locationId: string;

  @Field(() => LeaveType)
  leaveType: LeaveType;

  @Field()
  startDate: string;

  @Field()
  endDate: string;

  @Field(() => Float)
  dayCount: number;

  @Field(() => TimeOffRequestState)
  state: TimeOffRequestState;

  @Field(() => String, { nullable: true })
  reason: string | null;

  @Field()
  createdAt: string;

  @Field()
  updatedAt: string;

  @Field(() => [GqlTimeOffRequestTransition])
  transitions: GqlTimeOffRequestTransition[];
}

// ──────────────────────── Error union types ────────────────────────

@ObjectType()
export class GqlTimeOffRequestSubmitted {
  @Field(() => GqlTimeOffRequest)
  request: GqlTimeOffRequest;
}

@ObjectType()
export class GqlInsufficientBalance {
  @Field()
  message: string;

  @Field(() => Float)
  availableDays: number;

  @Field(() => Float)
  requestedDays: number;

  @Field(() => LeaveType)
  leaveType: LeaveType;
}

@ObjectType()
export class GqlInvalidDimensionCombination {
  @Field()
  message: string;

  @Field()
  employeeId: string;

  @Field()
  locationId: string;

  @Field(() => LeaveType)
  leaveType: LeaveType;
}

@ObjectType()
export class GqlOverlappingRequest {
  @Field()
  message: string;

  @Field(() => ID)
  overlappingRequestId: string;
}

@ObjectType()
export class GqlPastDateNotAllowed {
  @Field()
  message: string;

  @Field()
  earliestAllowedDate: string;
}

@ObjectType()
export class GqlInvalidDateRange {
  @Field()
  message: string;
}

@ObjectType()
export class GqlDuplicateIdempotencyKey {
  @Field()
  message: string;

  @Field(() => ID)
  existingRequestId: string;
}

@ObjectType()
export class GqlTimeOffRequestApproved {
  @Field(() => GqlTimeOffRequest)
  request: GqlTimeOffRequest;
}

@ObjectType()
export class GqlTimeOffRequestApprovalFailed {
  @Field()
  message: string;

  @Field(() => TimeOffRequestState)
  currentState: TimeOffRequestState;
}

@ObjectType()
export class GqlStaleVersion {
  @Field()
  message: string;

  @Field(() => Int)
  expectedVersion: number;

  @Field(() => Int)
  currentVersion: number;
}

@ObjectType()
export class GqlSelfApprovalNotAllowed {
  @Field()
  message: string;
}

@ObjectType()
export class GqlRequestNotFound {
  @Field()
  message: string;

  @Field(() => ID)
  requestId: string;
}

@ObjectType()
export class GqlTimeOffRequestCancellationInitiated {
  @Field(() => GqlTimeOffRequest)
  request: GqlTimeOffRequest;
}

@ObjectType()
export class GqlRequestNotCancellable {
  @Field()
  message: string;

  @Field(() => TimeOffRequestState)
  currentState: TimeOffRequestState;
}

@ObjectType()
export class GqlCancellationWindowClosed {
  @Field()
  message: string;

  @Field()
  requestStartDate: string;
}

// ──────────────────────── Input types ────────────────────────

@InputType()
export class SubmitTimeOffRequestInput {
  @Field(() => ID)
  employeeId: string;

  @Field()
  locationId: string;

  @Field(() => LeaveType)
  leaveType: LeaveType;

  @Field()
  startDate: string;

  @Field()
  endDate: string;

  @Field(() => String, { nullable: true })
  reason?: string;

  @Field(() => ID)
  idempotencyKey: string;
}

@InputType()
export class ApproveTimeOffRequestInput {
  @Field(() => ID)
  requestId: string;

  @Field(() => Int)
  expectedVersion: number;

  @Field(() => String, { nullable: true })
  comment?: string;

  @Field(() => ID)
  idempotencyKey: string;
}

@InputType()
export class RejectTimeOffRequestInput {
  @Field(() => ID)
  requestId: string;

  @Field(() => Int)
  expectedVersion: number;

  @Field()
  reason: string;

  @Field(() => ID)
  idempotencyKey: string;
}

@InputType()
export class CancelTimeOffRequestInput {
  @Field(() => ID)
  requestId: string;

  @Field(() => Int)
  expectedVersion: number;

  @Field(() => String, { nullable: true })
  reason?: string;

  @Field(() => ID)
  idempotencyKey: string;
}

// ──────────────────────── Union result types ────────────────────────

export const SubmitTimeOffRequestResult = createUnionType({
  name: 'SubmitTimeOffRequestResult',
  types: () => [
    GqlTimeOffRequestSubmitted,
    GqlInsufficientBalance,
    GqlInvalidDimensionCombination,
    GqlOverlappingRequest,
    GqlPastDateNotAllowed,
    GqlInvalidDateRange,
    GqlDuplicateIdempotencyKey,
  ] as const,
});

export const ApproveTimeOffRequestResult = createUnionType({
  name: 'ApproveTimeOffRequestResult',
  types: () => [
    GqlTimeOffRequestApproved,
    GqlTimeOffRequestApprovalFailed,
    GqlStaleVersion,
    GqlSelfApprovalNotAllowed,
    GqlRequestNotFound,
    GqlDuplicateIdempotencyKey,
  ] as const,
});

export const CancelTimeOffRequestResult = createUnionType({
  name: 'CancelTimeOffRequestResult',
  types: () => [
    GqlTimeOffRequestCancellationInitiated,
    GqlRequestNotCancellable,
    GqlCancellationWindowClosed,
    GqlStaleVersion,
    GqlRequestNotFound,
    GqlDuplicateIdempotencyKey,
  ] as const,
});
