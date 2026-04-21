/**
 * HCM Mock Server — standalone Express process for testing.
 *
 * Exposes:
 *   GET  /balance         - get balance for a dimension tuple
 *   POST /balance/deduct  - deduct days
 *   POST /balance/credit  - credit days
 *   GET  /batch           - full batch snapshot
 *   POST /__control/mode  - set failure mode
 *   POST /__control/mutate - out-of-band balance mutation (C3)
 *   GET  /__control/state - inspect internal state (for assertions)
 */

import express, { Request, Response } from 'express';

export type HcmMockMode =
  | 'NORMAL'
  | 'SILENT_SUCCESS'
  | 'TIMEOUT'
  | 'ERROR_500'
  | 'ERROR_4XX_PERMANENT'
  | 'IDEMPOTENT_DUP_RETURN'
  | 'NON_IDEMPOTENT_DUP_APPLY'
  | 'STALE_SNAPSHOT'
  | 'OUT_OF_BAND_MUTATION'
  | 'CLOCK_SKEW';

interface BalanceRecord {
  balance: number;
  clock: number;
}

interface HcmState {
  mode: HcmMockMode;
  balances: Map<string, BalanceRecord>;
  seenIdempotencyKeys: Map<string, { balance: number; clock: number }>;
  snapshotClock: number;
  errorCountdown: number; // for ERROR_500 mode: error next N calls
  timeoutMs: number;
}

function makeKey(employeeId: string, locationId: string, leaveType: string): string {
  return `${employeeId}|${locationId}|${leaveType}`;
}

