import { Column, Entity, PrimaryColumn } from 'typeorm';
import { DriftIncidentStatus, DriftSeverity } from '../../common/enums';

@Entity('drift_incident')
export class DriftIncident {
  @PrimaryColumn('text')
  id: string;

  @Column('text')
  employeeId: string;

  @Column('text')
  locationId: string;

  @Column('text')
  leaveType: string;

  @Column('real')
  ourHcmBase: number;

  @Column('real')
  hcmValue: number;

  @Column('real')
  unexplainedDelta: number;

  @Column('text')
  severity: DriftSeverity;

  @Column('text')
  status: DriftIncidentStatus;

  @Column('text')
  reconciliationRunId: string;

  @Column('text', { nullable: true })
  resolvedAt: string | null;

  @Column('text', { nullable: true })
  resolvedBy: string | null;

  @Column('text', { nullable: true })
  resolutionNote: string | null;

  @Column('text')
  createdAt: string;

  @Column('text')
  updatedAt: string;
}
