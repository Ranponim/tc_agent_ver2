# Analytics Backend API Final Fix Report

## Scope

This fix wave addresses every Important and Minor item in
`final-findings.md`, the source-compatible producer-attribution
recommendations, and the cross-interaction issues found during independent
final review. The implementation remains aggregate-only: it does not infer
analytics identity from prompts, messages, tool names, or filenames, and it
does not return raw event payloads or artifact content.

## Finding Resolution

### Important findings

1. **Stable, bounded analytics caching**
   - `parseAnalyticsQuery` gives implicit ranges a shared 30-second cache
     identity using the future exclusive bucket edge, so a current-bucket run
     remains eligible.
   - Explicit `from` and `to` values remain exact.
   - `AnalyticsService` prunes expired entries and bounds overview entries with
     least-recently-used eviction (default 128).
   - Covered by `tests/analytics-filters.test.ts` and
     `tests/analytics-service.test.ts`.

2. **Authoritative sequence ordering**
   - Canonical activities preserve runtime `sequence`.
   - Events and activities pair by run and sequence; timestamps are used only
     for duration calculation.
   - Same-millisecond skill retries, harness retries, and approvals are
     covered in `tests/analytics-canonical.test.ts` and
     `tests/analytics-aggregate.test.ts`.

3. **Section-level filtering with complete-run cohorts**
   - Skill and harness selections identify the complete run cohort while
     restricting their own metric tables/funnels.
   - Artifact-kind selection restricts artifact distribution and artifact
     funnel membership.
   - Run KPIs, trends, approvals, and quality retain complete selected-run
     semantics; headline skill/artifact counts retain cohort semantics.
   - Mixed-value runs and multi-select OR behavior are covered in
     `tests/analytics-aggregate.test.ts`.

4. **Production OMP/Pi analytics mapping**
   - Added strict exact-type OMP/Pi mappers and wired them into the production
     `AnalyticsService`.
   - Skill mapping requires explicit `skillId` plus `invocationId`.
   - Harness mapping requires explicit `harness`, exact
     `plan|build|evaluate` phase, and stable `phaseInvocationId`.
   - Generic `toolName`, `toolCallId`, prompts, messages, and generated node
     patterns are never promoted into analytics identity.
   - Actual `OmpRpcAdapter` and `PiRpcAdapter` event shapes are executed and
     queried through the HTTP API in `tests/analytics-api.test.ts`.

### Minor findings

1. **Approval correlation**
   - Approval groups are keyed by run plus approval ID.
   - Outcome totals preserve the first terminal outcome, while decision rate
     and duration use only the first terminal decision after a request.
   - Orphan and pre-request outcomes cannot make decision rate exceed 100%.

2. **Stored identifier normalization**
   - Skill, invocation, approval, harness, artifact-kind, and producer
     identifiers are trimmed consistently.
   - Empty legacy artifact kinds and whitespace-only producers are omitted from
     dimensions/metric sections without invalidating readable legacy metadata.

3. **Rejected loader retry**
   - A rejected analytics snapshot load returns structured
     `500 internal_error`; the next request retries and succeeds rather than
     caching the rejection.

### Source-compatible recommendations

- `ArtifactStore.put` and `LocalArtifactStore.put` accept an optional sixth
  options argument with explicit producer attribution. Existing five-argument
  callers remain valid.
- `LocalArtifactStore` persists normalized producer metadata and reads existing
  metadata that has no producer.
- Producer-only skills/harnesses appear in dimensions, and attributed artifacts
  remain visible without fabricating lifecycle calls.
- `summarizeAndPromote` forwards only an explicitly supplied producer.
- Built-in upstream promotion derives producer metadata only from safe explicit
  top-level `agentId`, `skillId`, `harness`, exact phase, and `nodeId` scalars.
- The optional `ArtifactStore.onChanged` hook invalidates analytics after a
  successful direct registration. Stores without the hook remain
  source-compatible; runtime event appends continue to invalidate caches.

## Independent Final-Review Addenda

- Changed implicit range rounding from the lower bucket edge to the future
  exclusive edge so fresh runs are not omitted.
- Wired explicit producer attribution through the real
  `OrderedUpstreamEvents` promotion path.
- Reasoning redaction now retains only the safe explicit analytics identity
  allowlist and boolean failure state. It reads `isError` from the supported
  top-level, `toolResult`, or `result` envelopes without copying nested content.
- Duplicate Pi `agent_end` plus `agent_settled` terminal events for the same
  explicit phase invocation count once.
- Direct artifact registration invalidation is subscribed and unsubscribed
  with the API analytics lifecycle.

## TDD Evidence

- Baseline before the fix wave: **20 files, 108 tests passed**.
- Cache red phase: implicit identities differed inside one TTL window and LRU
  reload count was wrong; focused tests failed **2** assertions.
- Sequence/filter/approval/normalization red phase: focused tests failed **7**
  assertions.
- Adapter/options red phase: producer propagation and production mapper
  expectations failed **3** assertions; reject-once behavior was first captured
  as a passing characterization.
- Legacy empty-kind red phase: focused aggregation failed **1** assertion.
- Exclusive-upper-bound red phase: current-bucket range received
  `12:00:00Z` instead of `12:00:30Z`.
- Cross-interaction red phases reproduced:
  - promoted production artifact missing `producer`;
  - reasoning-redacted terminal missing explicit IDs;
  - nested `toolResult.isError` becoming a completed terminal;
  - Pi dual terminal producing two completions;
  - direct artifact registration leaving cached dimensions stale.
- Harness-attempt isolation red phase reproduced two harnesses sharing the same
  phase-invocation identifier suppressing the second terminal; the correlation
  key now includes run, harness, node/invocation, and phase.
- Each red case was rerun green after its smallest corresponding production
  change.

## Verification

- Independent final review: **0 Critical, 0 Important, 0 Minor**.
- Focused analytics/upstream integration suite: **7 files, 85 tests passed**.
- Full suite: **20 files, 127 tests passed**.
- TypeScript application and dashboard projects: passed.
- Dashboard production build: passed (**32 modules transformed**).
- `git diff --check HEAD`: clean.

## Safety and Compatibility Review

- No prompt/message parsing or arbitrary heuristic classification was added.
- No raw payload, prompt, environment value, filesystem path, or artifact
  content was added to analytics responses.
- Reasoning text remains redacted; only bounded explicit identifiers and a
  boolean failure flag survive whole-event reasoning redaction.
- Artifact attribution remains optional, persisted metadata remains readable,
  and existing `ArtifactStore` implementations remain source-compatible.
- Cache and artifact observers isolate listener failures from successful event
  append and artifact registration semantics.

## Remaining Concerns

None known at the time of final verification.