export function createHcmMockApp() {
  const app = express();
  app.use(express.json());

  const state: HcmState = {
    mode: 'NORMAL',
    balances: new Map(),
    seenIdempotencyKeys: new Map(),
    snapshotClock: 1,
    errorCountdown: 0,
    timeoutMs: 30_000,
  };

  // ──────────────────── Control endpoints ────────────────────

  app.post('/__control/mode', (req: Request, res: Response) => {
    const { mode, errorCountdown, timeoutMs } = req.body as {
      mode: HcmMockMode;
      errorCountdown?: number;
      timeoutMs?: number;
    };
    state.mode = mode;
    if (errorCountdown !== undefined) state.errorCountdown = errorCountdown;
    if (timeoutMs !== undefined) state.timeoutMs = timeoutMs;
    res.json({ ok: true, mode: state.mode });
  });

  app.post('/__control/mutate', (req: Request, res: Response) => {
    const { employeeId, locationId, leaveType, balance } = req.body as {
      employeeId: string;
      locationId: string;
      leaveType: string;
      balance: number;
    };
    const key = makeKey(employeeId, locationId, leaveType);
    const current = state.balances.get(key) ?? { balance: 0, clock: 0 };
    state.snapshotClock++;
    state.balances.set(key, { balance, clock: state.snapshotClock });
    res.json({ ok: true, previous: current.balance, now: balance });
  });

  app.get('/__control/state', (_req: Request, res: Response) => {
    const balancesObj: Record<string, BalanceRecord> = {};
    state.balances.forEach((v, k) => { balancesObj[k] = v; });
    res.json({
      mode: state.mode,
      balances: balancesObj,
      snapshotClock: state.snapshotClock,
    });
  });

  app.post('/__control/seed', (req: Request, res: Response) => {
    const { employeeId, locationId, leaveType, balance, clock } = req.body as {
      employeeId: string;
      locationId: string;
      leaveType: string;
      balance: number;
      clock?: number;
    };
    const key = makeKey(employeeId, locationId, leaveType);
    state.snapshotClock = Math.max(state.snapshotClock, clock ?? 1);
    state.balances.set(key, { balance, clock: clock ?? state.snapshotClock });
    res.json({ ok: true });
  });

  app.post('/__control/reset', (_req: Request, res: Response) => {
    state.mode = 'NORMAL';
    state.balances.clear();
    state.seenIdempotencyKeys.clear();
    state.snapshotClock = 1;
    state.errorCountdown = 0;
    res.json({ ok: true });
  });

  // ──────────────────── Balance endpoints ────────────────────

  app.get('/balance', (req: Request, res: Response) => {
    const { employeeId, locationId, leaveType } = req.query as Record<string, string>;
    const key = makeKey(employeeId, locationId, leaveType);
    const record = state.balances.get(key) ?? { balance: 0, clock: 0 };
    res.json({ balance: record.balance, clock: record.clock });
  });

  app.post('/balance/deduct', async (req: Request, res: Response) => {
    const { employeeId, locationId, leaveType, days, idempotencyKey } = req.body as {
      employeeId: string;
      locationId: string;
      leaveType: string;
      days: number;
      idempotencyKey: string;
    };

    const mode = state.mode;

    // TIMEOUT mode
    if (mode === 'TIMEOUT') {
      await sleep(state.timeoutMs);
      res.status(503).json({ error: 'timeout' });
      return;
    }

    // ERROR_500 mode
    if (mode === 'ERROR_500') {
      if (state.errorCountdown > 0) {
        state.errorCountdown--;
        res.status(500).json({ error: 'internal server error' });
        return;
      }
    }

    // ERROR_4XX_PERMANENT
    if (mode === 'ERROR_4XX_PERMANENT') {
      res.status(422).json({ error: 'unprocessable entity' });
      return;
    }

    const key = makeKey(employeeId, locationId, leaveType);

    // IDEMPOTENT_DUP_RETURN — return original response on dup key
    if (mode === 'IDEMPOTENT_DUP_RETURN' && state.seenIdempotencyKeys.has(idempotencyKey)) {
      res.status(409).json(state.seenIdempotencyKeys.get(idempotencyKey)!);
      return;
    }

    // NON_IDEMPOTENT_DUP_APPLY — apply twice on dup key (HCM idempotency bug)
    if (mode === 'NON_IDEMPOTENT_DUP_APPLY' && state.seenIdempotencyKeys.has(idempotencyKey)) {
      const current = state.balances.get(key) ?? { balance: 0, clock: 0 };
      state.snapshotClock++;
      const newBalance = current.balance - days;
      state.balances.set(key, { balance: newBalance, clock: state.snapshotClock });
      res.json({ balance: newBalance, clock: state.snapshotClock });
      return;
    }

    // SILENT_SUCCESS — accept but don't mutate
    if (mode === 'SILENT_SUCCESS') {
      const current = state.balances.get(key) ?? { balance: 0, clock: 0 };
      res.json({ balance: current.balance, clock: current.clock });
      return;
    }

    // NORMAL (and fallthrough for CLOCK_SKEW, OUT_OF_BAND_MUTATION, STALE_SNAPSHOT)
    const current = state.balances.get(key) ?? { balance: 0, clock: 0 };
    state.snapshotClock++;
    const newBalance = current.balance - days;
    const responseBody = { balance: newBalance, clock: state.snapshotClock };
    state.balances.set(key, { balance: newBalance, clock: state.snapshotClock });
    state.seenIdempotencyKeys.set(idempotencyKey, responseBody);
    res.json(responseBody);
  });

  app.post('/balance/credit', async (req: Request, res: Response) => {
    const { employeeId, locationId, leaveType, days, idempotencyKey } = req.body as {
      employeeId: string;
      locationId: string;
      leaveType: string;
      days: number;
      idempotencyKey: string;
    };

    const mode = state.mode;

    if (mode === 'TIMEOUT') {
      await sleep(state.timeoutMs);
      res.status(503).json({ error: 'timeout' });
      return;
    }
    if (mode === 'ERROR_500' && state.errorCountdown > 0) {
      state.errorCountdown--;
      res.status(500).json({ error: 'internal server error' });
      return;
    }
    if (mode === 'ERROR_4XX_PERMANENT') {
      res.status(422).json({ error: 'unprocessable entity' });
      return;
    }
    if (mode === 'SILENT_SUCCESS') {
      const key = makeKey(employeeId, locationId, leaveType);
      const current = state.balances.get(key) ?? { balance: 0, clock: 0 };
      res.json({ balance: current.balance, clock: current.clock });
      return;
    }

    const key = makeKey(employeeId, locationId, leaveType);
    const current = state.balances.get(key) ?? { balance: 0, clock: 0 };
    state.snapshotClock++;
    const newBalance = current.balance + days;
    const responseBody = { balance: newBalance, clock: state.snapshotClock };
    state.balances.set(key, { balance: newBalance, clock: state.snapshotClock });
    state.seenIdempotencyKeys.set(idempotencyKey, responseBody);
    res.json(responseBody);
  });

  // ──────────────────── Batch endpoint ────────────────────

  app.get('/batch', (_req: Request, res: Response) => {
    const mode = state.mode;

    // STALE_SNAPSHOT: deliver a batch with clock older than current
    const snapshotClock = mode === 'STALE_SNAPSHOT'
      ? Math.max(0, state.snapshotClock - 10)
      : state.snapshotClock;

    const records: Array<{
      employeeId: string;
      locationId: string;
      leaveType: string;
      balance: number;
      clock: number;
    }> = [];

    state.balances.forEach((record, compositeKey) => {
      const [employeeId, locationId, leaveType] = compositeKey.split('|');
      const clock = mode === 'CLOCK_SKEW'
        ? Math.max(0, record.clock - 5) // non-monotonic
        : record.clock;
      records.push({ employeeId, locationId, leaveType, balance: record.balance, clock });
    });

    res.json({ snapshotClock, records });
  });

  return { app, state };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// If run directly as a standalone process
if (require.main === module) {
  const port = parseInt(process.env.HCM_MOCK_PORT ?? '3001', 10);
  const { app } = createHcmMockApp();
  app.listen(port, () => {
    console.log(`HCM Mock server listening on port ${port}`);
  });
}
