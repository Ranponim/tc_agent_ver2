# Analytics Backend API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add read-only server-side analytics aggregation and expose `/analytics/dimensions` and `/analytics/overview` from the existing Fastify API.

**Architecture:** A focused `src/analytics` module converts run summaries, runtime events, and artifact metadata into canonical activities, then aggregates them using normalized filters. `RuntimeManager` provides one read-only snapshot method, while the API owns query parsing and response delivery. A bounded 30-second in-memory cache wraps deterministic aggregation and is invalidated whenever RuntimeManager appends an event.

**Tech Stack:** TypeScript 5.7, Node.js 22 APIs, Fastify 5, Zod 3, Vitest 3.

## Global Constraints

- Compute analytics from existing run, event, and artifact stores; do not add a database or persisted summaries.
- Include runs by `startedAt`; `from` is inclusive and `to` is exclusive.
- Default to the latest seven days in UTC.
- Repeated values within a dimension use OR; different dimensions use AND.
- Do not infer skill calls from prompt text.
- Count artifacts from registered `ArtifactMetadata`, deduplicated by `artifactId`.
- Do not return raw event payloads, prompts, environment values, filesystem paths, or artifact contents.
- Treat running and waiting runs as non-terminal: include them in counts but exclude them from duration and terminal success-rate denominators.
- Use median rather than mean for primary duration metrics.
- Cache normalized queries for 30 seconds and make event appends invalidate the cache.
- Keep existing artifacts and runtime adapters backward compatible.

---

## File Structure

- Create `src/analytics/types.ts`: public analytics request/response contracts and internal snapshot types.
- Create `src/analytics/filters.ts`: Zod query parsing, UTC defaults, normalization, and stable cache keys.
- Create `src/analytics/canonical.ts`: raw runtime event to canonical harness/skill/approval activity mapping.
- Create `src/analytics/aggregate.ts`: deterministic filtering, deduplication, metric, trend, funnel, and dimension calculations.
- Create `src/analytics/service.ts`: 30-second cache and invalidation boundary around aggregation.
- Create `src/analytics/index.ts`: public exports.
- Modify `src/contracts.ts`: optional artifact producer attribution and analytics snapshot store contract support.
- Modify `src/runtime.ts`: read-only analytics snapshot and invalidation listener.
- Modify `src/api.ts`: analytics routes and query validation.
- Modify `src/server.ts`: construct and inject `AnalyticsService`.
- Create `tests/analytics-filters.test.ts`: query validation and normalization tests.
- Create `tests/analytics-canonical.test.ts`: native and upstream canonical mapping tests.
- Create `tests/analytics-aggregate.test.ts`: metric semantics and filtering tests.
- Create `tests/analytics-api.test.ts`: endpoint, cache, empty data, and leakage tests.

### Task 1: Analytics contracts and filter normalization

**Files:**
- Create: `src/analytics/types.ts`
- Create: `src/analytics/filters.ts`
- Create: `src/analytics/index.ts`
- Test: `tests/analytics-filters.test.ts`

**Interfaces:**
- Produces: `AnalyticsFilters`, `AnalyticsOverview`, `AnalyticsDimensions`, `AnalyticsSnapshot`, `parseAnalyticsQuery(query, now?)`, and `analyticsCacheKey(filters)`.
- Consumes: existing `RunMode`, `RunStatus`, `RunSummary`, `RuntimeEvent`, and `ArtifactMetadata`.

- [ ] **Step 1: Write failing filter tests**

```ts
import { describe, expect, it } from "vitest";
import { analyticsCacheKey, parseAnalyticsQuery } from "../src/analytics/index.js";

describe("analytics query parsing", () => {
  it("defaults to the previous seven days using an exclusive upper bound", () => {
    const now = new Date("2026-07-28T12:00:00.000Z");
    expect(parseAnalyticsQuery({}, now)).toMatchObject({
      from: "2026-07-21T12:00:00.000Z",
      to: "2026-07-28T12:00:00.000Z",
      skills: [],
      harnesses: [],
      modes: [],
      statuses: [],
      artifactKinds: []
    });
  });

  it("normalizes repeated filters for stable cache keys", () => {
    const a = parseAnalyticsQuery({
      skill: ["beta", "alpha", "alpha"],
      mode: ["pi-rpc", "test"],
      from: "2026-07-01T00:00:00Z",
      to: "2026-08-01T00:00:00Z"
    });
    const b = parseAnalyticsQuery({
      mode: ["test", "pi-rpc"],
      skill: ["alpha", "beta"],
      from: "2026-07-01T00:00:00.000Z",
      to: "2026-08-01T00:00:00.000Z"
    });
    expect(analyticsCacheKey(a)).toBe(analyticsCacheKey(b));
  });

  it("rejects inverted ranges", () => {
    expect(() => parseAnalyticsQuery({
      from: "2026-08-01T00:00:00Z",
      to: "2026-07-01T00:00:00Z"
    })).toThrow("from must be earlier than to");
  });
});
```

