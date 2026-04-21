import { Module } from '@nestjs/common';
import { GraphQLModule } from '@nestjs/graphql';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { TypeOrmModule } from '@nestjs/typeorm';
import { join } from 'path';
import { ALL_ENTITIES } from '../database/database.module';
import { TimeOffResolver } from './resolvers/time-off.resolver';
import { BalanceResolver } from './resolvers/balance.resolver';
import { AdminResolver } from './resolvers/admin.resolver';
import { CalendarService } from '../domain/calendar/calendar.service';
import { LedgerService } from '../domain/ledger/ledger.service';
import { DimensionValidatorService } from '../domain/validator/dimension-validator.service';
import { RequestStateMachineService } from '../domain/request/request-state-machine.service';
import { SubmitRequestService } from '../domain/request/submit-request.service';
import { HcmClientService } from '../hcm/hcm-client.service';
import { EventBusService } from '../workers/event-bus.service';
import { InboundSyncService } from '../workers/inbound-sync.service';
import { ReconcilerService } from '../workers/reconciler.service';
import { OutboxWorkerService } from '../workers/outbox-worker.service';

@Module({
  imports: [
    TypeOrmModule.forFeature(ALL_ENTITIES),
    GraphQLModule.forRoot<ApolloDriverConfig>({
      driver: ApolloDriver,
      autoSchemaFile: join(process.cwd(), 'src/graphql/schema.gql'),
      sortSchema: true,
      subscriptions: {
        'graphql-ws': true,
      },
      context: ({ req }) => ({ user: req?.headers?.['x-user-id'] ? { id: req.headers['x-user-id'], role: req.headers['x-user-role'] ?? 'EMPLOYEE' } : null }),
    }),
  ],
  providers: [
    TimeOffResolver,
    BalanceResolver,
    AdminResolver,
    CalendarService,
    LedgerService,
    DimensionValidatorService,
    RequestStateMachineService,
    SubmitRequestService,
    HcmClientService,
    EventBusService,
    InboundSyncService,
    ReconcilerService,
    OutboxWorkerService,
  ],
})
export class AppGraphQLModule {}
