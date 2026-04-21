import { Column, Entity, PrimaryColumn } from 'typeorm';
import { LedgerCause } from '../../common/enums';

@Entity('balance_ledger_entry')
export class BalanceLedgerEntry {
  @PrimaryColumn('text')
  id: string;

  @Column('text')
  employeeId: string;

  @Column('text')
  locationId: string;

  @Column('text')
  leaveType: string;

  /** Signed decimal stored as real. Positive = credit, negative = debit. */
  @Column('real')
  deltaDays: number;

  @Column('text')
  cause: LedgerCause;

  @Column('text', { nullable: true })
  causedById: string | null;

  @Column('text', { nullable: true })
  causedByType: string | null;

  /** HCM logical clock. Null for user-origin events. */
  @Column('integer', { nullable: true })
  hcmClock: number | null;

  @Column('text')
  createdAt: string;
}
