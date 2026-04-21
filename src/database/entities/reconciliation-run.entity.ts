import { Column, Entity, PrimaryColumn } from 'typeorm';
import { ReconciliationRunStatus, ReconciliationRunType } from '../../common/enums';

@Entity('reconciliation_run')
export class ReconciliationRun {
  @PrimaryColumn('text')
  id: string;

  @Column('text')
  type: ReconciliationRunType;

  @Column('text')
  startedAt: string;

  @Column('text', { nullable: true })
  finishedAt: string | null;

  @Column('integer', { default: 0 })
  recordsChecked: number;

  @Column('integer', { default: 0 })
  recordsWithDrift: number;

  @Column('integer', { default: 0 })
  recordsAutoResolved: number;

  @Column('integer', { default: 0 })
  recordsEscalated: number;

  @Column('real', { nullable: true })
  driftMagnitudeP50: number | null;

  @Column('real', { nullable: true })
  driftMagnitudeP95: number | null;

  @Column('real', { nullable: true })
  driftMagnitudeMax: number | null;

  @Column('text')
  status: ReconciliationRunStatus;
}
