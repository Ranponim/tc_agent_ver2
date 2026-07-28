# Output and Analytics Design

## Objective

Replace the placeholder `Executions` and `Settings` navigation items with two useful product areas:

- `Output` for browsing, previewing, and downloading artifacts registered by TC Agent.
- `Analytics` for comparing run, skill, harness phase, artifact, and approval outcomes.

The Dashboard remains responsible for inspecting and controlling individual runs. The design must remain portable to the internal repository, whose surrounding code has changed while the current execution and settings UI has not.

## Product Information Architecture

The primary navigation becomes:

1. `Dashboard`: run-level observation, event inspection, approval, and runtime control.
2. `Output`: artifact discovery, preview, and download.
3. `Analytics`: cross-run performance, outcome, and bottleneck analysis.

There is no standalone Settings page. Runtime/provider readiness may remain as a compact status indicator on the Dashboard. Environment files, secrets, process restart, and server mutation are outside this feature.

`projectId` and `agentId` are reserved as optional future dimensions. The current deployment has one generic Agent + Skill dashboard, so neither dimension appears as a first-version filter.

## Output

### Scope

Output lists only artifacts registered through TC Agent's `ArtifactStore`. It never scans arbitrary VM directories and never accepts a filesystem path from the browser.

### User capabilities

- Filter artifacts by period, run, skill when attributed, harness, run mode, run status, and artifact kind.
- See artifact name, kind, content type, size, creation time, producing run, and attribution.
- Preview supported text, Markdown, JSON, and image content.
- Download every registered artifact through its opaque artifact ID.
- Navigate from an artifact to its run on the Dashboard.
- Navigate from a filtered Analytics result to the corresponding Output view.

The VM storage path is not returned. The existing logical `artifact://` URI may be shown as diagnostic metadata.

### Preview safety

- The API resolves content by opaque artifact ID.
- Text and JSON previews have a response-size limit.
- Markdown is sanitized before rendering.
- Images are served with the stored content type and a restrictive content security policy.
- HTML, scripts, executables, archives, and unknown binary types are download-only.
- Download responses keep safe `Content-Disposition` filename handling and do not expose the backing storage path.

## Analytics

### First-version filters

All KPI, trend, funnel, skill, artifact, and approval results share the same filters:

- Time range: today, 7 days, 30 days, all, or a custom UTC range.
- Skill.
- Harness.
- Run mode.
- Run status.
- Artifact kind.

Filter state is encoded in URL query parameters. The default period is the latest seven days. An unavailable saved filter value produces an empty result rather than an error.

### Page structure

1. Global filter bar.
2. KPI row:
   - Runs.
   - Run success rate.
   - Median run duration.
   - Skill calls.
   - Registered artifacts.
   - Approval rate.
3. Run trend split by completed, failed, rejected, and cancelled status.
4. Harness funnel: Plan to Build to Evaluate to Artifact.
5. Harness phase metrics: started, completed, failed, completion rate, and median duration.
6. Skill table: calls, completed, failed, success rate, median duration, retries, and attributed artifacts.
7. Artifact distribution by kind, count, and total size.
8. Approval metrics: requested, approved, modified, rejected, decision rate, and median decision time.
9. Data-quality notice for unclassified events and unattributed artifacts.

Counts and durations are displayed together so a frequently invoked but slow or failure-prone activity is visible. Median duration is the primary latency measure.

## Canonical Analytics Model

`AnalyticsService` reads run summaries, runtime events, and artifact metadata and maps them into canonical activities. UI code never interprets raw upstream event type strings.

### Run

- Starts at `RunSummary.startedAt`.
- Ends at `finishedAt` when available.
- Uses the final `RunSummary.status`.
- The time filter includes a run according to its start time.
- Running and waiting runs contribute to counts but not duration or terminal success-rate denominators.

### Harness phase

Canonical phases are `plan`, `build`, and `evaluate`. Canonical lifecycle states are `started`, `completed`, and `failed`.

- Native events such as `harness.plan.started` map directly.
- OMP and Pi adapters map explicit upstream lifecycle events to the same canonical form.
- An invocation is identified by run, node, phase, and retry ordinal.
- Repeated starts before a terminal event create retry attempts.
- A terminal event without a matching start contributes to terminal counts but not duration.
- An unfinished start contributes to started/in-progress counts, not the terminal success-rate denominator.

The funnel counts runs that reached each phase, not raw event totals. This prevents retries from inflating conversion.

### Skill call

A skill call is counted only when the runtime or upstream adapter explicitly identifies a skill and lifecycle. Prompt text is never used to infer execution.

Canonical data includes:

- `skillId`.
- `invocationId`.
- `runId`.
- Optional `nodeId` and harness identity.
- Lifecycle.
- Started and finished timestamps when known.
- Retry ordinal.

Events without a reliable mapping increment `unclassifiedEventCount`; they are not assigned to an artificial `unknown` skill.

### Artifact

Artifacts are counted from `ArtifactStore` metadata, not from `artifact.created` event frequency. `artifactId` is the deduplication key.

Artifact metadata gains an optional, backward-compatible attribution field:

```ts
producer?: {
  agentId?: string;
  skillId?: string;
  harness?: string;
  phase?: "plan" | "build" | "evaluate";
  nodeId?: string;
}
```