- [ ] **Step 2: Run the filter test and verify failure**

Run: `npx vitest run tests/analytics-filters.test.ts`

Expected: FAIL because `src/analytics/index.ts` does not exist.

- [ ] **Step 3: Define the analytics contracts**

In `src/analytics/types.ts`, define:

```ts
import type {
  ArtifactMetadata,
  RunMode,
  RunStatus,
  RunSummary,
  RuntimeEvent
} from "../contracts.js";

export interface AnalyticsFilters {
  from?: string;
  to?: string;
  skills: string[];
  harnesses: string[];
  modes: RunMode[];
  statuses: RunStatus[];
  artifactKinds: string[];
}

export interface AnalyticsSnapshot {
  runs: RunSummary[];
  eventsByRun: ReadonlyMap<string, RuntimeEvent[]>;
  artifactsByRun: ReadonlyMap<string, ArtifactMetadata[]>;
}

export interface MetricCount {
  started: number;
  completed: number;
  failed: number;
  inProgress: number;
  successRate: number | null;
  medianDurationMs: number | null;
}

export interface AnalyticsOverview {
  filters: AnalyticsFilters;
  range: { from?: string; to?: string };
  kpis: {
    runs: number;
    successRate: number | null;
    medianDurationMs: number | null;
    skillCalls: number;
    artifacts: number;
    approvalRate: number | null;
  };
  runTrend: Array<{ bucket: string; completed: number; failed: number; rejected: number; cancelled: number }>;
  harnessFunnel: Array<{ phase: "plan" | "build" | "evaluate" | "artifact"; runs: number }>;
  harnessPhases: Array<MetricCount & { harness: string; phase: "plan" | "build" | "evaluate" }>;
  skills: Array<MetricCount & { skillId: string; retries: number; artifacts: number }>;
  artifacts: Array<{ kind: string; count: number; totalSize: number }>;
  approvals: {
    requested: number;
    approved: number;
    modified: number;
    rejected: number;
    decisionRate: number | null;
    medianDecisionMs: number | null;
  };
  quality: {
    unclassifiedEventCount: number;
    unattributedArtifactCount: number;
    warnings: string[];
  };
}

export interface AnalyticsDimensions {
  skills: string[];
  harnesses: string[];
  modes: RunMode[];
  statuses: RunStatus[];
  artifactKinds: string[];
  range: { earliest?: string; latest?: string };
}
```

- [ ] **Step 4: Implement query normalization and exports**

In `src/analytics/filters.ts`, use Zod preprocessors that accept either one string or repeated strings. Validate `RunMode` and `RunStatus` with the existing schemas, trim free-form dimensions, deduplicate, sort, and convert dates to `toISOString()`. Export:

```ts
export function parseAnalyticsQuery(
  query: Record<string, unknown>,
  now = new Date()
): AnalyticsFilters;

export function analyticsCacheKey(filters: AnalyticsFilters): string {
  return JSON.stringify(filters);
}
```

Reject invalid timestamps and ranges with the exact message `from must be earlier than to`. Re-export contracts and functions from `src/analytics/index.ts`.

- [ ] **Step 5: Run filter tests and typecheck**

Run: `npx vitest run tests/analytics-filters.test.ts`

Expected: 3 tests PASS.

Run: `npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit**

```powershell
git add -- src/analytics/types.ts src/analytics/filters.ts src/analytics/index.ts tests/analytics-filters.test.ts
git commit -m "feat: define analytics filters and contracts"
```

### Task 2: Canonical event mapping

**Files:**
- Create: `src/analytics/canonical.ts`
- Modify: `src/analytics/index.ts`
- Test: `tests/analytics-canonical.test.ts`

**Interfaces:**
- Consumes: `RuntimeEvent`.
- Produces: `CanonicalActivity`, `CanonicalHarnessActivity`, `CanonicalSkillActivity`, `CanonicalApprovalActivity`, and `mapCanonicalActivity(event)`.

- [ ] **Step 1: Write failing mapping tests**

```ts
import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../src/contracts.js";
import { mapCanonicalActivity } from "../src/analytics/index.js";

