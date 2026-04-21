import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EmployeeRef } from './entities/employee-ref.entity';
import { TimeOffRequest } from './entities/time-off-request.entity';
import { TimeOffRequestTransition } from './entities/time-off-request-transition.entity';
import { BalanceLedgerEntry } from './entities/balance-ledger-entry.entity';
import { BalanceProjection } from './entities/balance-projection.entity';
import { HCMOutboxEntry } from './entities/hcm-outbox-entry.entity';
import { HCMSyncCursor } from './entities/hcm-sync-cursor.entity';
import { ReconciliationRun } from './entities/reconciliation-run.entity';
import { DriftIncident } from './entities/drift-incident.entity';
import { DimensionProjection } from './entities/dimension-projection.entity';
import { IdempotencyRecord } from './entities/idempotency-record.entity';

export const ALL_ENTITIES = [
  EmployeeRef,
  TimeOffRequest,
  TimeOffRequestTransition,
  BalanceLedgerEntry,
  BalanceProjection,
  HCMOutboxEntry,
  HCMSyncCursor,
  ReconciliationRun,
  DriftIncident,
  DimensionProjection,
  IdempotencyRecord,
];

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'better-sqlite3',
        database: config.get<string>('DATABASE_URL', './data/timeoff.db'),
        entities: ALL_ENTITIES,
        synchronize: true,
        enableWAL: true,
      }),
    }),
    TypeOrmModule.forFeature(ALL_ENTITIES),
  ],
  exports: [TypeOrmModule],
})
export class DatabaseModule {}
