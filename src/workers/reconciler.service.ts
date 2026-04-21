import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID as uuidv4 } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { ReconciliationRun } from '../database/entities/reconciliation-run.entity';
import { DriftIncident } from '../database/entities/drift-incident.entity';
import { HCMOutboxEntry } from '../database/entities/hcm-outbox-entry.entity';
import { LedgerService } from '../domain/ledger/ledger.service';
import { HcmClientService } from '../hcm/hcm-client.service';
import {
  DriftIncidentStatus,
  DriftSeverity,
  OutboxOperation,
  OutboxStatus,
  LedgerCause,
  ReconciliationRunStatus,
  ReconciliationRunType,
} from '../common/enums';
import { EventBusService } from './event-bus.service';

@Injectable()
export class ReconcilerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReconcilerService.name);
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private readonly autoCorrectThreshold: number;

  constructor(
    @InjectRepository(ReconciliationRun)
    private readonly runRepo: Repository<ReconciliationRun>,
    @InjectRepository(DriftIncident)
    private readonly incidentRepo: Repository<DriftIncident>,
    @InjectRepository(HCMOutboxEntry)
    private readonly outboxRepo: Repository<HCMOutboxEntry>,
    private readonly ledgerService: LedgerService,
    private readonly hcmClient: HcmClientService,
    private readonly eventBus: EventBusService,
    private readonly config: ConfigService,
  ) {
    this.autoCorrectThreshold = config.get<number>('AUTO_CORRECT_THRESHOLD_DAYS', 0.5);
  }

  onModuleInit() {
    const intervalMs = this.config.get<number>('RECONCILER_INTERVAL_MS', 900_000);
    this.intervalHandle = setInterval(() => this.reconcileSweep(), intervalMs);
  }

  onModuleDestroy() {
    if (this.intervalHandle) clearInterval(this.intervalHandle);
  }

  async reconcileSweep(): Promise<ReconciliationRun> {
    const run = this.runRepo.create({
      id: uuidv4(),
      type: ReconciliationRunType.DRIFT_SWEEP,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      recordsChecked: 0,
      recordsWithDrift: 0,
      recordsAutoResolved: 0,
      recordsEscalated: 0,
      status: ReconciliationRunStatus.RUNNING,
    });
    await this.runRepo.save(run);

    const driftMagnitudes: number[] = [];

    try {
      const projections = await this.ledgerService.getAllProjections();

      for (const proj of projections) {
        run.recordsChecked++;
        const tuple = {
          employeeId: proj.employeeId,
          locationId: proj.locationId,
          leaveType: proj.leaveType,
        };

        let hcmValue: number;
        try {
          const hcmBalance = await this.hcmClient.getBalance(proj.employeeId, proj.locationId, proj.leaveType);
          hcmValue = hcmBalance.balance;
        } catch {
          this.logger.warn(`HCM read failed for ${proj.employeeId}/${proj.leaveType} during reconciliation`);
          continue;
        }

        const ourHcmBase = proj.hcmBaseDays;
        const drift = hcmValue - ourHcmBase;

        if (Math.abs(drift) < 0.001) continue;

        run.recordsWithDrift++;
        driftMagnitudes.push(Math.abs(drift));

        // Compute explained drift from in-flight outbox operations
        const inFlightDelta = await this.sumInFlightOutboxDelta(tuple);
        const explainedDrift = -inFlightDelta; // if we have DEDUCT pending, HCM is higher by that amount

        if (Math.abs(drift - explainedDrift) < 0.001) {
          // Drift is fully explained by in-flight ops
          continue;
        }

        const unexplained = drift - explainedDrift;

        if (Math.abs(unexplained) <= this.autoCorrectThreshold) {
          // Auto-correct small drift
          await this.ledgerService.appendEntry({
            ...tuple,
            deltaDays: unexplained,
            cause: LedgerCause.DRIFT_CORRECTION,
            causedById: run.id,
            causedByType: 'ReconciliationRun',
          });
          run.recordsAutoResolved++;
          this.eventBus.emit('metrics', { name: 'drift_auto_corrected', value: unexplained });
        } else {
          // Escalate — create DriftIncident
          const severity = this.classifySeverity(Math.abs(unexplained), ourHcmBase);
          const incident = this.incidentRepo.create({
            id: uuidv4(),
            employeeId: proj.employeeId,
            locationId: proj.locationId,
            leaveType: proj.leaveType,
            ourHcmBase,
            hcmValue,
            unexplainedDelta: unexplained,
            severity,
            status: DriftIncidentStatus.OPEN,
            reconciliationRunId: run.id,
            resolvedAt: null,
            resolvedBy: null,
            resolutionNote: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
          await this.incidentRepo.save(incident);
          run.recordsEscalated++;
          this.eventBus.emit('drift_incident_created', { incidentId: incident.id, severity });
          this.logger.warn(`Drift incident created: ${incident.id} severity=${severity} delta=${unexplained}`);
        }
      }

      if (driftMagnitudes.length > 0) {
        driftMagnitudes.sort((a, b) => a - b);
        run.driftMagnitudeP50 = percentile(driftMagnitudes, 50);
        run.driftMagnitudeP95 = percentile(driftMagnitudes, 95);
        run.driftMagnitudeMax = driftMagnitudes[driftMagnitudes.length - 1];
      }

      run.status = ReconciliationRunStatus.COMPLETED;
    } catch (err) {
      run.status = ReconciliationRunStatus.FAILED;
      this.logger.error('Reconciliation sweep failed', err);
    }

    run.finishedAt = new Date().toISOString();
    await this.runRepo.save(run);
    this.eventBus.emit('reconciliation.completed', { runId: run.id, status: run.status });
    return run;
  }

  private async sumInFlightOutboxDelta(tuple: { employeeId: string; locationId: string; leaveType: string }): Promise<number> {
    const inFlightEntries = await this.outboxRepo.find({
      where: { status: OutboxStatus.IN_FLIGHT },
    });

    let total = 0;
    for (const entry of inFlightEntries) {
      const payload = JSON.parse(entry.payload) as {
        employeeId: string;
        locationId: string;
        leaveType: string;
        days: number;
      };
      if (
        payload.employeeId === tuple.employeeId &&
        payload.locationId === tuple.locationId &&
        payload.leaveType === tuple.leaveType
      ) {
        total += entry.operation === OutboxOperation.DEDUCT ? -payload.days : payload.days;
      }
    }
    return total;
  }

  private classifySeverity(magnitude: number, base: number): DriftSeverity {
    if (magnitude > Math.max(base * 0.1, 2)) return DriftSeverity.HIGH;
    if (magnitude > this.autoCorrectThreshold) return DriftSeverity.MEDIUM;
    return DriftSeverity.LOW;
  }

  async resolveDriftIncident(incidentId: string, resolvedBy: string, note: string, correctionDelta?: number): Promise<void> {
    const incident = await this.incidentRepo.findOneOrFail({ where: { id: incidentId } });

    if (correctionDelta !== undefined) {
      await this.ledgerService.appendEntry({
        employeeId: incident.employeeId,
        locationId: incident.locationId,
        leaveType: incident.leaveType,
        deltaDays: correctionDelta,
        cause: LedgerCause.DRIFT_CORRECTION,
        causedById: incidentId,
        causedByType: 'DriftIncident',
      });
    }

    await this.incidentRepo.update(incidentId, {
      status: DriftIncidentStatus.RESOLVED,
      resolvedAt: new Date().toISOString(),
      resolvedBy,
      resolutionNote: note,
      updatedAt: new Date().toISOString(),
    });
  }
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.floor((p / 100) * sorted.length);
  return sorted[Math.min(idx, sorted.length - 1)];
}
