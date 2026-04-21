import { Column, Entity, PrimaryColumn } from 'typeorm';
import { OutboxOperation, OutboxStatus } from '../../common/enums';

@Entity('hcm_outbox_entry')
export class HCMOutboxEntry {
  @PrimaryColumn('text')
  id: string;

  @Column('text')
  operation: OutboxOperation;

  @Column('text')
  payload: string; // JSON

  @Column('text', { nullable: true })
  causedByRequestId: string | null;

  @Column('text')
  status: OutboxStatus;

  @Column('integer', { default: 0 })
  attempts: number;

  @Column('text')
  nextAttemptAt: string;

  @Column('text', { nullable: true })
  lastError: string | null;

  @Column('text', { nullable: true })
  hcmResponseSnapshot: string | null; // JSON

  @Column('text', { nullable: true })
  verifiedAt: string | null;

  @Column('text')
  createdAt: string;

  @Column('text')
  updatedAt: string;
}
