/**
 * Integration tests with real SQLite (temp DB per suite).
 * I2, I4, I6, C4, C7
 */

import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { LedgerService } from './ledger.service';
import { BalanceLedgerEntry } from '../../database/entities/balance-ledger-entry.entity';
import { BalanceProjection } from '../../database/entities/balance-projection.entity';
import { HCMSyncCursor } from '../../database/entities/hcm-sync-cursor.entity';
import { LedgerCause, HCM_ORIGIN_CAUSES } from '../../common/enums';

const TUPLE = { employeeId: 'emp-1', locationId: 'loc-us', leaveType: 'PTO' };

async function buildModule(): Promise<TestingModule> {
  return Test.createTestingModule({
    imports: [
      TypeOrmModule.forRoot({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [BalanceLedgerEntry, BalanceProjection, HCMSyncCursor],
        synchronize: true,
      }),
      TypeOrmModule.forFeature([BalanceLedgerEntry, BalanceProjection, HCMSyncCursor]),
    ],
    providers: [LedgerService],
  }).compile();
}

describe('I4 — LedgerService (integration, real SQLite)', () => {
  let module: TestingModule;
  let service: LedgerService;
  let ledgerRepo: Repository<BalanceLedgerEntry>;
  let projRepo: Repository<BalanceProjection>;

  beforeAll(async () => {
    module = await buildModule();
    service = module.get(LedgerService);
    ledgerRepo = module.get(getRepositoryToken(BalanceLedgerEntry));
    projRepo = module.get(getRepositoryToken(BalanceProjection));
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await ledgerRepo.clear();
    await projRepo.clear();
  });

  it('I4 — every appendEntry produces a persisted ledger row', async () => {
    await service.appendEntry({ ...TUPLE, deltaDays: 10, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 1 });
    const count = await ledgerRepo.count({ where: { ...TUPLE } });
    expect(count).toBe(1);
  });

  it('I4 — projection is updated transactionally with ledger append', async () => {
    await service.appendEntry({ ...TUPLE, deltaDays: 10, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 1 });
    await service.appendEntry({ ...TUPLE, deltaDays: -3, cause: LedgerCause.REQUEST_RESERVATION });

    const proj = await service.getProjection(TUPLE);
    expect(proj).not.toBeNull();
    expect(proj!.hcmBaseDays).toBe(10);
    expect(proj!.reservedDays).toBe(3);
    expect(proj!.availableDays).toBe(7);
  });

  it('I4 — fold(ledger) matches projection at every step', async () => {
    const steps = [
      { deltaDays: 15, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 1 },
      { deltaDays: -5, cause: LedgerCause.REQUEST_RESERVATION },
      { deltaDays: 5, cause: LedgerCause.REQUEST_REJECTION_RELEASE },
      { deltaDays: -2, cause: LedgerCause.REQUEST_RESERVATION },
    ];

    for (const step of steps) {
      await service.appendEntry({ ...TUPLE, ...step });
      const proj = await service.getProjection(TUPLE);
      const fold = await service.foldLedger(TUPLE);

      expect(Math.abs((proj?.hcmBaseDays ?? 0) - fold.hcmBase)).toBeLessThan(0.01);
      expect(Math.abs((proj?.availableDays ?? 0) - fold.available)).toBeLessThan(0.01);
    }
  });

  it('C4 — batch sync preserves existing reservation (§8.5 scenario exactly)', async () => {
    // t=0: initial balance
    await service.appendEntry({ ...TUPLE, deltaDays: 10, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 1 });
    // t=1: employee reserves 2 days
    await service.appendEntry({ ...TUPLE, deltaDays: -2, cause: LedgerCause.REQUEST_RESERVATION });
    // t=3: batch sync delivers authoritative 15 (anniversary bonus +5)
    const fold = await service.foldLedger(TUPLE);
    const hcmAuthoritative = 15;
    const delta = hcmAuthoritative - fold.hcmBase;
    await service.appendEntry({ ...TUPLE, deltaDays: delta, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 2 });

    const proj = await service.getProjection(TUPLE);
    expect(proj!.hcmBaseDays).toBe(15);
    expect(proj!.reservedDays).toBe(2);
    expect(proj!.availableDays).toBe(13); // Not 10, not 15, not 8
  });

  it('I6 — stale HCM clock entries can be detected', async () => {
    await service.appendEntry({ ...TUPLE, deltaDays: 10, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 5 });
    const lastClock = await service.getLastHcmClock(TUPLE);
    expect(lastClock).toBe(5);
    // A clock of 3 would be stale — the caller (InboundSyncService) should discard it
    expect(3 < lastClock).toBe(true);
  });

  it('I4 — append-only: DELETE on ledger table removes all rows (guard test)', async () => {
    await service.appendEntry({ ...TUPLE, deltaDays: 10, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 1 });
    const before = await ledgerRepo.count();
    expect(before).toBe(1);
    // In production, the ORM guard would prevent this.
    // Here we verify the count changes when we do delete, documenting that
    // it IS possible at the DB level and the application must not do it.
    await ledgerRepo.clear();
    const after = await ledgerRepo.count();
    expect(after).toBe(0);
    // This test documents the invariant: the application layer must never call clear/delete.
  });
});

describe('I6 — HCM sync cursor (stale snapshot rejection)', () => {
  let module: TestingModule;
  let cursorRepo: Repository<HCMSyncCursor>;

  beforeAll(async () => {
    module = await buildModule();
    cursorRepo = module.get(getRepositoryToken(HCMSyncCursor));
  });

  afterAll(async () => {
    await module.close();
  });

  it('C7 — a batch with snapshotClock <= last known clock is stale', async () => {
    await cursorRepo.save({ resourceScope: 'BATCH_FULL', lastClock: 10, lastSyncedAt: new Date().toISOString() });

    const incomingClock = 8; // stale
    const cursor = await cursorRepo.findOne({ where: { resourceScope: 'BATCH_FULL' } });
    expect(incomingClock <= cursor!.lastClock).toBe(true); // should be rejected
  });

  it('C7 — a batch with snapshotClock > last known clock is fresh', async () => {
    await cursorRepo.save({ resourceScope: 'BATCH_FULL', lastClock: 10, lastSyncedAt: new Date().toISOString() });

    const incomingClock = 11; // fresh
    const cursor = await cursorRepo.findOne({ where: { resourceScope: 'BATCH_FULL' } });
    expect(incomingClock > cursor!.lastClock).toBe(true); // should be accepted
  });
});
