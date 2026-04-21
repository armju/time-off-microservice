/**
 * I4 — Auditability: every balance change produces a typed ledger entry.
 * Property: fold(ledger) == BalanceProjection at every step.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { LedgerService } from './ledger.service';
import { BalanceLedgerEntry } from '../../database/entities/balance-ledger-entry.entity';
import { BalanceProjection } from '../../database/entities/balance-projection.entity';
import { LedgerCause, HCM_ORIGIN_CAUSES } from '../../common/enums';
import * as fc from 'fast-check';

const TUPLE = { employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'PTO' };

function makeFakeRepo(store: Map<string, unknown>): unknown {
  return {
    create: (data: unknown) => data,
    save: jest.fn(async (entity) => { store.set((entity as { id: string }).id ?? JSON.stringify(entity), entity); return entity; }),
    findOne: jest.fn(async (opts: { where: Record<string, unknown> }) => {
      for (const v of store.values()) {
        const e = v as Record<string, unknown>;
        const where = opts.where;
        if (Object.keys(where).every((k) => e[k] === where[k])) return e;
      }
      return null;
    }),
    find: jest.fn(async (opts?: { where?: Record<string, unknown>; order?: Record<string, unknown> }) => {
      let results = Array.from(store.values()) as Record<string, unknown>[];
      if (opts?.where) {
        results = results.filter((e) => Object.keys(opts.where!).every((k) => e[k] === opts.where![k]));
      }
      return results;
    }),
    update: jest.fn(),
  };
}

describe('I4 — LedgerService', () => {
  let service: LedgerService;
  const ledgerStore = new Map<string, unknown>();
  const projStore = new Map<string, unknown>();

  beforeEach(async () => {
    ledgerStore.clear();
    projStore.clear();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LedgerService,
        { provide: getRepositoryToken(BalanceLedgerEntry), useValue: makeFakeRepo(ledgerStore) },
        { provide: getRepositoryToken(BalanceProjection), useValue: makeFakeRepo(projStore) },
      ],
    }).compile();

    service = module.get(LedgerService);
  });

  describe('I4 — append is typed and attributable', () => {
    it('creates an entry with the correct cause and metadata', async () => {
      await service.appendEntry({ ...TUPLE, deltaDays: -3, cause: LedgerCause.REQUEST_RESERVATION, causedById: 'req-1', causedByType: 'TimeOffRequest' });
      const entries = Array.from(ledgerStore.values()) as { cause: string; deltaDays: number; causedById: string }[];
      expect(entries).toHaveLength(1);
      expect(entries[0].cause).toBe(LedgerCause.REQUEST_RESERVATION);
      expect(entries[0].deltaDays).toBe(-3);
      expect(entries[0].causedById).toBe('req-1');
    });

    it('populates hcmClock on HCM-origin entries', async () => {
      await service.appendEntry({ ...TUPLE, deltaDays: 10, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 42 });
      const entries = Array.from(ledgerStore.values()) as { hcmClock: number }[];
      expect(entries[0].hcmClock).toBe(42);
    });

    it('leaves hcmClock null for user-origin entries', async () => {
      await service.appendEntry({ ...TUPLE, deltaDays: -2, cause: LedgerCause.REQUEST_RESERVATION });
      const entries = Array.from(ledgerStore.values()) as { hcmClock: null }[];
      expect(entries[0].hcmClock).toBeNull();
    });
  });

  describe('I1 — Balance non-negativity (two-layer ledger)', () => {
    it('available = hcmBase - reserved', async () => {
      await service.appendEntry({ ...TUPLE, deltaDays: 10, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 1 });
      await service.appendEntry({ ...TUPLE, deltaDays: -3, cause: LedgerCause.REQUEST_RESERVATION });

      const proj = await service.getProjection(TUPLE);
      expect(proj!.hcmBaseDays).toBe(10);
      expect(proj!.reservedDays).toBe(3);
      expect(proj!.availableDays).toBe(7);
    });

    it('releases reservation on REJECTION_RELEASE', async () => {
      await service.appendEntry({ ...TUPLE, deltaDays: 10, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 1 });
      await service.appendEntry({ ...TUPLE, deltaDays: -3, cause: LedgerCause.REQUEST_RESERVATION });
      await service.appendEntry({ ...TUPLE, deltaDays: 3, cause: LedgerCause.REQUEST_REJECTION_RELEASE });

      const proj = await service.getProjection(TUPLE);
      expect(proj!.reservedDays).toBe(0);
      expect(proj!.availableDays).toBe(10);
    });
  });

  describe('C4 — Race condition: batch sync does not overwrite reservation', () => {
    it('applies batch delta on top of existing hcmBase, preserving reservation', async () => {
      // t=0: HCM sync, balance=10
      await service.appendEntry({ ...TUPLE, deltaDays: 10, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 1 });
      // t=1: User reserves 2 days
      await service.appendEntry({ ...TUPLE, deltaDays: -2, cause: LedgerCause.REQUEST_RESERVATION });
      // t=3: Batch sync delivers authoritative 15 (delta = +5)
      await service.appendEntry({ ...TUPLE, deltaDays: 5, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 2 });

      const proj = await service.getProjection(TUPLE);
      expect(proj!.hcmBaseDays).toBe(15);
      expect(proj!.reservedDays).toBe(2);
      expect(proj!.availableDays).toBe(13); // Not 10, not 15, not 8
    });
  });

  describe('Property: fold(ledger) == BalanceProjection', () => {
    it('matches projection after arbitrary sequence of HCM and reservation entries', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              cause: fc.constantFrom(
                LedgerCause.HCM_BATCH_SYNC,
                LedgerCause.REQUEST_RESERVATION,
                LedgerCause.REQUEST_REJECTION_RELEASE,
              ),
              deltaDays: fc.float({ min: 0.5, max: 10, noNaN: true }),
            }),
            { minLength: 1, maxLength: 10 },
          ),
          async (ops) => {
            ledgerStore.clear();
            projStore.clear();

            // Rebuild service fresh
            const m = await Test.createTestingModule({
              providers: [
                LedgerService,
                { provide: getRepositoryToken(BalanceLedgerEntry), useValue: makeFakeRepo(ledgerStore) },
                { provide: getRepositoryToken(BalanceProjection), useValue: makeFakeRepo(projStore) },
              ],
            }).compile();
            const svc = m.get(LedgerService);

            // First seed a positive HCM base so reservations can't make available negative
            await svc.appendEntry({ ...TUPLE, deltaDays: 100, cause: LedgerCause.HCM_BATCH_SYNC, hcmClock: 0 });

            for (const op of ops) {
              const deltaDays = HCM_ORIGIN_CAUSES.includes(op.cause) ? op.deltaDays : -op.deltaDays;
              await svc.appendEntry({ ...TUPLE, deltaDays, cause: op.cause, hcmClock: HCM_ORIGIN_CAUSES.includes(op.cause) ? Date.now() : undefined });
            }

            const proj = await svc.getProjection(TUPLE);
            const fold = await svc.foldLedger(TUPLE);

            expect(Math.abs((proj?.hcmBaseDays ?? 0) - fold.hcmBase)).toBeLessThan(0.01);
            expect(Math.abs((proj?.availableDays ?? 0) - fold.available)).toBeLessThan(0.01);
          },
        ),
        { numRuns: 50 },
      );
    });
  });
});
