import { Column, Entity, PrimaryColumn } from 'typeorm';
import { TimeOffRequestState } from '../../common/enums';

@Entity('time_off_request_transition')
export class TimeOffRequestTransition {
  @PrimaryColumn('text')
  id: string;

  @Column('text')
  requestId: string;

  @Column('text', { nullable: true })
  fromState: TimeOffRequestState | null;

  @Column('text')
  toState: TimeOffRequestState;

  @Column('text', { nullable: true })
  triggeredBy: string | null;

  @Column('text', { nullable: true })
  reason: string | null;

  @Column('text')
  occurredAt: string;
}
