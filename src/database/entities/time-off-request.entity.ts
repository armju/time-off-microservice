import { Column, Entity, PrimaryColumn } from 'typeorm';
import { LeaveType, TimeOffRequestState } from '../../common/enums';

@Entity('time_off_request')
export class TimeOffRequest {
  @PrimaryColumn('text')
  id: string;

  @Column('text')
  employeeId: string;

  @Column('text')
  locationId: string;

  @Column('text')
  leaveType: LeaveType;

  @Column('text')
  startDate: string; // ISO date YYYY-MM-DD

  @Column('text')
  endDate: string;

  @Column('real')
  dayCount: number;

  @Column('text')
  state: TimeOffRequestState;

  @Column('text')
  submittedBy: string;

  @Column('text', { nullable: true })
  approvedBy: string | null;

  @Column('text', { nullable: true })
  reason: string | null;

  @Column('integer')
  version: number;

  /** Client-supplied idempotency key for the submit mutation */
  @Column('text', { unique: true })
  idempotencyKey: string;

  @Column('text')
  createdAt: string;

  @Column('text')
  updatedAt: string;
}
