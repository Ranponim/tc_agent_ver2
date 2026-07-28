import type {
  ArtifactMetadata,
  ArtifactProducer,
  RunSummary,
  RuntimeEvent
} from "../contracts.js";
import {
  mapCanonicalActivity,
  type CanonicalActivity,
  type CanonicalApprovalActivity,
  type CanonicalHarnessActivity,
  type CanonicalSkillActivity,
  type RuntimeAnalyticsMapper
} from "./canonical.js";
import type {
  AnalyticsDimensions,
  AnalyticsFilters,
  AnalyticsOverview,
  AnalyticsSnapshot,
  MetricCount
} from "./types.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "rejected", "cancelled"]);
const HARNESS_PHASE_ORDER = new Map([
  ["plan", 0],
  ["build", 1],
  ["evaluate", 2]
]);

interface CanonicalRunData {
  activities: CanonicalActivity[];
  unclassifiedEventIds: string[];
  artifacts: ArtifactMetadata[];
}

interface MutableMetric {
  started: number;
  completed: number;
  failed: number;
  durations: number[];
  inProgress: number;
}

interface SkillMetricState extends MutableMetric {
  retries: number;
  artifacts: number;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function matchesRun(run: RunSummary, filters: AnalyticsFilters): boolean {
  const startedAt = Date.parse(run.startedAt);
  if (!Number.isFinite(startedAt)) return false;
  if (filters.from && startedAt < Date.parse(filters.from)) return false;
  if (filters.to && startedAt >= Date.parse(filters.to)) return false;
  if (filters.modes.length > 0 && !filters.modes.includes(run.mode)) return false;
  if (filters.statuses.length > 0 && !filters.statuses.includes(run.status)) return false;
  return true;
}

function dedupeBy<T>(values: T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const identity = key(value);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function utcBucket(iso: string, rangeMs: number): string {
  const date = new Date(iso);
  if (rangeMs <= 48 * HOUR_MS) {
    date.setUTCMinutes(0, 0, 0);
  } else {
    date.setUTCHours(0, 0, 0, 0);
  }
  return date.toISOString();
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareEvents(left: RuntimeEvent, right: RuntimeEvent): number {
  return left.sequence - right.sequence
    || compareText(left.eventId, right.eventId);
}

function compareActivities(left: CanonicalActivity, right: CanonicalActivity): number {
  return compareText(left.runId, right.runId)
    || (left.sequence ?? Number.MAX_SAFE_INTEGER) - (right.sequence ?? Number.MAX_SAFE_INTEGER)
    || compareText(left.eventId, right.eventId);
}

function compareArtifacts(left: ArtifactMetadata, right: ArtifactMetadata): number {
  return compareText(left.artifactId, right.artifactId)
    || compareText(left.createdAt, right.createdAt)
    || compareText(left.runId, right.runId);
}

function trimmedIdentifier(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeProducer(producer: ArtifactProducer | undefined): ArtifactProducer | undefined {
  if (!producer) return undefined;
  const agentId = trimmedIdentifier(producer.agentId);
  const skillId = trimmedIdentifier(producer.skillId);
  const harness = trimmedIdentifier(producer.harness);
  const nodeId = trimmedIdentifier(producer.nodeId);
  const normalized: ArtifactProducer = {
    ...(agentId ? { agentId } : {}),
    ...(skillId ? { skillId } : {}),
    ...(harness ? { harness } : {}),
    ...(producer.phase ? { phase: producer.phase } : {}),
    ...(nodeId ? { nodeId } : {})
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeArtifact(artifact: ArtifactMetadata): ArtifactMetadata {
  const producer = normalizeProducer(artifact.producer);
  return {
    ...artifact,
    kind: artifact.kind.trim(),
    ...(producer ? { producer } : { producer: undefined })
  };
}

function canonicalRunData(
  snapshot: AnalyticsSnapshot,
  runId: string,
  mappers: readonly RuntimeAnalyticsMapper[]
): CanonicalRunData {
  const events = dedupeBy(
    [...(snapshot.eventsByRun.get(runId) ?? [])]
      .filter((value) => value.runId === runId)
      .sort(compareEvents),
    (value) => value.eventId
  );
  const activities: CanonicalActivity[] = [];
  const unclassifiedEventIds: string[] = [];
  for (const value of events) {
    const activity = mapCanonicalActivity(value, mappers);
    if (activity) {
      activities.push(activity);
    } else {
      unclassifiedEventIds.push(value.eventId);
    }
  }

  const artifacts = dedupeBy(
    [...(snapshot.artifactsByRun.get(runId) ?? [])]
      .filter((value) => value.runId === runId)
      .map(normalizeArtifact)
      .sort(compareArtifacts),
    (value) => value.artifactId
  );

  return {
    activities: activities.sort(compareActivities),
    unclassifiedEventIds,
    artifacts
  };
}

function matchesContentFilters(data: CanonicalRunData, filters: AnalyticsFilters): boolean {
  const skillMatches = filters.skills.length === 0 || data.activities.some(
    (activity) => activity.kind === "skill" && filters.skills.includes(activity.skillId)
  ) || data.artifacts.some(
    (artifact) => artifact.producer?.skillId !== undefined
      && filters.skills.includes(artifact.producer.skillId)
  );
  const harnessMatches = filters.harnesses.length === 0 || data.activities.some(
    (activity) => activity.kind === "harness" && filters.harnesses.includes(activity.harness)
  ) || data.artifacts.some(
    (artifact) => artifact.producer?.harness !== undefined
      && filters.harnesses.includes(artifact.producer.harness)
  );
  const artifactMatches = filters.artifactKinds.length === 0 || data.artifacts.some(
    (artifact) => filters.artifactKinds.includes(artifact.kind)
  );
  return skillMatches && harnessMatches && artifactMatches;
}

function durationBetween(start: string, terminal: string): number | undefined {
  const duration = Date.parse(terminal) - Date.parse(start);
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

function emptyMutableMetric(): MutableMetric {
  return {
    started: 0,
    completed: 0,
    failed: 0,
    durations: [],
    inProgress: 0
  };
}

function finalizedMetric(metric: MutableMetric): MetricCount {
  return {
    started: metric.started,
    completed: metric.completed,
    failed: metric.failed,
    inProgress: metric.inProgress,
    successRate: ratio(metric.completed, metric.completed + metric.failed),
    medianDurationMs: median(metric.durations)
  };
}

function aggregateHarnessPhases(
  activities: CanonicalActivity[]
): AnalyticsOverview["harnessPhases"] {
  const metrics = new Map<string, MutableMetric & {
    harness: string;
    phase: CanonicalHarnessActivity["phase"];
  }>();
  const attempts = new Map<string, {
    startedAt?: string;
    metricKey?: string;
    terminalSeen?: boolean;
  }>();

  const metricFor = (activity: CanonicalHarnessActivity) => {
    const key = `${activity.harness}\u0000${activity.phase}`;
    let metric = metrics.get(key);
    if (!metric) {
      metric = {
        ...emptyMutableMetric(),
        harness: activity.harness,
        phase: activity.phase
      };
      metrics.set(key, metric);
    }
    return { key, metric };
  };

  for (const activity of activities) {
    if (activity.kind !== "harness") continue;
    const { key: metricKey, metric } = metricFor(activity);
    const attemptKey = [
      activity.runId,
      activity.harness,
      activity.nodeId,
      activity.phase
    ].join("\u0000");
    const attempt = attempts.get(attemptKey) ?? {};

    if (activity.lifecycle === "started") {
      metric.started += 1;
      attempt.startedAt = activity.occurredAt;
      attempt.metricKey = metricKey;
      attempt.terminalSeen = false;
      attempts.set(attemptKey, attempt);
      continue;
    }

    if (attempt.terminalSeen) continue;
    metric[activity.lifecycle] += 1;
    if (attempt.startedAt) {
      const duration = durationBetween(attempt.startedAt, activity.occurredAt);
      if (duration !== undefined) metric.durations.push(duration);
    }
    attempt.startedAt = undefined;
    attempt.metricKey = undefined;
    attempt.terminalSeen = true;
    attempts.set(attemptKey, attempt);
  }

  for (const attempt of attempts.values()) {
    if (!attempt.startedAt || !attempt.metricKey) continue;
    const metric = metrics.get(attempt.metricKey);
    if (metric) metric.inProgress += 1;
  }

  return [...metrics.values()]
    .sort((left, right) =>
      compareText(left.harness, right.harness)
      || (HARNESS_PHASE_ORDER.get(left.phase) ?? 0) - (HARNESS_PHASE_ORDER.get(right.phase) ?? 0)
    )
    .map(({ harness, phase, ...metric }) => ({
      harness,
      phase,
      ...finalizedMetric(metric)
    }));
}

function aggregateSkills(
  activities: CanonicalActivity[],
  artifacts: ArtifactMetadata[]
): {
  metrics: AnalyticsOverview["skills"];
  callCount: number;
} {
  const metrics = new Map<string, SkillMetricState>();
  const invocations = new Map<string, {
    starts: number;
    terminals: number;
    startedAt?: string;
    skillId: string;
  }>();

  const metricFor = (skillId: string): SkillMetricState => {
    let metric = metrics.get(skillId);
    if (!metric) {
      metric = {
        ...emptyMutableMetric(),
        retries: 0,
        artifacts: 0
      };
      metrics.set(skillId, metric);
    }
    return metric;
  };

  for (const activity of activities) {
    if (activity.kind !== "skill") continue;
    const metric = metricFor(activity.skillId);
    const invocationKey = `${activity.runId}\u0000${activity.skillId}\u0000${activity.invocationId}`;
    const invocation = invocations.get(invocationKey) ?? {
      starts: 0,
      terminals: 0,
      skillId: activity.skillId
    };

    if (activity.lifecycle === "started") {
      metric.started += 1;
      if (invocation.starts > 0) metric.retries += 1;
      invocation.starts += 1;
      invocation.startedAt = activity.occurredAt;
      invocations.set(invocationKey, invocation);
      continue;
    }

    metric[activity.lifecycle] += 1;
    invocation.terminals += 1;
    if (invocation.startedAt) {
      const duration = durationBetween(invocation.startedAt, activity.occurredAt);
      if (duration !== undefined) metric.durations.push(duration);
    }
    invocation.startedAt = undefined;
    invocations.set(invocationKey, invocation);
  }

  for (const invocation of invocations.values()) {
    if (invocation.startedAt) metricFor(invocation.skillId).inProgress += 1;
  }
  for (const artifact of artifacts) {
    if (artifact.producer?.skillId) {
      metricFor(artifact.producer.skillId).artifacts += 1;
    }
  }

  return {
    metrics: [...metrics.entries()]
      .sort(([left], [right]) => compareText(left, right))
      .map(([skillId, metric]) => ({
        skillId,
        ...finalizedMetric(metric),
        retries: metric.retries,
        artifacts: metric.artifacts
      })),
    callCount: [...invocations.values()].reduce(
      (total, invocation) => total + Math.max(invocation.starts, invocation.terminals),
      0
    )
  };
}

function aggregateArtifacts(artifacts: ArtifactMetadata[]): AnalyticsOverview["artifacts"] {
  const metrics = new Map<string, { kind: string; count: number; totalSize: number }>();
  for (const artifact of artifacts) {
    if (!artifact.kind) continue;
    const metric = metrics.get(artifact.kind) ?? {
      kind: artifact.kind,
      count: 0,
      totalSize: 0
    };
    metric.count += 1;
    metric.totalSize += artifact.size;
    metrics.set(artifact.kind, metric);
  }
  return [...metrics.values()].sort((left, right) => compareText(left.kind, right.kind));
}

function aggregateApprovals(
  activities: CanonicalActivity[]
): {
  metrics: AnalyticsOverview["approvals"];
  approvalRate: number | null;
} {
  const grouped = new Map<string, CanonicalApprovalActivity[]>();
  for (const activity of activities) {
    if (activity.kind !== "approval") continue;
    const groupKey = `${activity.runId}\u0000${activity.approvalId}`;
    const values = grouped.get(groupKey) ?? [];
    values.push(activity);
    grouped.set(groupKey, values);
  }

  let requested = 0;
  let approved = 0;
  let modified = 0;
  let rejected = 0;
  let correlatedDecisions = 0;
  const durations: number[] = [];

  for (const values of grouped.values()) {
    values.sort(compareActivities);
    const requestIndex = values.findIndex((activity) => activity.lifecycle === "requested");
    const request = requestIndex >= 0 ? values[requestIndex] : undefined;
    const decision = values.find((activity) => activity.lifecycle !== "requested");
    if (request) requested += 1;
    if (!decision) continue;

    if (decision.lifecycle === "approved") approved += 1;
    if (decision.lifecycle === "modified") modified += 1;
    if (decision.lifecycle === "rejected") rejected += 1;
    if (request) {
      const correlatedDecision = values
        .slice(requestIndex + 1)
        .find((activity) => activity.lifecycle !== "requested");
      if (correlatedDecision) {
        correlatedDecisions += 1;
        const duration = durationBetween(request.occurredAt, correlatedDecision.occurredAt);
        if (duration !== undefined) durations.push(duration);
      }
    }
  }

  const decisions = approved + modified + rejected;
  return {
    metrics: {
      requested,
      approved,
      modified,
      rejected,
      decisionRate: ratio(correlatedDecisions, requested),
      medianDecisionMs: median(durations)
    },
    approvalRate: ratio(approved + modified, decisions)
  };
}

function trendRangeMs(runs: RunSummary[], filters: AnalyticsFilters): number {
  if (filters.from && filters.to) return Date.parse(filters.to) - Date.parse(filters.from);
  if (runs.length === 0) return 0;
  const times = runs.map((run) => Date.parse(run.startedAt));
  const earliest = filters.from ? Date.parse(filters.from) : Math.min(...times);
  const latest = filters.to ? Date.parse(filters.to) : Math.max(...times);
  return Math.max(0, latest - earliest);
}

function aggregateRunTrend(
  runs: RunSummary[],
  filters: AnalyticsFilters
): AnalyticsOverview["runTrend"] {
  type TrendPoint = AnalyticsOverview["runTrend"][number];
  const rangeMs = trendRangeMs(runs, filters);
  const buckets = new Map<string, TrendPoint>();

  for (const run of runs) {
    if (!TERMINAL_RUN_STATUSES.has(run.status)) continue;
    const bucket = utcBucket(run.startedAt, rangeMs);
    const point = buckets.get(bucket) ?? {
      bucket,
      completed: 0,
      failed: 0,
      rejected: 0,
      cancelled: 0
    };
    if (run.status === "completed") point.completed += 1;
    if (run.status === "failed") point.failed += 1;
    if (run.status === "rejected") point.rejected += 1;
    if (run.status === "cancelled") point.cancelled += 1;
    buckets.set(bucket, point);
  }

  return [...buckets.values()].sort((left, right) => compareText(left.bucket, right.bucket));
}

function hasArtifactAttribution(artifact: ArtifactMetadata): boolean {
  const producer = artifact.producer;
  return producer !== undefined && [
    producer.agentId,
    producer.skillId,
    producer.harness,
    producer.phase,
    producer.nodeId
  ].some((value) => typeof value === "string" && value.length > 0);
}

export function aggregateAnalytics(
  snapshot: AnalyticsSnapshot,
  filters: AnalyticsFilters,
  mappers: readonly RuntimeAnalyticsMapper[] = []
): AnalyticsOverview {
  const baseRuns = snapshot.runs
    .filter((run) => matchesRun(run, filters))
    .sort((left, right) =>
      compareText(left.startedAt, right.startedAt)
      || compareText(left.runId, right.runId)
    );
  const dataByRun = new Map(
    baseRuns.map((run) => [run.runId, canonicalRunData(snapshot, run.runId, mappers)])
  );
  const runs = baseRuns.filter((run) => {
    const data = dataByRun.get(run.runId);
    return data !== undefined && matchesContentFilters(data, filters);
  });
  const selectedData = runs.map((run) => dataByRun.get(run.runId) as CanonicalRunData);
  const activities = dedupeBy(
    selectedData.flatMap((data) => data.activities).sort(compareActivities),
    (activity) => activity.eventId
  );
  const artifacts = dedupeBy(
    selectedData.flatMap((data) => data.artifacts).sort(compareArtifacts),
    (artifact) => artifact.artifactId
  );
  const skillActivities = filters.skills.length === 0
    ? activities
    : activities.filter((activity) =>
        activity.kind !== "skill" || filters.skills.includes(activity.skillId)
      );
  const harnessActivities = filters.harnesses.length === 0
    ? activities
    : activities.filter((activity) =>
        activity.kind !== "harness" || filters.harnesses.includes(activity.harness)
      );
  const metricArtifacts = filters.artifactKinds.length === 0
    ? artifacts
    : artifacts.filter((artifact) => filters.artifactKinds.includes(artifact.kind));
  const skillArtifacts = filters.skills.length === 0
    ? metricArtifacts
    : metricArtifacts.filter((artifact) =>
        artifact.producer?.skillId !== undefined
        && filters.skills.includes(artifact.producer.skillId)
      );

  const terminalRuns = runs.filter((run) => TERMINAL_RUN_STATUSES.has(run.status));
  const completedRuns = terminalRuns.filter((run) => run.status === "completed").length;
  const runDurations = terminalRuns.flatMap((run) => {
    if (!run.finishedAt) return [];
    const duration = durationBetween(run.startedAt, run.finishedAt);
    return duration === undefined ? [] : [duration];
  });
  const harnessPhases = aggregateHarnessPhases(harnessActivities);
  const cohortSkills = aggregateSkills(activities, artifacts);
  const skills = aggregateSkills(skillActivities, skillArtifacts);
  const approvals = aggregateApprovals(activities);
  const phaseRuns = new Map<CanonicalHarnessActivity["phase"], Set<string>>([
    ["plan", new Set()],
    ["build", new Set()],
    ["evaluate", new Set()]
  ]);
  for (const activity of harnessActivities) {
    if (activity.kind === "harness") phaseRuns.get(activity.phase)?.add(activity.runId);
  }
  const artifactRuns = new Set(metricArtifacts.map((artifact) => artifact.runId));
  const unclassifiedEventCount = new Set(
    selectedData.flatMap((data) => data.unclassifiedEventIds)
  ).size;
  const unattributedArtifactCount = artifacts.filter(
    (artifact) => !hasArtifactAttribution(artifact)
  ).length;
  const warnings: string[] = [];
  if (unclassifiedEventCount > 0) {
    warnings.push(
      `${unclassifiedEventCount} runtime ${unclassifiedEventCount === 1 ? "event was" : "events were"} not classified`
    );
  }
  if (unattributedArtifactCount > 0) {
    warnings.push(
      `${unattributedArtifactCount} registered ${unattributedArtifactCount === 1 ? "artifact has" : "artifacts have"} no producer attribution`
    );
  }

  return {
    filters,
    range: {
      ...(filters.from ? { from: filters.from } : {}),
      ...(filters.to ? { to: filters.to } : {})
    },
    kpis: {
      runs: runs.length,
      successRate: ratio(completedRuns, terminalRuns.length),
      medianDurationMs: median(runDurations),
      skillCalls: cohortSkills.callCount,
      artifacts: artifacts.length,
      approvalRate: approvals.approvalRate
    },
    runTrend: aggregateRunTrend(runs, filters),
    harnessFunnel: [
      { phase: "plan", runs: phaseRuns.get("plan")?.size ?? 0 },
      { phase: "build", runs: phaseRuns.get("build")?.size ?? 0 },
      { phase: "evaluate", runs: phaseRuns.get("evaluate")?.size ?? 0 },
      { phase: "artifact", runs: artifactRuns.size }
    ],
    harnessPhases,
    skills: skills.metrics,
    artifacts: aggregateArtifacts(metricArtifacts),
    approvals: approvals.metrics,
    quality: {
      unclassifiedEventCount,
      unattributedArtifactCount,
      warnings
    }
  };
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort(compareText);
}

export function collectAnalyticsDimensions(
  snapshot: AnalyticsSnapshot,
  mappers: readonly RuntimeAnalyticsMapper[] = []
): AnalyticsDimensions {
  const runs = [...snapshot.runs].sort((left, right) => compareText(left.runId, right.runId));
  const data = runs.map((run) => canonicalRunData(snapshot, run.runId, mappers));
  const activities = dedupeBy(
    data.flatMap((value) => value.activities).sort(compareActivities),
    (activity) => activity.eventId
  );
  const artifacts = dedupeBy(
    data.flatMap((value) => value.artifacts).sort(compareArtifacts),
    (artifact) => artifact.artifactId
  );
  const starts = runs
    .map((run) => run.startedAt)
    .filter((value) => Number.isFinite(Date.parse(value)))
    .sort(compareText);

  return {
    skills: uniqueSorted([
      ...activities.flatMap((activity) =>
        activity.kind === "skill" ? [activity.skillId] : []
      ),
      ...artifacts.flatMap((artifact) =>
        artifact.producer?.skillId ? [artifact.producer.skillId] : []
      )
    ]),
    harnesses: uniqueSorted([
      ...activities.flatMap((activity) =>
        activity.kind === "harness" ? [activity.harness] : []
      ),
      ...artifacts.flatMap((artifact) =>
        artifact.producer?.harness ? [artifact.producer.harness] : []
      )
    ]),
    modes: [...new Set(runs.map((run) => run.mode))].sort(compareText),
    statuses: [...new Set(runs.map((run) => run.status))].sort(compareText),
    artifactKinds: uniqueSorted(
      artifacts.map((artifact) => artifact.kind).filter(Boolean)
    ),
    range: {
      ...(starts[0] ? { earliest: starts[0] } : {}),
      ...(starts.at(-1) ? { latest: starts.at(-1) } : {})
    }
  };
}
