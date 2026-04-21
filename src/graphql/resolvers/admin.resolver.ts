import { Resolver, Query, Mutation, Args, ID, Float } from '@nestjs/graphql';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ObjectType, Field, Int } from '@nestjs/graphql';
import { DriftIncident } from '../../database/entities/drift-incident.entity';
import { ReconciliationRun } from '../../database/entities/reconciliation-run.entity';
import { ReconcilerService } from '../../workers/reconciler.service';
import { DriftIncidentStatus, DriftSeverity, ReconciliationRunStatus, ReconciliationRunType } from '../../common/enums';
import { registerEnumType } from '@nestjs/graphql';

registerEnumType(DriftIncidentStatus, { name: 'DriftIncidentStatus' });
registerEnumType(DriftSeverity, { name: 'DriftSeverity' });
registerEnumType(ReconciliationRunStatus, { name: 'ReconciliationRunStatus' });
registerEnumType(ReconciliationRunType, { name: 'ReconciliationRunType' });

@ObjectType()
class GqlDriftIncident {
  @Field(() => ID) id: string;
  @Field() employeeId: string;
  @Field() locationId: string;
  @Field() leaveType: string;
  @Field(() => Float) ourHcmBase: number;
  @Field(() => Float) hcmValue: number;
  @Field(() => Float) unexplainedDelta: number;
  @Field(() => DriftSeverity) severity: DriftSeverity;
  @Field(() => DriftIncidentStatus) status: DriftIncidentStatus;
  @Field() reconciliationRunId: string;
  @Field({ nullable: true }) resolvedAt?: string;
  @Field() createdAt: string;
}

@ObjectType()
class GqlReconciliationRun {
  @Field(() => ID) id: string;
  @Field(() => ReconciliationRunType) type: ReconciliationRunType;
  @Field() startedAt: string;
  @Field({ nullable: true }) finishedAt?: string;
  @Field(() => Int) recordsChecked: number;
  @Field(() => Int) recordsWithDrift: number;
  @Field(() => Int) recordsAutoResolved: number;
  @Field(() => Int) recordsEscalated: number;
  @Field(() => ReconciliationRunStatus) status: ReconciliationRunStatus;
}

@Resolver()
export class AdminResolver {
  constructor(
    @InjectRepository(DriftIncident)
    private readonly incidentRepo: Repository<DriftIncident>,
    @InjectRepository(ReconciliationRun)
    private readonly runRepo: Repository<ReconciliationRun>,
    private readonly reconciler: ReconcilerService,
  ) {}

  @Query(() => [GqlDriftIncident])
  async driftIncidents(
    @Args('status', { type: () => DriftIncidentStatus, nullable: true }) status?: DriftIncidentStatus,
  ): Promise<GqlDriftIncident[]> {
    const where = status ? { status } : {};
    const incidents = await this.incidentRepo.find({ where, order: { createdAt: 'DESC' } });
    return incidents.map((i) => ({
      id: i.id,
      employeeId: i.employeeId,
      locationId: i.locationId,
      leaveType: i.leaveType,
      ourHcmBase: i.ourHcmBase,
      hcmValue: i.hcmValue,
      unexplainedDelta: i.unexplainedDelta,
      severity: i.severity,
      status: i.status,
      reconciliationRunId: i.reconciliationRunId,
      resolvedAt: i.resolvedAt ?? undefined,
      createdAt: i.createdAt,
    }));
  }

  @Query(() => [GqlReconciliationRun])
  async reconciliationRuns(): Promise<GqlReconciliationRun[]> {
    const runs = await this.runRepo.find({ order: { startedAt: 'DESC' } });
    return runs.map((r) => ({
      id: r.id,
      type: r.type,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt ?? undefined,
      recordsChecked: r.recordsChecked,
      recordsWithDrift: r.recordsWithDrift,
      recordsAutoResolved: r.recordsAutoResolved,
      recordsEscalated: r.recordsEscalated,
      status: r.status,
    }));
  }

  @Mutation(() => Boolean)
  async triggerReconciliation(): Promise<boolean> {
    await this.reconciler.reconcileSweep();
    return true;
  }

  @Mutation(() => Boolean)
  async resolveDriftIncident(
    @Args('incidentId', { type: () => ID }) incidentId: string,
    @Args('resolvedBy') resolvedBy: string,
    @Args('note') note: string,
    @Args('correctionDelta', { type: () => Float, nullable: true }) correctionDelta?: number,
  ): Promise<boolean> {
    await this.reconciler.resolveDriftIncident(incidentId, resolvedBy, note, correctionDelta);
    return true;
  }
}