function event(type: string, payload: unknown = {}, overrides: Partial<RuntimeEvent> = {}): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: "evt_1",
    runId: "run_1",
    sequence: 1,
    nodeId: "node_1",
    type,
    source: "tc-test-skill",
    payload,
    visibility: "summary",
    occurredAt: "2026-07-28T00:00:00.000Z",
    ...overrides
  };
}

describe("canonical analytics mapping", () => {
  it("maps native harness lifecycle events", () => {
    expect(mapCanonicalActivity(event("harness.plan.started"))).toMatchObject({
      kind: "harness",
      phase: "plan",
      lifecycle: "started",
      harness: "tc-test-skill"
    });
  });

  it("maps only explicitly identified skill calls", () => {
    expect(mapCanonicalActivity(event("skill.started", {
      skillId: "design_pairwise_tests",
      invocationId: "call_1"
    }))).toMatchObject({
      kind: "skill",
      skillId: "design_pairwise_tests",
      invocationId: "call_1",
      lifecycle: "started"
    });
    expect(mapCanonicalActivity(event("message.updated", {
      text: "please use design_pairwise_tests"
    }))).toBeUndefined();
  });

  it("maps approval decisions", () => {
    expect(mapCanonicalActivity(event("approval.approved", {
      approvalId: "approval_1"
    }))).toMatchObject({
      kind: "approval",
      approvalId: "approval_1",
      lifecycle: "approved"
    });
  });
});
```

- [ ] **Step 2: Run the mapping test and verify failure**

Run: `npx vitest run tests/analytics-canonical.test.ts`

Expected: FAIL because `mapCanonicalActivity` is not exported.

- [ ] **Step 3: Implement canonical activity types and native mappings**

In `src/analytics/canonical.ts`, define discriminated unions containing `eventId`, `runId`, `nodeId`, and `occurredAt`. Implement exact mappings for:

```ts
const HARNESS_TYPES = {
  "harness.plan.started": ["plan", "started"],
  "harness.plan.finished": ["plan", "completed"],
  "harness.plan.failed": ["plan", "failed"],
  "harness.build.started": ["build", "started"],
  "harness.build.finished": ["build", "completed"],
  "harness.build.failed": ["build", "failed"],
  "harness.evaluate.started": ["evaluate", "started"],
  "harness.evaluate.finished": ["evaluate", "completed"],
  "harness.evaluate.failed": ["evaluate", "failed"]
} as const;
```

Use `event.source` as the harness identity for native events. Map `skill.started`, `skill.finished`, and `skill.failed` only when payload contains non-empty `skillId` and `invocationId`. Map `approval.requested`, `approval.approved`, `approval.modified`, and `approval.rejected` only when payload contains a non-empty `approvalId`.

Return `undefined` for every unrecognized or incomplete event.

- [ ] **Step 4: Add explicit OMP/Pi mapper extension points**

Export:

```ts
export type RuntimeAnalyticsMapper = (event: RuntimeEvent) => CanonicalActivity | undefined;

export function mapCanonicalActivity(
  event: RuntimeEvent,
  upstreamMappers: readonly RuntimeAnalyticsMapper[] = []
): CanonicalActivity | undefined;
```

Run upstream mappers after native mappings. Do not parse prompt or message text. Re-export the new API from `src/analytics/index.ts`.

- [ ] **Step 5: Run tests and typecheck**

Run: `npx vitest run tests/analytics-canonical.test.ts tests/analytics-filters.test.ts`

Expected: all tests PASS.

Run: `npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit**

```powershell
git add -- src/analytics/canonical.ts src/analytics/index.ts tests/analytics-canonical.test.ts
git commit -m "feat: normalize analytics lifecycle events"
```

### Task 3: Deterministic aggregation and dimensions

**Files:**
- Create: `src/analytics/aggregate.ts`
- Modify: `src/analytics/index.ts`
- Modify: `src/contracts.ts`
- Test: `tests/analytics-aggregate.test.ts`

**Interfaces:**
- Consumes: `AnalyticsSnapshot`, `AnalyticsFilters`, and optional `RuntimeAnalyticsMapper[]`.
- Produces: `aggregateAnalytics(snapshot, filters, mappers?)` and `collectAnalyticsDimensions(snapshot, mappers?)`.

