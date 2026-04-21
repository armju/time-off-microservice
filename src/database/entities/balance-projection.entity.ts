import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('balance_projection')
export class BalanceProjection {
  @PrimaryColumn('text')
  employeeId: string;

  @PrimaryColumn('text')
  locationId: string;

  @PrimaryColumn('text')
  leaveType: string;

  @Column('real', { default: 0 })
  hcmBaseDays: number;

  @Column('real', { default: 0 })
  reservedDays: number;

  /** Derived: hcmBaseDays - reservedDays */
  @Column('real', { default: 0 })
  availableDays: number;

  @Column('text', { nullable: true })
  lastLedgerId: string | null;

  @Column('text')
  updatedAt: string;
}