Existing artifacts remain valid and appear as `Unattributed`. Attribution must be supplied at artifact registration time or through trusted runtime context; Analytics does not guess it from filenames or prompts.

### Approval

Approval requests and decisions are correlated by approval ID.

- Requests, approvals, modifications, and rejections are counted separately.
- Decision duration runs from request to the first terminal operator decision.
- Duplicate delivery is removed by event ID and approval ID.

## Backend API

### `GET /analytics/dimensions`

Returns the filter values present in stored data:

```ts
interface AnalyticsDimensions {
  skills: string[];
  harnesses: string[];
  modes: RunMode[];
  statuses: RunStatus[];
  artifactKinds: string[];
  range: { earliest?: string; latest?: string };
}
```

### `GET /analytics/overview`

Accepted query parameters:

```text
from, to, skill, harness, mode, status, artifactKind
```

`from` is inclusive and `to` is exclusive. Both are ISO-8601 UTC timestamps. Repeated dimension parameters represent an OR within that dimension; different dimensions combine with AND.

The response contains:

```ts
interface AnalyticsOverview {
  filters: NormalizedAnalyticsFilters;
  range: { from?: string; to?: string };
  kpis: AnalyticsKpis;
  runTrend: RunTrendPoint[];
  harnessFunnel: HarnessFunnelStep[];
  harnessPhases: HarnessPhaseMetric[];
  skills: SkillMetric[];
  artifacts: ArtifactMetric[];
  approvals: ApprovalMetrics;
  quality: {
    unclassifiedEventCount: number;
    unattributedArtifactCount: number;
    warnings: string[];
  };
}
```

The first version returns all sections in one request because the expected volume is at most tens of runs per day. A later version may split heavy sections without changing the canonical service.

### Validation and errors

- Malformed timestamps, inverted ranges, and unsupported enum syntax return `400`.
- Valid filters with no matches return a complete zero-valued response.
- Analytics read failures use the existing structured API error shape.
- Raw event payloads, prompts, environment values, and filesystem paths are never returned.

## Aggregation and Caching

The server computes results from the existing stores on demand. It does not add an analytics database or persisted summary files.

- The cache key is built from normalized filters.
- Cached results live for 30 seconds.
- New runtime events and artifact registrations expose invalidation hooks so cached results can be cleared immediately.
- Cache loss or server restart only causes recomputation.
- Aggregation remains deterministic for the same stored inputs and filters.

The service depends on read-only interfaces rather than concrete JSONL or local filesystem implementations. This keeps it portable to the internal repository.

## Data Flow

1. The client loads available filter values from `/analytics/dimensions`.
2. URL query parameters initialize the filter state.
3. The client requests `/analytics/overview` with the normalized filters.
4. `AnalyticsService` loads run summaries, associated events, and registered artifacts.
5. Runtime-specific mappers produce canonical activities.
6. The aggregator deduplicates, filters, and computes metrics.
7. The API returns aggregate data only.
8. Selecting an artifact metric navigates to Output with the same compatible filters.

## Compatibility and Extensibility

- Optional artifact attribution preserves existing artifact metadata.
- Canonical mappers isolate OMP, Pi, and future harness-specific event types.
- Optional future `agentId` and `projectId` dimensions can be added without redefining current metrics.
- Unknown event types degrade into a visible data-quality count rather than incorrect metrics.
- The API does not rely on the current React component layout.

## Security

The deployment is an internal VM reachable by anyone who knows the URL. This feature therefore:

- Does not expose `.env` files or environment values.
- Does not expose arbitrary server files or accept filesystem paths.
- Does not expose backing artifact paths.
- Does not add restart, delete, cleanup, or configuration mutation controls.
- Sanitizes previews and limits preview size.
- Returns aggregate analytics rather than raw sensitive payloads.

Authentication remains advisable as a separate deployment improvement, but is not introduced by this feature.

## Testing

### Unit tests

- Canonical mapping for native, OMP, and Pi events.
- Retry and duplicate handling.
- Started-only and terminal-only lifecycle cases.
- Run status denominator rules.
- Median duration calculations.
- Approval correlation.
- Artifact deduplication and unattributed handling.
- Filter combinations and UTC boundary behavior.
- Cache key normalization and invalidation.

### API tests

- Dimensions response.
- Default seven-day range.
- Repeated filters and cross-dimension AND behavior.
- Empty result shape.
- Invalid timestamp and inverted range errors.
- No leakage of event payloads, storage paths, or environment data.

### Output tests

- Registered artifacts only.
- Safe preview allowlist and size limits.
- Sanitized Markdown.
- Download-only behavior for unsafe content types.
- Download metadata and filename safety.
- Unknown artifact IDs return `404`.

### UI tests

- Navigation between Dashboard, Output, and Analytics.
- URL-backed filter restoration.
- Filters update every analytics section consistently.
- Loading, empty, partial-data, and error states.
- Analytics-to-Output drill-down.

## Delivery Sequence

1. Introduce canonical analytics types, mappers, and aggregation tests.
2. Add read-only store access required by `AnalyticsService`.
3. Add dimensions and overview API endpoints with validation and caching.
4. Add optional artifact producer attribution.
5. Build Output APIs and UI.
6. Build Analytics filters, KPI, trend, funnel, and tables.
7. Replace placeholder navigation and add cross-page drill-down.

The backend analytics API is implemented before the Analytics page, as requested.