- [ ] **Step 1: Add backward-compatible artifact attribution**

Modify `ArtifactMetadata` in `src/contracts.ts`:

```ts
export interface ArtifactProducer {
  agentId?: string;
  skillId?: string;
  harness?: string;
  phase?: "plan" | "build" | "evaluate";
  nodeId?: string;
}

export interface ArtifactMetadata {
  // existing fields unchanged
  producer?: ArtifactProducer;
}
```

No store behavior changes in this task; existing metadata without `producer` remains valid.

- [ ] **Step 2: Write failing aggregation tests**

Create fixtures for:

- one completed `test` run with plan/build/evaluate pairs;
- one failed `pi-rpc` run;
- a repeated skill start followed by completion, representing one retry;
- a terminal harness event without a start;
- duplicate artifact IDs;
- one attributed and one unattributed artifact;
- one approval request and approval decision.

Assert:

```ts
const result = aggregateAnalytics(snapshot, filters);
expect(result.kpis).toMatchObject({
  runs: 2,
  artifacts: 2
});
expect(result.harnessFunnel).toEqual([
  { phase: "plan", runs: 1 },
  { phase: "build", runs: 1 },
  { phase: "evaluate", runs: 1 },
  { phase: "artifact", runs: 1 }
]);
expect(result.skills[0]).toMatchObject({
  skillId: "design_pairwise_tests",
  started: 2,
  completed: 1,
  retries: 1,
  artifacts: 1
});
expect(result.quality.unattributedArtifactCount).toBe(1);
```

Add separate tests for inclusive `from`, exclusive `to`, OR within a dimension, AND across dimensions, terminal denominator rules, median duration, and empty results.

- [ ] **Step 3: Run aggregation tests and verify failure**

Run: `npx vitest run tests/analytics-aggregate.test.ts`

Expected: FAIL because aggregation functions do not exist.

- [ ] **Step 4: Implement deterministic helpers**

In `src/analytics/aggregate.ts`, implement small private helpers:

```ts
function median(values: number[]): number | null;
function ratio(numerator: number, denominator: number): number | null;
function matchesRun(run: RunSummary, filters: AnalyticsFilters): boolean;
function dedupeBy<T>(values: T[], key: (value: T) => string): T[];
function utcBucket(iso: string, rangeMs: number): string;
```

Use hourly buckets when the selected range is at most 48 hours and daily UTC buckets otherwise. Sort all dimension arrays and metric tables deterministically.

- [ ] **Step 5: Implement canonical aggregation**

Implement `aggregateAnalytics` with these exact rules:

- Load only runs matching date, mode, and status filters.
- Restrict events and artifacts to included run IDs.
- Apply skill and harness filters to their metric sections; a run remains in run KPIs unless the filter requires that it contain a matching canonical activity.
- Apply artifact kind filters by requiring the run to contain a matching registered artifact.
- Deduplicate events by `eventId` and artifacts by `artifactId`.
- Pair lifecycle starts and terminals by invocation ID for skills and by run/node/phase retry order for harness phases.
- Count terminal-only activities but omit their duration.
- Compute run success rate as completed divided by completed, failed, rejected, and cancelled.
- Count funnel membership once per run per phase.
- Attribute artifact counts only from `artifact.producer`.
- Add warnings when unclassified events or unattributed artifacts are non-zero.

Implement `collectAnalyticsDimensions` from the same canonical mapping and registered artifacts.

- [ ] **Step 6: Run aggregation tests, complete suite, and typecheck**

Run: `npx vitest run tests/analytics-aggregate.test.ts`

Expected: all aggregation tests PASS.

Run: `npm test`

Expected: existing and new tests PASS.

Run: `npm run typecheck`

Expected: PASS.

- [ ] **Step 7: Commit**

```powershell
git add -- src/contracts.ts src/analytics/aggregate.ts src/analytics/index.ts tests/analytics-aggregate.test.ts
git commit -m "feat: aggregate runtime analytics"
```

### Task 4: Runtime snapshot and cache service

**Files:**
- Create: `src/analytics/service.ts`
- Modify: `src/analytics/index.ts`
- Modify: `src/runtime.ts`
- Test: `tests/analytics-service.test.ts`

