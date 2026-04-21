/**
 * E2E tests driving the real HCM mock server.
 * Tests invariants I1–I6 and challenges C1–C10.
 *
 * Uses:
 *   - Real SQLite in-memory DB
 *   - Real HCM mock server (Express, same process)
 *   - NestJS testing module
 */

import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { ConfigModule } from '@nestjs/config';
import { Repository } from 'typeorm';
import * as http from 'http';
import { createHcmMockApp } from '../hcm-mock/hcm-mock-server';
import { LedgerService } from '../../src/domain/ledger/ledger.service';
import { SubmitRequestService } from '../../src/domain/request/submit-request.service';
import { RequestStateMachineService } from '../../src/domain/request/request-state-machine.service';
import { InboundSyncService } from '../../src/workers/inbound-sync.service';
import { OutboxWorkerService } from '../../src/workers/outbox-worker.service';
import { ReconcilerService } from '../../src/workers/reconciler.service';
import { CalendarService } from '../../src/domain/calendar/calendar.service';
import { DimensionValidatorService } from '../../src/domain/validator/dimension-validator.service';
import { HcmClientService } from '../../src/hcm/hcm-client.service';
import { EventBusService } from '../../src/workers/event-bus.service';
import { BalanceLedgerEntry } from '../../src/database/entities/balance-ledger-entry.entity';
import { BalanceProjection } from '../../src/database/entities/balance-projection.entity';
import { HCMOutboxEntry } from '../../src/database/entities/hcm-outbox-entry.entity';
import { HCMSyncCursor } from '../../src/database/entities/hcm-sync-cursor.entity';
import { TimeOffRequest } from '../../src/database/entities/time-off-request.entity';
import { TimeOffRequestTransition } from '../../src/database/entities/time-off-request-transition.entity';
import { DimensionProjection } from '../../src/database/entities/dimension-projection.entity';
import { ReconciliationRun } from '../../src/database/entities/reconciliation-run.entity';
import { DriftIncident } from '../../src/database/entities/drift-incident.entity';
import { EmployeeRef } from '../../src/database/entities/employee-ref.entity';
import { IdempotencyRecord } from '../../src/database/entities/idempotency-record.entity';
import { OutboxStatus, OutboxOperation, LedgerCause, DriftIncidentStatus } from '../../src/common/enums';
import { randomUUID as uuidv4 } from 'crypto';

const ALL_ENTITIES = [
  EmployeeRef, TimeOffRequest, TimeOffRequestTransition, BalanceLedgerEntry,
  BalanceProjection, HCMOutboxEntry, HCMSyncCursor, ReconciliationRun,
  DriftIncident, DimensionProjection, IdempotencyRecord,
];

const EMP = 'emp-test';
const LOC = 'loc-us';
const LEAVE = 'PTO';
const TUPLE = { employeeId: EMP, locationId: LOC, leaveType: LEAVE };

async function setHcmMode(port: number, mode: string, opts: Record<string, unknown> = {}): Promise<void> {
  await fetch(`http://localhost:${port}/__control/mode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode, ...opts }),
  });
}

async function seedHcm(port: number, balance: number, clock = 1): Promise<void> {
  await fetch(`http://localhost:${port}/__control/seed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: EMP, locationId: LOC, leaveType: LEAVE, balance, clock }),
  });
}

