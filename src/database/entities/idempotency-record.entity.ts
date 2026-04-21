import { Column, Entity, PrimaryColumn } from 'typeorm';

/** API-layer idempotency store for mutation deduplication. */
@Entity('idempotency_record')
export class IdempotencyRecord {
  @PrimaryColumn('text')
  id: string; // "{callerId}:{mutationName}:{idempotencyKey}"

  @Column('text')
  callerId: string;

  @Column('text')
  mutationName: string;

  @Column('text')
  idempotencyKey: string;

  @Column('text')
  resultJson: string; // Serialized union result

  @Column('text')
  expiresAt: string;

  @Column('text')
  createdAt: string;
}