**Interfaces:**
- Consumes: `RuntimeManager.analyticsSnapshot()`.
- Produces: `AnalyticsService.overview(filters)`, `AnalyticsService.dimensions()`, `AnalyticsService.invalidate()`, and `RuntimeManager.onAnalyticsChanged(listener)`.

- [ ] **Step 1: Write failing service tests with a controllable clock**

```ts
import { describe, expect, it, vi } from "vitest";
import { AnalyticsService } from "../src/analytics/index.js";

it("caches normalized overview queries for 30 seconds", async () => {
  const load = vi.fn().mockResolvedValue(snapshot);
  let now = 1_000;
  const service = new AnalyticsService({
    load,
    now: () => now,
    ttlMs: 30_000
  });
  await service.overview(filters);
  await service.overview({ ...filters, skills: [...filters.skills] });
  expect(load).toHaveBeenCalledTimes(1);
  now += 30_001;
  await service.overview(filters);
  expect(load).toHaveBeenCalledTimes(2);
});

it("clears cached dimensions and overviews on invalidation", async () => {
  const load = vi.fn().mockResolvedValue(snapshot);
  const service = new AnalyticsService({ load });
  await service.dimensions();
  await service.overview(filters);
  service.invalidate();
  await service.dimensions();
  await service.overview(filters);
  expect(load).toHaveBeenCalledTimes(4);
});
```

- [ ] **Step 2: Run service tests and verify failure**

Run: `npx vitest run tests/analytics-service.test.ts`

Expected: FAIL because `AnalyticsService` does not exist.

- [ ] **Step 3: Implement `AnalyticsService`**

Use constructor options:

```ts
export interface AnalyticsServiceOptions {
  load: () => Promise<AnalyticsSnapshot>;
  mappers?: readonly RuntimeAnalyticsMapper[];
  now?: () => number;
  ttlMs?: number;
}
```

Keep `Map<string, { expiresAt: number; value: AnalyticsOverview }>` for overview results and one cached dimensions value. Default `ttlMs` to `30_000`. Do not cache rejected promises. `invalidate()` clears both caches.

- [ ] **Step 4: Add a read-only RuntimeManager snapshot**

Add:

```ts
public async analyticsSnapshot(): Promise<AnalyticsSnapshot> {
  const runs = await this.listRuns();
  const eventsByRun = new Map<string, RuntimeEvent[]>();
  const artifactsByRun = new Map<string, ArtifactMetadata[]>();
  await Promise.all(runs.map(async run => {
    eventsByRun.set(run.runId, await this.options.eventStore.list(run.runId, 0));
    artifactsByRun.set(run.runId, await this.options.artifactStore.listByRun(run.runId));
  }));
  return { runs, eventsByRun, artifactsByRun };
}
```

Add `onAnalyticsChanged(listener: () => void): () => void`, maintain a private listener set, and notify it after a successful `append`. This invalidates on run lifecycle, approval, and runtime event changes. Artifact creation in current runtimes is accompanied by `artifact.created`; document that direct store writers must emit the corresponding event until `ArtifactStore` gains subscriptions.

- [ ] **Step 5: Run service, runtime, and full tests**

Run: `npx vitest run tests/analytics-service.test.ts tests/runtime.test.ts`

Expected: PASS.

Run: `npm test`

Expected: PASS.

Run: `npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit**

```powershell
git add -- src/analytics/service.ts src/analytics/index.ts src/runtime.ts tests/analytics-service.test.ts
git commit -m "feat: add cached analytics service"
```

### Task 5: Fastify analytics endpoints

**Files:**
- Modify: `src/api.ts`
- Modify: `src/server.ts`
- Test: `tests/analytics-api.test.ts`

**Interfaces:**
- Consumes: optional `BuildAppOptions.analytics?: AnalyticsService`.
- Produces: `GET /analytics/dimensions` and `GET /analytics/overview`.

- [ ] **Step 1: Write failing API tests**

Build a real `RuntimeManager` with temporary stores, inject an `AnalyticsService`, and assert:

```ts
const dimensions = await app.inject({
  method: "GET",
  url: "/analytics/dimensions"
});
expect(dimensions.statusCode).toBe(200);
expect(dimensions.json()).toMatchObject({
  skills: [],
  harnesses: [],
  artifactKinds: []
});

const overview = await app.inject({
  method: "GET",
  url: "/analytics/overview?from=2026-07-01T00%3A00%3A00Z&mode=test&mode=pi-rpc"
});
expect(overview.statusCode).toBe(200);
expect(overview.json()).toHaveProperty("kpis");
expect(JSON.stringify(overview.json())).not.toContain("inputPath");
expect(JSON.stringify(overview.json())).not.toContain("payload");

