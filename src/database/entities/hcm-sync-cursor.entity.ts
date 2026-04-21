import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('hcm_sync_cursor')
export class HCMSyncCursor {
  @PrimaryColumn('text')
  resourceScope: string;

  @Column('integer')
  lastClock: number;

  @Column('text')
  lastSyncedAt: string;
}