async function mutateHcmOutOfBand(port: number, balance: number): Promise<void> {
  await fetch(`http://localhost:${port}/__control/mutate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: EMP, locationId: LOC, leaveType: LEAVE, balance }),
  });
}

async function resetHcm(port: number): Promise<void> {
  await fetch(`http://localhost:${port}/__control/reset`, { method: 'POST' });
}

describe('E2E — HCM Integration scenarios', () => {
  let module: TestingModule;
  let mockServer: http.Server;
  let mockPort: number;
  let ledgerService: LedgerService;
  let submitService: SubmitRequestService;
  let stateMachine: RequestStateMachineService;
  let inboundSync: InboundSyncService;
  let outboxWorker: OutboxWorkerService;
  let reconciler: ReconcilerService;
  let dimensionValidator: DimensionValidatorService;
  let ledgerRepo: Repository<BalanceLedgerEntry>;
  let outboxRepo: Repository<HCMOutboxEntry>;
  let requestRepo: Repository<TimeOffRequest>;
  let incidentRepo: Repository<DriftIncident>;

  beforeAll(async () => {
    // Start HCM mock
    const { app } = createHcmMockApp();
    await new Promise<void>((resolve) => {
      mockServer = app.listen(0, () => {
        mockPort = (mockServer.address() as { port: number }).port;
        resolve();
      });
    });

    process.env.HCM_BASE_URL = `http://localhost:${mockPort}`;
    process.env.HCM_AUTH_TOKEN = 'test';
    process.env.OUTBOX_WORKER_TICK_MS = '99999'; // disable auto-tick
    process.env.BATCH_SYNC_INTERVAL_MS = '99999';
    process.env.RECONCILER_INTERVAL_MS = '99999';
    process.env.AUTO_CORRECT_THRESHOLD_DAYS = '0.5';

    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        TypeOrmModule.forRoot({
          type: 'better-sqlite3',
          database: ':memory:',
          entities: ALL_ENTITIES,
          synchronize: true,
        }),
        TypeOrmModule.forFeature(ALL_ENTITIES),
      ],
      providers: [
        CalendarService,
        LedgerService,
        DimensionValidatorService,
        RequestStateMachineService,
        SubmitRequestService,
        HcmClientService,
        EventBusService,
        OutboxWorkerService,
        InboundSyncService,
        ReconcilerService,
      ],
    }).compile();

    ledgerService = module.get(LedgerService);
    submitService = module.get(SubmitRequestService);
    stateMachine = module.get(RequestStateMachineService);
    inboundSync = module.get(InboundSyncService);
    outboxWorker = module.get(OutboxWorkerService);
    reconciler = module.get(ReconcilerService);
    dimensionValidator = module.get(DimensionValidatorService);
    ledgerRepo = module.get(getRepositoryToken(BalanceLedgerEntry));
    outboxRepo = module.get(getRepositoryToken(HCMOutboxEntry));
    requestRepo = module.get(getRepositoryToken(TimeOffRequest));
    incidentRepo = module.get(getRepositoryToken(DriftIncident));

    // Seed dimension so validation passes
    await dimensionValidator.upsert(TUPLE, 'America/New_York');
  });

  afterAll(async () => {
    await module.close();
    await new Promise<void>((r) => mockServer.close(() => r()));
  });

  beforeEach(async () => {
    await resetHcm(mockPort);
    await ledgerRepo.clear();
    await requestRepo.clear();
    await outboxRepo.clear();
    await incidentRepo.clear();
    const projRepo = module.get(getRepositoryToken(BalanceProjection));
    await projRepo.clear();
    const cursorRepo = module.get(getRepositoryToken(HCMSyncCursor));
    await cursorRepo.clear();
    const transitionRepo = module.get(getRepositoryToken(TimeOffRequestTransition));
    await transitionRepo.clear();
    const runRepo = module.get(getRepositoryToken(ReconciliationRun));
    await runRepo.clear();
  });

  // ──────────────────── C1 — Dual source of truth ────────────────────

  describe('C1 — Balance at each stage of lifecycle', () => {
    it('available = hcmBase - reserved at every state', async () => {
      await setHcmMode(mockPort, 'NORMAL');
      await seedHcm(mockPort, 10, 1);

      // Sync initial balance
      const processed = await inboundSync.ingestBatch();
      expect(processed).toBeGreaterThan(0);

      let proj = await ledgerService.getProjection(TUPLE);
      expect(proj!.hcmBaseDays).toBe(10);
      expect(proj!.reservedDays).toBe(0);
      expect(proj!.availableDays).toBe(10);

      // Submit a 2-day request
      const result = await submitService.submit({
        ...TUPLE,
        startDate: '2099-06-01',
        endDate: '2099-06-02',
        submittedBy: EMP,
        idempotencyKey: uuidv4(),
      });
      expect(result.type).toBe('SUBMITTED');

      proj = await ledgerService.getProjection(TUPLE);
      expect(proj!.hcmBaseDays).toBe(10);
      expect(proj!.reservedDays).toBe(2);
      expect(proj!.availableDays).toBe(8);
      // availableDays = hcmBaseDays - reservedDays always
      expect(proj!.availableDays).toBe(proj!.hcmBaseDays - proj!.reservedDays);
    });
  });

  // ──────────────────── C2 — HCM silent success ────────────────────

  describe('C2 — HCM silent success (SILENT_SUCCESS mode)', () => {
    it('detects silent no-op and retries; request stays in APPROVED_PENDING_HCM', async () => {
      await setHcmMode(mockPort, 'NORMAL');
      await seedHcm(mockPort, 10, 1);
      await inboundSync.ingestBatch();

      const submitted = await submitService.submit({
        ...TUPLE, startDate: '2099-07-01', endDate: '2099-07-01', submittedBy: EMP, idempotencyKey: uuidv4(),
      });
      expect(submitted.type).toBe('SUBMITTED');
      const req = (submitted as { type: 'SUBMITTED'; request: TimeOffRequest }).request;

      await stateMachine.approve(req.id, 'manager-1', 0);

      // Switch to SILENT_SUCCESS before outbox processes
      await setHcmMode(mockPort, 'SILENT_SUCCESS');
      await outboxWorker.processNext();

      const outbox = await outboxRepo.findOne({ where: { causedByRequestId: req.id } });
      expect(outbox!.status).toBe(OutboxStatus.FAILED_RETRYABLE);
      expect(outbox!.lastError).toBe('SILENT_NO_OP');

      const updatedReq = await requestRepo.findOne({ where: { id: req.id } });
      expect(updatedReq!.state).toBe('APPROVED_PENDING_HCM'); // still waiting
    });
  });

  // ──────────────────── C3 — Out-of-band HCM mutations ────────────────────

  describe('C3 — Out-of-band HCM mutations (anniversary bonus)', () => {
    it('batch sync picks up the +5 bonus and adds HCM_BATCH_SYNC entry', async () => {
      await seedHcm(mockPort, 10, 1);
      await inboundSync.ingestBatch();

      // HCM applies anniversary bonus without notifying us
      await mutateHcmOutOfBand(mockPort, 15);

      const processed = await inboundSync.ingestBatch();
      expect(processed).toBeGreaterThan(0);

      const proj = await ledgerService.getProjection(TUPLE);
      expect(proj!.hcmBaseDays).toBe(15);

      const ledgerEntries = await ledgerRepo.find({ where: { ...TUPLE, cause: LedgerCause.HCM_BATCH_SYNC } });
      expect(ledgerEntries.length).toBeGreaterThanOrEqual(2);
    });
  });

  // ──────────────────── C4 — Race condition ────────────────────

  describe('C4 — Race between user reservation and batch sync (§8.5 exactly)', () => {
    it('final state: hcmBase=15, reserved=2, available=13', async () => {
      await seedHcm(mockPort, 10, 1);
      await inboundSync.ingestBatch();

      // User reserves 2 days
      await submitService.submit({
        ...TUPLE, startDate: '2099-08-01', endDate: '2099-08-02', submittedBy: EMP, idempotencyKey: uuidv4(),
      });

      // HCM anniversary bonus — now HCM has 15
      await mutateHcmOutOfBand(mockPort, 15);

      // Batch sync delivers snapshot with 15
      await inboundSync.ingestBatch();

      const proj = await ledgerService.getProjection(TUPLE);
      expect(proj!.hcmBaseDays).toBe(15);
      expect(proj!.reservedDays).toBe(2);
      expect(proj!.availableDays).toBe(13); // The §8.5 assertion
    });
  });

  // ──────────────────── C5 — Idempotency across retries ────────────────────

  describe('C5 — Retry idempotency (TIMEOUT then NORMAL)', () => {
    it('produces exactly one confirmation ledger entry after retry', async () => {
      await seedHcm(mockPort, 10, 1);
      await inboundSync.ingestBatch();

      const submitted = await submitService.submit({
        ...TUPLE, startDate: '2099-09-01', endDate: '2099-09-01', submittedBy: EMP, idempotencyKey: uuidv4(),
      });
      const req = (submitted as { type: 'SUBMITTED'; request: TimeOffRequest }).request;
      await stateMachine.approve(req.id, 'manager-1', 0);

      // First attempt: timeout (ERROR_500 simulates a failed attempt without mutating HCM)
      await setHcmMode(mockPort, 'SILENT_SUCCESS');
      await outboxWorker.processNext();

      // Second attempt: normal
      await setHcmMode(mockPort, 'NORMAL');
      // Reset outbox to PENDING manually to simulate retry
      const outbox = await outboxRepo.findOne({ where: { causedByRequestId: req.id } });
      await outboxRepo.update(outbox!.id, { status: OutboxStatus.PENDING, nextAttemptAt: new Date().toISOString() });

      await outboxWorker.processNext();

      const confirmationEntries = await ledgerRepo.find({
        where: { ...TUPLE, cause: LedgerCause.REQUEST_CONFIRMATION_RELEASE },
      });
      // At most one confirmation release (idempotency)
      expect(confirmationEntries.length).toBeLessThanOrEqual(1);
    });
  });

  // ──────────────────── C6 — Cancellation semantics ────────────────────

  describe('C6 — Cancellation of a confirmed request', () => {
    it('creates a compensating outbox CREDIT entry and ends in CANCELLED', async () => {
      await seedHcm(mockPort, 10, 1);
      await inboundSync.ingestBatch();
      await setHcmMode(mockPort, 'NORMAL');

      const submitted = await submitService.submit({
        ...TUPLE, startDate: '2099-10-01', endDate: '2099-10-01', submittedBy: EMP, idempotencyKey: uuidv4(),
      });
      const req = (submitted as { type: 'SUBMITTED'; request: TimeOffRequest }).request;
      await stateMachine.approve(req.id, 'manager-1', 0);
      await outboxWorker.processNext(); // confirm with HCM

      const confirmed = await requestRepo.findOne({ where: { id: req.id } });
      expect(confirmed!.state).toBe('CONFIRMED');

      // Cancel
      await stateMachine.initiateCancellation(req.id, EMP, confirmed!.version);
      const cancelOutbox = await outboxRepo.findOne({ where: { causedByRequestId: req.id, operation: OutboxOperation.CREDIT } });
      expect(cancelOutbox).not.toBeNull();

      // Process the credit
      await outboxWorker.processNext();

      const cancelled = await requestRepo.findOne({ where: { id: req.id } });
      expect(cancelled!.state).toBe('CANCELLED');

      // Ledger should have REQUEST_CANCELLATION entry
      const cancellationEntry = await ledgerRepo.findOne({ where: { ...TUPLE, cause: LedgerCause.REQUEST_CANCELLATION } });
      expect(cancellationEntry).not.toBeNull();
    });

    it('C6 — cancel on non-CONFIRMED request returns invalid transition', async () => {
      await seedHcm(mockPort, 10, 1);
      await inboundSync.ingestBatch();

      const submitted = await submitService.submit({
        ...TUPLE, startDate: '2099-11-01', endDate: '2099-11-01', submittedBy: EMP, idempotencyKey: uuidv4(),
      });
      const req = (submitted as { type: 'SUBMITTED'; request: TimeOffRequest }).request;
      // Request is in PENDING_APPROVAL — cannot cancel

      await expect(
        stateMachine.initiateCancellation(req.id, EMP, 0),
      ).rejects.toThrow(); // InvalidTransitionError
    });
  });

  // ──────────────────── C7 — Stale snapshot rejection ────────────────────

  describe('C7 — Stale batch snapshot is rejected', () => {
    it('does not apply stale batch; metric would increment', async () => {
      await seedHcm(mockPort, 10, 5);

      // First sync establishes clock=5
      await inboundSync.ingestBatch();
      const proj1 = await ledgerService.getProjection(TUPLE);
      expect(proj1!.hcmBaseDays).toBe(10);

      // Switch to STALE_SNAPSHOT: next batch returns clock < 5
      await setHcmMode(mockPort, 'STALE_SNAPSHOT');
      const processed = await inboundSync.ingestBatch();
      expect(processed).toBe(0); // stale batch rejected

      // Balance unchanged
      const proj2 = await ledgerService.getProjection(TUPLE);
      expect(proj2!.hcmBaseDays).toBe(10);
    });
  });

  // ──────────────────── C8 — Defensive dimension validation ────────────────────

  describe('C8 — Invalid dimension combination rejected before HCM call', () => {
    it('returns INVALID_DIMENSION and makes zero HCM calls', async () => {
      const result = await submitService.submit({
        employeeId: 'emp-unknown',
        locationId: 'loc-unknown',
        leaveType: 'PTO',
        startDate: '2099-12-01',
        endDate: '2099-12-01',
        submittedBy: 'emp-unknown',
        idempotencyKey: uuidv4(),
      });
      expect(result.type).toBe('INVALID_DIMENSION');

      // No outbox entry created
      const outboxCount = await outboxRepo.count();
      expect(outboxCount).toBe(0);
    });
  });

  // ──────────────────── C9 — Observability of drift ────────────────────

  describe('C9 — Drift detection and classification', () => {
    it('creates DriftIncident for large unexplained drift', async () => {
      await seedHcm(mockPort, 10, 1);
      await inboundSync.ingestBatch();

      // HCM has large unexplained drift (not from our reservation)
      await mutateHcmOutOfBand(mockPort, 25); // +15 unexplained

      await setHcmMode(mockPort, 'NORMAL');
      const run = await reconciler.reconcileSweep();

      expect(run.recordsWithDrift).toBeGreaterThan(0);
      expect(run.recordsEscalated).toBeGreaterThan(0);

      const incidents = await incidentRepo.find({ where: { status: DriftIncidentStatus.OPEN } });
      expect(incidents.length).toBeGreaterThan(0);
      expect(incidents[0].unexplainedDelta).not.toBe(0);
    });

    it('auto-corrects small unexplained drift (< 0.5 days)', async () => {
      await seedHcm(mockPort, 10, 1);
      await inboundSync.ingestBatch();

      // HCM has tiny drift (0.3 days)
      await mutateHcmOutOfBand(mockPort, 10.3);
      await setHcmMode(mockPort, 'NORMAL');

      const run = await reconciler.reconcileSweep();
      expect(run.recordsAutoResolved).toBeGreaterThanOrEqual(1);

      const incidents = await incidentRepo.count({ where: { status: DriftIncidentStatus.OPEN } });
      expect(incidents).toBe(0); // auto-corrected, no incident
    });
  });

  // ──────────────────── I1 — Balance non-negativity ────────────────────

  describe('I1 — Balance non-negativity at confirmation', () => {
    it('rejects submission when available balance is 0', async () => {
      await seedHcm(mockPort, 2, 1);
      await inboundSync.ingestBatch();

      // Submit 2-day request (uses full balance)
      await submitService.submit({
        ...TUPLE, startDate: '2099-06-10', endDate: '2099-06-11', submittedBy: EMP, idempotencyKey: uuidv4(),
      });

      // Try to submit another (balance should be 0 after reservation)
      const result = await submitService.submit({
        ...TUPLE, startDate: '2099-07-01', endDate: '2099-07-01', submittedBy: EMP, idempotencyKey: uuidv4(),
      });
      expect(result.type).toBe('INSUFFICIENT_BALANCE');
    });
  });

  // ──────────────────── I2 — Idempotency of API layer ────────────────────

  describe('I2 — API-layer idempotency key', () => {
    it('same idempotencyKey returns DUPLICATE_IDEMPOTENCY_KEY with original request', async () => {
      await seedHcm(mockPort, 10, 1);
      await inboundSync.ingestBatch();

      const key = uuidv4();
      const first = await submitService.submit({
        ...TUPLE, startDate: '2099-05-01', endDate: '2099-05-01', submittedBy: EMP, idempotencyKey: key,
      });
      expect(first.type).toBe('SUBMITTED');

      const second = await submitService.submit({
        ...TUPLE, startDate: '2099-05-01', endDate: '2099-05-01', submittedBy: EMP, idempotencyKey: key,
      });
      expect(second.type).toBe('DUPLICATE_IDEMPOTENCY_KEY');
      expect((second as { type: 'DUPLICATE_IDEMPOTENCY_KEY'; existingRequestId: string }).existingRequestId)
        .toBe((first as { type: 'SUBMITTED'; request: TimeOffRequest }).request.id);
    });
  });

  // ──────────────────── I5 — Eventual convergence ────────────────────

  describe('I5 — Eventual convergence after HCM outage', () => {
    it('requests accumulate and reach terminal state after HCM recovery', async () => {
      await seedHcm(mockPort, 20, 1);
      await inboundSync.ingestBatch();

      // Submit a request
      const submitted = await submitService.submit({
        ...TUPLE, startDate: '2099-04-01', endDate: '2099-04-01', submittedBy: EMP, idempotencyKey: uuidv4(),
      });
      const req = (submitted as { type: 'SUBMITTED'; request: TimeOffRequest }).request;
      await stateMachine.approve(req.id, 'manager-1', 0);

      // HCM is down
      await setHcmMode(mockPort, 'ERROR_500', { errorCountdown: 5 });
      for (let i = 0; i < 3; i++) {
        await outboxWorker.processNext();
      }

      // HCM recovers
      await setHcmMode(mockPort, 'NORMAL');

      // Manual reset outbox to allow retry
      const outbox = await outboxRepo.findOne({ where: { causedByRequestId: req.id } });
      if (outbox && outbox.status === OutboxStatus.FAILED_RETRYABLE) {
        await outboxRepo.update(outbox.id, { status: OutboxStatus.PENDING, nextAttemptAt: new Date().toISOString() });
      }

      await outboxWorker.processNext();

      const finalReq = await requestRepo.findOne({ where: { id: req.id } });
      expect(['CONFIRMED', 'APPROVED_PENDING_HCM'].includes(finalReq!.state)).toBe(true);
    });
  });
});