const invalid = await app.inject({
  method: "GET",
  url: "/analytics/overview?from=not-a-date"
});
expect(invalid.statusCode).toBe(400);
```

Also test an inverted range and a valid no-match filter returning a zero-valued `200` response.

- [ ] **Step 2: Run API tests and verify failure**

Run: `npx vitest run tests/analytics-api.test.ts`

Expected: FAIL with `404` for analytics routes.

- [ ] **Step 3: Inject the service and add routes**

Extend `BuildAppOptions`:

```ts
analytics?: AnalyticsService;
```

Add:

```ts
app.get("/analytics/dimensions", async (_request, reply) => {
  if (!options.analytics) {
    return reply.code(503).send({
      error: { code: "analytics_unavailable", message: "Analytics is not configured on this server" }
    });
  }
  return options.analytics.dimensions();
});

app.get("/analytics/overview", async (request, reply) => {
  if (!options.analytics) {
    return reply.code(503).send({
      error: { code: "analytics_unavailable", message: "Analytics is not configured on this server" }
    });
  }
  const filters = parseAnalyticsQuery(request.query as Record<string, unknown>);
  return options.analytics.overview(filters);
});
```

Let the existing Zod error handler return structured `400` responses. Convert the custom inverted-range validation into a Zod issue so it follows the same path.

- [ ] **Step 4: Wire service construction and invalidation in `src/server.ts`**

```ts
const analytics = new AnalyticsService({
  load: () => manager.analyticsSnapshot()
});
const unsubscribeAnalytics = manager.onAnalyticsChanged(() => analytics.invalidate());
```

Pass `analytics` into `buildApp`. Register an `onClose` hook that calls `unsubscribeAnalytics`.

- [ ] **Step 5: Run focused and full verification**

Run: `npx vitest run tests/analytics-api.test.ts`

Expected: all endpoint tests PASS.

Run: `npm test`

Expected: all tests PASS with no regressions.

Run: `npm run typecheck`

Expected: PASS.

Run: `npm run build:dashboard`

Expected: PASS; backend contract additions do not break the existing dashboard.

- [ ] **Step 6: Commit**

```powershell
git add -- src/api.ts src/server.ts tests/analytics-api.test.ts
git commit -m "feat: expose runtime analytics API"
```

### Task 6: Final contract verification and documentation

**Files:**
- Modify: `docs/skill-integration.md`
- Test: existing and new test suites.

**Interfaces:**
- Consumes: completed analytics API.
- Produces: documented canonical event requirements for private runtime adapters.

- [ ] **Step 1: Document analytics emission requirements**

Add an `Analytics event contract` section to `docs/skill-integration.md` specifying:

- emit explicit skill lifecycle with stable `skillId` and `invocationId`;
- emit explicit plan/build/evaluate lifecycle;
- never rely on prompt text for analytics;
- attach optional artifact `producer` attribution;
- unmapped events remain observable but are reported as unclassified.

Include the two endpoint names and state that responses contain aggregates only.

- [ ] **Step 2: Run final verification**

Run: `npm test`

Expected: PASS.

Run: `npm run typecheck`

Expected: PASS.

Run: `npm run build:dashboard`

Expected: PASS.

Run: `git diff --check`

Expected: no output.

- [ ] **Step 3: Confirm API response safety manually**

Start the API with the existing development command and request both endpoints:

```powershell
npm run dev:api
Invoke-RestMethod 'http://127.0.0.1:3001/analytics/dimensions'
Invoke-RestMethod 'http://127.0.0.1:3001/analytics/overview'
```

Confirm the responses contain no `inputPath`, `payload`, `storagePath`, prompt, environment variable value, or artifact content fields.

- [ ] **Step 4: Commit**

```powershell
git add -- docs/skill-integration.md
git commit -m "docs: define analytics event contract"
```

## Definition of Done

- Both analytics endpoints return stable, typed JSON contracts.
- Default and explicit filters follow UTC and range-boundary rules.
- Native harness, explicit skill, and approval events are canonicalized without prompt inference.
- Aggregation handles duplicates, retries, incomplete lifecycles, and unattributed artifacts.
- Cache behavior and invalidation are covered by tests.
- Responses do not leak raw payloads or server-local details.
- Existing test, typecheck, and dashboard build commands pass.
