import { Resolver, Query, Args, ID } from '@nestjs/graphql';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { GqlBalance, GqlEmployee } from '../types/gql-types';
import { EmployeeRef } from '../../database/entities/employee-ref.entity';
import { BalanceProjection } from '../../database/entities/balance-projection.entity';
import { HCMSyncCursor } from '../../database/entities/hcm-sync-cursor.entity';
import { LedgerService } from '../../domain/ledger/ledger.service';
import { HcmClientService } from '../../hcm/hcm-client.service';
import { InboundSyncService } from '../../workers/inbound-sync.service';
import { BalanceFreshness, LeaveType } from '../../common/enums';
import { registerEnumType } from '@nestjs/graphql';

registerEnumType(BalanceFreshness, { name: 'BalanceFreshness' });

@Resolver(() => GqlBalance)
export class BalanceResolver {
  constructor(
    @InjectRepository(EmployeeRef)
    private readonly employeeRepo: Repository<EmployeeRef>,
    @InjectRepository(BalanceProjection)
    private readonly projectionRepo: Repository<BalanceProjection>,
    @InjectRepository(HCMSyncCursor)
    private readonly cursorRepo: Repository<HCMSyncCursor>,
    private readonly ledgerService: LedgerService,
    private readonly hcmClient: HcmClientService,
    private readonly inboundSync: InboundSyncService,
  ) {}

  @Query(() => GqlBalance)
  async myBalance(
    @Args('employeeId', { type: () => ID }) employeeId: string,
    @Args('leaveType', { type: () => LeaveType }) leaveType: LeaveType,
    @Args('freshness', { type: () => BalanceFreshness, defaultValue: BalanceFreshness.LOCAL_LATEST })
    freshness: BalanceFreshness,
  ): Promise<GqlBalance> {
    const employee = await this.employeeRepo.findOne({ where: { id: employeeId } });
    const locationId = employee?.locationId ?? 'unknown';

    if (freshness === BalanceFreshness.HCM_VERIFIED) {
      const hcmResult = await this.hcmClient.getBalance(employeeId, locationId, leaveType);
      await this.inboundSync.applyRealtimeRead(employeeId, locationId, leaveType, hcmResult.balance, hcmResult.clock);
    }

    const proj = await this.ledgerService.getProjection({ employeeId, locationId, leaveType });
    const cursor = await this.cursorRepo.findOne({ where: { resourceScope: 'BATCH_FULL' } });

    return {
      employee: employee
        ? { id: employee.id, locationId: employee.locationId, displayName: employee.displayName }
        : { id: employeeId, locationId, displayName: 'Unknown' },
      locationId,
      leaveType,
      hcmBaseDays: proj?.hcmBaseDays ?? 0,
      reservedDays: proj?.reservedDays ?? 0,
      availableDays: proj?.availableDays ?? 0,
      lastSyncedAt: cursor?.lastSyncedAt ?? new Date().toISOString(),
      freshness,
    };
  }

  @Query(() => [GqlBalance])
  async allBalances(
    @Args('employeeId', { type: () => ID }) employeeId: string,
  ): Promise<GqlBalance[]> {
    const employee = await this.employeeRepo.findOne({ where: { id: employeeId } });
    const projections = await this.projectionRepo.find({ where: { employeeId } });
    const cursor = await this.cursorRepo.findOne({ where: { resourceScope: 'BATCH_FULL' } });

    return projections.map((p) => ({
      employee: employee
        ? { id: employee.id, locationId: employee.locationId, displayName: employee.displayName }
        : { id: employeeId, locationId: p.locationId, displayName: 'Unknown' },
      locationId: p.locationId,
      leaveType: p.leaveType as LeaveType,
      hcmBaseDays: p.hcmBaseDays,
      reservedDays: p.reservedDays,
      availableDays: p.availableDays,
      lastSyncedAt: cursor?.lastSyncedAt ?? new Date().toISOString(),
      freshness: BalanceFreshness.LOCAL_LATEST,
    }));
  }
}
