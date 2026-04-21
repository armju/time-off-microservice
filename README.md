# Time-Off Microservice

Microservice for managing employee time-off requests (PTO, Sick, Bereavement, Parental) that synchronizes balances with an external **HCM** (Human Capital Management) system treated as an **unreliable source of truth**.

---

## Table of contents

- [Executive summary](#executive-summary)
- [Core problem](#core-problem)
- [Architecture](#architecture)
- [Data model](#data-model)
- [Invariants and challenges](#invariants-and-challenges-covered)
- [Stack](#stack)
- [Requirements](#requirements)
- [Installation](#installation)
- [Running in development](#running-in-development)
- [Manual testing walkthrough](#manual-testing-walkthrough)
- [Automated testing](#automated-testing)
- [Project structure](#project-structure)
- [GraphQL API](#graphql-api)
- [Key technical decisions](#key-technical-decisions)

---

## Executive summary

Employees request time off through a GraphQL API. The system must:

- Preserve balance **integrity** even when HCM fails in 9 different ways.
- Detect and correct **drift** between the local ledger and HCM.
- Guarantee **idempotency** and **convergence** under retries and race conditions.
- Respond **fast to the user** without waiting on HCM (optimistic write + async confirmation).

---

## Core problem

HCM is the official source of truth, but:

- It can **lag** or **time out**.
- It can **apply a change without responding** (silent success).
- It can be **mutated out-of-band** (another system, human admin).
- It can return **stale snapshots** due to eventual consistency.

We can't keep our own authoritative count, but we also can't blindly trust HCM. The solution is a **local append-only ledger** with a **two-layer balance**:

```
hcmBase   = what HCM officially says            (e.g. 20 days)
reserved  = pending requests not yet confirmed  (e.g. 5)
available = hcmBase - reserved                  (= 15)
```

---

## Architecture

```
┌──────────────┐   GraphQL     ┌─────────────────────┐    Outbox    ┌────────────┐
│   Client     │ ────────────> │    Microservice     │ ───────────> │  HCM Mock  │
│  (Frontend)  │               │      (NestJS)       │  <── Verify  │ (Express)  │
└──────────────┘               └──────────┬──────────┘              └────────────┘
                                          │                                  ▲
                                          ▼                                  │
                                   ┌──────────────┐                          │
                                   │    SQLite    │     Inbound sync         │
                                   │   (ledger)   │ ─────────────────────────┘
                                   └──────────────┘
```

### Main components

| Component | Responsibility |
|---|---|
| **GraphQL API** | Submit / approve / reject / cancel + balance and history queries |
| **LedgerService** | Append-only movements; derives balance projections |
| **RequestStateMachine** | Valid state transitions for the request lifecycle |
| **OutboxWorker** | Drains pending entries → HCM, with post-write verify |
| **InboundSync** | Pulls changes from HCM (batch + realtime) |
| **Reconciler** | Detects drift, auto-corrects under threshold, escalates the rest |
| **HCM Mock** | Express simulator with 9 configurable failure modes |

### Applied patterns

- **Transactional outbox** — writes to HCM are decoupled via the `hcm_outbox_entry` table consumed by a worker.
- **Post-write verification (C2)** — after every write, we read back the balance to confirm HCM applied it correctly.
- **Event-sourced ledger** — `balance_ledger_entry` is immutable; projections are rehydrated by folding the ledger.
- **Union result types** in GraphQL — domain errors are first-class (no envelope, no exceptions on the happy path).
- **Logical clocks** (`hcmClock`) — reject stale snapshots and preserve causal ordering.
- **Optimistic concurrency** — `version` column with `expectedVersion` comparison.

---

## Data model

| Table | Role |
|---|---|
| `employee_ref` | Local cache of employees (id, location, manager) |
| `time_off_request` | Request with current state + version |
| `time_off_request_transition` | Audit trail of state changes |
| `balance_ledger_entry` | **Append-only**. Every balance change (reservation, confirmation, cancellation, adjustment) |
| `balance_projection` | Materialized snapshot of `hcmBase / reserved / available` |
| `hcm_outbox_entry` | Queue of pending writes to HCM |
| `hcm_sync_cursor` | Cursor of the last ingested batch (with `hcmClock`) |
| `dimension_projection` | Catalog of valid `(employee, location, leaveType)` tuples with timezone |
| `reconciliation_run` | History of reconciler executions |
| `drift_incident` | Escalated drifts requiring human intervention |
| `idempotency_record` | Cached responses keyed by `idempotencyKey` |

### Request lifecycle

```
                 submit                       approve                  HCM confirms
  [—] ─────────> PENDING_APPROVAL ─────────> APPROVED_PENDING_HCM ─────────> CONFIRMED
                      │                             │                             │
                      │ reject                      │ HCM permanent error         │ cancel
                      ▼                             ▼                             ▼
               REJECTED_BY_MANAGER          REJECTED_BY_HCM                 CANCEL_REQUESTED ─┐
                                                                                              │
                                                                                         HCM credit
                                                                                              │
                                                                                              ▼
                                                                                          CANCELLED
```

---

## Invariants and challenges covered

### Invariants (property-based tested)

- **I1** — `available ≥ 0` at all times.
- **I2** — idempotency by `idempotencyKey` and by `outbox_entry.id`.
- **I3** — `available = hcmBase - reserved` always.
- **I4** — `version` is monotonically increasing per request.
- **I5** — the system converges to the correct state after any sequence of transient failures.
- **I6** — `hcmClock` is monotonic; stale snapshots are rejected.

### Challenges solved (C1–C10)

| # | Challenge | Solution |
|---|---|---|
| C1 | Dual source of truth | Local ledger + separate `hcmBase` projection |
| C2 | HCM applies but doesn't respond | Verification GET after the POST |
| C3 | Out-of-band mutation in HCM | Periodic reconciler + realtime read on `HCM_VERIFIED` |
| C4 | Concurrent reservation race | `reserved` blocks locally before hitting the outbox |
| C5 | HCM timeout | Retry with the same `outbox_entry.id` as idempotency key |
| C6 | Cancellation after confirmation | Compensating CREDIT to the outbox |
| C7 | Stale HCM snapshot | Rejection via retrograde `hcmClock` |
| C8 | Invalid inputs | Defensive validation of dimensions, dates, overlaps |
| C9 | Detected drift | Auto-correct under threshold, `DriftIncident` over it |
| C10 | Per-location timezones | `dimension_projection.timezone` used across all date math |

---

## Stack

- **Node.js ≥ 20** (uses native `crypto.randomUUID` and `fetch`)
- **NestJS 11** — modular framework with DI
- **TypeORM 0.3** on **better-sqlite3 12** — embedded DB with WAL
- **GraphQL** (Apollo Server 5) — code-first schema via decorators
- **graphql-subscriptions** — pubsub for `timeOffRequestUpdated`
- **dayjs** + **decimal.js** — date/decimal arithmetic
- **Jest 30** + **fast-check 4** — unit + integration + property-based
- **supertest** — HTTP integration
- **ts-node** — script and test execution

---

## Requirements

- Node.js ≥ 20
- npm
- OS: Windows / Linux / macOS

No Docker, PostgreSQL, Redis or any external service required.

---

## Installation

```bash
npm install
```

---

## Running in development

You need **two terminals**:

**Terminal A** — the NestJS app (port 3000):
```bash
npm run start:dev
```

**Terminal B** — the HCM mock (port 3001):
```bash
npm run hcm-mock
```

The app automatically creates `./data/timeoff.db` with all tables on first run.

GraphQL Playground: http://localhost:3000/graphql

---

## Manual testing walkthrough

### 1 · Seed HCM balance

```powershell
# PowerShell
Invoke-RestMethod -Method Post -Uri http://localhost:3001/__control/seed `
  -ContentType 'application/json' `
  -Body '{"employeeId":"emp-1","locationId":"loc-ES","leaveType":"PTO","balance":20}'
```

```bash
# Bash
curl -X POST http://localhost:3001/__control/seed \
  -H "Content-Type: application/json" \
  -d '{"employeeId":"emp-1","locationId":"loc-ES","leaveType":"PTO","balance":20}'
```

### 2 · Seed local dimension + employee

```bash
npm run seed
```

Defaults to `emp-1 / loc-ES / PTO / Europe/Madrid`. Optional arguments:
```bash
npm run seed -- <employeeId> <locationId> <leaveType> <timezone>
```

### 3 · Open the Playground and set headers

http://localhost:3000/graphql → **HTTP HEADERS** tab:
```json
{ "x-user-id": "emp-1", "x-user-role": "EMPLOYEE" }
```

### 4 · Query balance (fetching live value from HCM)

```graphql
query {
  myBalance(employeeId: "emp-1", leaveType: PTO, freshness: HCM_VERIFIED) {
    hcmBaseDays
    reservedDays
    availableDays
    lastSyncedAt
    freshness
  }
}
```
Expected: `hcmBaseDays: 20, reservedDays: 0, availableDays: 20`.

### 5 · Submit a request

```graphql
mutation {
  submitTimeOffRequest(input: {
    employeeId: "emp-1"
    locationId: "loc-ES"
    leaveType: PTO
    startDate: "2026-05-04"
    endDate: "2026-05-08"
    idempotencyKey: "req-001"
  }) {
    __typename
    ... on GqlTimeOffRequestSubmitted { request { id state dayCount } }
    ... on GqlInsufficientBalance { message availableDays requestedDays }
    ... on GqlInvalidDimensionCombination { message }
    ... on GqlOverlappingRequest { overlappingRequestId }
    ... on GqlPastDateNotAllowed { earliestAllowedDate }
  }
}
```

### 6 · Approve (switch header to manager)

```json
{ "x-user-id": "manager-1", "x-user-role": "MANAGER" }
```

```graphql
mutation {
  approveTimeOffRequest(input: {
    requestId: "<id-from-step-5>"
    expectedVersion: 0
    idempotencyKey: "approve-001"
  }) {
    __typename
    ... on GqlTimeOffRequestApproved { request { id state } }
    ... on GqlStaleVersion { expectedVersion currentVersion }
  }
}
```

In Terminal A's logs you'll see the worker running `POST /balance/deduct` + `GET /balance` (C2 verification). After ~1s: state `CONFIRMED`.

### 7 · Exercise mock failure modes

```powershell
# C2 — HCM applies but responds with error
Invoke-RestMethod -Method Post -Uri http://localhost:3001/__control/mode `
  -ContentType 'application/json' -Body '{"mode":"SILENT_SUCCESS"}'

# C5 — timeout, idempotent retry
Invoke-RestMethod -Method Post -Uri http://localhost:3001/__control/mode `
  -ContentType 'application/json' -Body '{"mode":"TIMEOUT"}'

# C3 — out-of-band mutation
Invoke-RestMethod -Method Post -Uri http://localhost:3001/__control/mutate `
  -ContentType 'application/json' `
  -Body '{"employeeId":"emp-1","locationId":"loc-ES","leaveType":"PTO","balance":10}'

# Back to normal
Invoke-RestMethod -Method Post -Uri http://localhost:3001/__control/mode `
  -ContentType 'application/json' -Body '{"mode":"NORMAL"}'
```

Available modes: `NORMAL` · `SILENT_SUCCESS` · `TIMEOUT` · `NETWORK_ERROR` · `PERMANENT_ERROR` · `STALE_READ` · `WRONG_VALUE` · `SLOW` · `UNAVAILABLE`.

### 8 · Admin / reconciliation

With the manager header:
```graphql
mutation { triggerReconciliation }
query    { driftIncidents { id kind expected actual status } }
query    { reconciliationRuns { id startedAt scanned drifts } }
```

---

## Automated testing

```bash
npm test              # 60 tests: unit + integration + e2e + property-based
npm run test:cov      # with coverage
npm run test:watch    # watch mode
```

### Coverage

| Module | Coverage |
|---|---|
| `domain/` | 95%+ |
| `workers/` | 75%+ |
| `graphql/` | (via e2e) |

### Test types

- **Unit** — each service with minimal mocks.
- **Integration** — services + real repos against in-memory SQLite.
- **E2E** — full NestJS + HCM mock (Express) on an ephemeral port, covering C1–C9 + I1/I2/I5.
- **Property-based** — fast-check against invariants: I1 non-negativity, fold determinism, `hcmClock` monotonicity, state graph acyclicity.

---

## Project structure

```
src/
├── common/
│   └── enums.ts                    Domain enums and constants
├── database/
│   ├── database.module.ts
│   └── entities/                    11 TypeORM entities
├── domain/
│   ├── calendar/                    Timezone-aware day arithmetic (C10)
│   ├── ledger/                      Append-only + projections
│   ├── request/                     State machine + submit
│   └── validator/                   Dimension validation (C8)
├── graphql/
│   ├── graphql.module.ts
│   ├── resolvers/                   TimeOff · Balance · Admin
│   └── types/                       Object/Input/Union types
├── hcm/
│   └── hcm-client.service.ts        Fetch client with typed errors
├── workers/
│   ├── event-bus.service.ts         EventEmitter + PubSub
│   ├── inbound-sync.service.ts      Batch + realtime reads
│   ├── outbox-worker.service.ts     Processor + post-write verify
│   └── reconciler.service.ts        Drift detection and correction
├── app.module.ts
└── main.ts

test/
├── hcm-mock/
│   └── hcm-mock-server.ts           Express mock with 9 failure modes
├── e2e/
│   └── hcm-scenarios.spec.ts        14 E2E tests covering C1–C9
└── property/
    └── ledger-properties.spec.ts    5 fast-check properties

scripts/
└── seed.ts                          Seed local dimension + employee
```

---

## GraphQL API

### Queries

| Query | Description |
|---|---|
| `myBalance(employeeId, leaveType, freshness)` | Balance with `LOCAL_LATEST` or `HCM_VERIFIED` freshness |
| `allBalances(employeeId)` | All balances for an employee |
| `timeOffRequest(id)` | Detail + transitions |
| `myTimeOffRequests(employeeId)` | Employee history |
| `teamTimeOffRequests(managerId)` | Requests under the manager |
| `driftIncidents` | Unresolved drifts (admin) |
| `reconciliationRuns` | Reconciler history (admin) |

### Mutations

| Mutation | Union result |
|---|---|
| `submitTimeOffRequest` | Submitted / InsufficientBalance / InvalidDimension / Overlapping / PastDate / DuplicateKey |
| `approveTimeOffRequest` | Approved / StaleVersion / ApprovalFailed / SelfApproval / NotFound |
| `rejectTimeOffRequest` | Rejected / StaleVersion / NotFound |
| `cancelTimeOffRequest` | CancellationInitiated / NotCancellable / WindowClosed / StaleVersion |
| `triggerReconciliation` | Boolean |
| `resolveDriftIncident(id, resolution)` | Boolean |

### Subscriptions

- `timeOffRequestUpdated(requestId)` — notifies when the worker confirms or fails HCM sync.

### Public enums

- `LeaveType`: `PTO` · `SICK` · `BEREAVEMENT` · `PARENTAL`
- `BalanceFreshness`: `LOCAL_LATEST` · `HCM_VERIFIED`
- `TimeOffRequestState`: `PENDING_APPROVAL` · `APPROVED_PENDING_HCM` · `CONFIRMED` · `REJECTED_BY_MANAGER` · `REJECTED_BY_HCM` · `FAILED_HCM_UNREACHABLE` · `CANCEL_REQUESTED` · `CANCELLED`

---

## Key technical decisions

| Decision | Why |
|---|---|
| **Union result types** instead of envelope | Domain errors are first-class, typed in the schema, and don't throw exceptions on the happy path |
| **Append-only ledger** instead of UPDATE | Full auditability + fold-based reconstruction + simpler testing |
| **Post-write verify** (C2) | Lockstep with HCM prevents ambiguous responses from corrupting the ledger |
| **Logical clock** per entry | Causal ordering without relying on timestamps (which can go backwards) |
| **`crypto.randomUUID`** instead of the `uuid` lib | Native to Node 20+; avoids ESM/CJS incompatibilities |
| **better-sqlite3** instead of sqlite3 | Synchronous, 2× faster, WAL-safe |
| **Interval-based workers** instead of external queues | Smaller footprint for a take-home; trivially swappable for BullMQ/Temporal in production |
| **`strictPropertyInitialization: false`** | Standard TypeORM pattern: the ORM hydrates properties via reflect-metadata, bypassing the constructor |

---

## npm scripts

| Script | Description |
|---|---|
| `npm run start:dev` | NestJS app in watch mode (3000) |
| `npm run start:prod` | Build + production run |
| `npm run hcm-mock` | Standalone HCM mock (3001) |
| `npm run seed` | Seed dimension + employee |
| `npm test` | Full test suite (60 tests) |
| `npm run test:cov` | Coverage report |
| `npm run test:e2e` | E2E only |
| `npm run lint` | ESLint with --fix |
| `npm run format` | Prettier |

---

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | NestJS HTTP port |
| `DATABASE_URL` | `./data/timeoff.db` | SQLite file path |
| `HCM_BASE_URL` | `http://localhost:3001` | HCM base URL (mock or real) |
| `HCM_AUTH_TOKEN` | — | Bearer token for HCM |
| `OUTBOX_WORKER_TICK_MS` | `500` | Outbox worker interval |
| `BATCH_SYNC_INTERVAL_MS` | — | Inbound batch sync interval |
| `RECONCILER_INTERVAL_MS` | — | Reconciler interval |
| `AUTO_CORRECT_THRESHOLD_DAYS` | `0.5` | Drift auto-correction threshold |
| `HCM_MOCK_PORT` | `3001` | HCM mock port |

---

## Assessment deliverables

1. **TRD** (78 pages) — design document written before implementation.
2. **Code** — this repository.
3. **Tests** — 60 passing (unit + integration + e2e + property-based).
4. **Operational guide** — this README.

---

## License

UNLICENSED — private material for technical evaluation.
