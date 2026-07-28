import { describe, expect, it } from "vitest";
import type {
  ArtifactMetadata,
  RunSummary,
  RuntimeEvent
} from "../src/contracts.js";
import {
  aggregateAnalytics,
  collectAnalyticsDimensions,
  type AnalyticsFilters,
  type AnalyticsSnapshot,
  type RuntimeAnalyticsMapper
} from "../src/analytics/index.js";

const EMPTY_FILTERS: AnalyticsFilters = {
  skills: [],
  harnesses: [],
  modes: [],
  statuses: [],
  artifactKinds: []
};

function run(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    runId: "run_completed",
    mode: "test",
    status: "completed",
    inputPath: "D:\\inputs\\fixture.md",
    startedAt: "2026-07-28T00:00:00.000Z",
    finishedAt: "2026-07-28T00:10:00.000Z",
    ...overrides
  };
}

function event(
  eventId: string,
  type: string,
  occurredAt: string,
  payload: unknown = {},
  overrides: Partial<RuntimeEvent> = {}
): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId,
    runId: "run_completed",
    sequence: Number(eventId.replace(/\D/g, "")) || 1,
    nodeId: "node_1",
    type,
    source: "test-harness",
    payload,
    visibility: "summary",
    occurredAt,
    ...overrides
  };
}

function artifact(
  artifactId: string,
  kind: string,
  overrides: Partial<ArtifactMetadata> = {}
): ArtifactMetadata {
  return {
    artifactId,
    runId: "run_completed",
    name: `${artifactId}.json`,
    kind,
    uri: `artifact://${artifactId}`,
    contentType: "application/json",
    size: 100,
    sha256: artifactId.padEnd(64, "0"),
    createdAt: "2026-07-28T00:09:00.000Z",
    ...overrides
  };
}

function snapshot(
  runs: RunSummary[],
  eventsByRun: ReadonlyMap<string, RuntimeEvent[]> = new Map(),
  artifactsByRun: ReadonlyMap<string, ArtifactMetadata[]> = new Map()
): AnalyticsSnapshot {
  return { runs, eventsByRun, artifactsByRun };
}

function primarySnapshot(): AnalyticsSnapshot {
  const skillStart = event(
    "evt_7",
    "skill.started",
    "2026-07-28T00:02:00.000Z",
    { skillId: "design_pairwise_tests", invocationId: "skill_call_1" }
  );
  const events = [
    event("evt_1", "harness.plan.started", "2026-07-28T00:00:00.000Z", {}, { nodeId: "plan" }),
    event("evt_2", "harness.plan.finished", "2026-07-28T00:01:00.000Z", {}, { nodeId: "plan" }),
    event("evt_3", "harness.build.started", "2026-07-28T00:02:00.000Z", {}, { nodeId: "build" }),
    event("evt_4", "harness.build.finished", "2026-07-28T00:04:00.000Z", {}, { nodeId: "build" }),
    event("evt_5", "harness.evaluate.started", "2026-07-28T00:05:00.000Z", {}, { nodeId: "evaluate" }),
    event("evt_6", "harness.evaluate.finished", "2026-07-28T00:06:00.000Z", {}, { nodeId: "evaluate" }),
    skillStart,
    skillStart,
    event(
      "evt_8",
      "skill.started",
      "2026-07-28T00:02:30.000Z",
      { skillId: "design_pairwise_tests", invocationId: "skill_call_1" }
    ),
    event(
      "evt_9",
      "skill.finished",
      "2026-07-28T00:03:00.000Z",
      { skillId: "design_pairwise_tests", invocationId: "skill_call_1" }
    ),
    event("evt_10", "harness.build.failed", "2026-07-28T00:04:30.000Z", {}, { nodeId: "terminal_only" }),
    event(
      "evt_11",
      "approval.requested",
      "2026-07-28T00:07:00.000Z",
      { approvalId: "approval_1" }
    ),
    event(
      "evt_12",
      "approval.approved",
      "2026-07-28T00:08:00.000Z",
      { approvalId: "approval_1" }
    )
  ];

  const attributed = artifact("artifact_1", "test-report", {
    producer: {
      skillId: "design_pairwise_tests",
      harness: "test-harness",
      phase: "evaluate",
      nodeId: "evaluate"
    }
  });
  const unattributed = artifact("artifact_2", "log", { size: 20 });

  return snapshot(
    [
      run(),
      run({
        runId: "run_failed",
        mode: "pi-rpc",
        status: "failed",
        startedAt: "2026-07-28T01:00:00.000Z",
        finishedAt: "2026-07-28T01:05:00.000Z"
      })
    ],
    new Map([
      ["run_completed", events],
      ["run_failed", []]
    ]),
    new Map([
      ["run_completed", [attributed, attributed, unattributed]],
      ["run_failed", []]
    ])
  );
}

describe("aggregateAnalytics", () => {
  it("aggregates canonical attempts, registered artifacts, approvals, and quality deterministically", () => {
    const result = aggregateAnalytics(primarySnapshot(), {
      ...EMPTY_FILTERS,
      from: "2026-07-28T00:00:00.000Z",
      to: "2026-07-29T00:00:00.000Z"
    });

    expect(result.kpis).toEqual({
      runs: 2,
      successRate: 0.5,
      medianDurationMs: 450_000,
      skillCalls: 2,
      artifacts: 2,
      approvalRate: 1
    });
    expect(result.harnessFunnel).toEqual([
      { phase: "plan", runs: 1 },
      { phase: "build", runs: 1 },
      { phase: "evaluate", runs: 1 },
      { phase: "artifact", runs: 1 }
    ]);
    expect(result.harnessPhases).toContainEqual({
      harness: "test-harness",
      phase: "build",
      started: 1,
      completed: 1,
      failed: 1,
      inProgress: 0,
      successRate: 0.5,
      medianDurationMs: 120_000
    });
    expect(result.skills).toEqual([{
      skillId: "design_pairwise_tests",
      started: 2,
      completed: 1,
      failed: 0,
      inProgress: 0,
      successRate: 1,
      medianDurationMs: 30_000,
      retries: 1,
      artifacts: 1
    }]);
    expect(result.artifacts).toEqual([
      { kind: "log", count: 1, totalSize: 20 },
      { kind: "test-report", count: 1, totalSize: 100 }
    ]);
    expect(result.approvals).toEqual({
      requested: 1,
      approved: 1,
      modified: 0,
      rejected: 0,
      decisionRate: 1,
      medianDecisionMs: 60_000
    });
    expect(result.quality.unattributedArtifactCount).toBe(1);
    expect(result.quality.warnings).toContain("1 registered artifact has no producer attribution");
  });

  it("includes runs whose startedAt equals the inclusive from bound", () => {
    const result = aggregateAnalytics(snapshot([
      run({ runId: "at_from", startedAt: "2026-07-28T00:00:00.000Z" }),
      run({ runId: "before_from", startedAt: "2026-07-27T23:59:59.999Z" })
    ]), {
      ...EMPTY_FILTERS,
      from: "2026-07-28T00:00:00.000Z",
      to: "2026-07-29T00:00:00.000Z"
    });

    expect(result.kpis.runs).toBe(1);
  });

  it("excludes runs whose startedAt equals the exclusive to bound", () => {
    const result = aggregateAnalytics(snapshot([
      run({ runId: "before_to", startedAt: "2026-07-28T23:59:59.999Z" }),
      run({ runId: "at_to", startedAt: "2026-07-29T00:00:00.000Z" })
    ]), {
      ...EMPTY_FILTERS,
      from: "2026-07-28T00:00:00.000Z",
      to: "2026-07-29T00:00:00.000Z"
    });

    expect(result.kpis.runs).toBe(1);
  });

  it("uses OR within a filter dimension", () => {
    const result = aggregateAnalytics(snapshot([
      run({ runId: "completed_test", mode: "test", status: "completed" }),
      run({ runId: "failed_pi", mode: "pi-rpc", status: "failed" }),
      run({ runId: "failed_omp", mode: "omp-rpc", status: "failed" })
    ]), {
      ...EMPTY_FILTERS,
      modes: ["test", "pi-rpc"]
    });

    expect(result.kpis.runs).toBe(2);
  });

  it("counts a duplicate eventId across included runs only once", () => {
    const duplicate = event(
      "evt_duplicate",
      "skill.started",
      "2026-07-28T00:01:00.000Z",
      { skillId: "deduplicated", invocationId: "call_1" }
    );
    const result = aggregateAnalytics(snapshot([
      run({ runId: "run_a" }),
      run({ runId: "run_b", startedAt: "2026-07-28T01:00:00.000Z" })
    ], new Map([
      ["run_a", [{ ...duplicate, runId: "run_a" }]],
      ["run_b", [{ ...duplicate, runId: "run_b" }]]
    ])), EMPTY_FILTERS);

    expect(result.kpis.skillCalls).toBe(1);
    expect(result.skills[0]?.started).toBe(1);
  });

  it("uses AND across run and content dimensions while selecting complete matching runs", () => {
    const runs = [
      run({ runId: "alpha_test", mode: "test" }),
      run({ runId: "beta_test", mode: "test" }),
      run({ runId: "alpha_pi", mode: "pi-rpc" })
    ];
    const eventsByRun = new Map<string, RuntimeEvent[]>([
      ["alpha_test", [
        event("evt_1", "skill.started", "2026-07-28T00:01:00.000Z", {
          skillId: "alpha",
          invocationId: "alpha_1"
        }, { runId: "alpha_test", source: "harness-a" }),
        event("evt_2", "harness.plan.started", "2026-07-28T00:02:00.000Z", {}, {
          runId: "alpha_test",
          source: "harness-a"
        })
      ]],
      ["beta_test", [
        event("evt_3", "skill.started", "2026-07-28T00:01:00.000Z", {
          skillId: "beta",
          invocationId: "beta_1"
        }, { runId: "beta_test", source: "harness-a" })
      ]],
      ["alpha_pi", [
        event("evt_4", "skill.started", "2026-07-28T00:01:00.000Z", {
          skillId: "alpha",
          invocationId: "alpha_2"
        }, { runId: "alpha_pi", source: "harness-a" })
      ]]
    ]);
    const artifactsByRun = new Map<string, ArtifactMetadata[]>([
      ["alpha_test", [artifact("report_1", "report", { runId: "alpha_test" })]],
      ["beta_test", [artifact("report_2", "report", { runId: "beta_test" })]],
      ["alpha_pi", [artifact("report_3", "report", { runId: "alpha_pi" })]]
    ]);

    const result = aggregateAnalytics(snapshot(runs, eventsByRun, artifactsByRun), {
      ...EMPTY_FILTERS,
      skills: ["missing", "alpha"],
      harnesses: ["harness-a"],
      modes: ["test"],
      statuses: ["completed"],
      artifactKinds: ["report"]
    });

    expect(result.kpis.runs).toBe(1);
    expect(result.skills.map(({ skillId }) => skillId)).toEqual(["alpha"]);
    expect(result.harnessPhases.map(({ harness }) => harness)).toEqual(["harness-a"]);
    expect(result.artifacts).toEqual([{ kind: "report", count: 1, totalSize: 100 }]);
  });

  it("uses only terminal outcomes as success-rate denominators", () => {
    const metricEvents = [
      event("evt_1", "skill.finished", "2026-07-28T00:01:00.000Z", {
        skillId: "terminal",
        invocationId: "completed_only"
      }),
      event("evt_2", "skill.failed", "2026-07-28T00:02:00.000Z", {
        skillId: "terminal",
        invocationId: "failed_only"
      }),
      event("evt_3", "skill.started", "2026-07-28T00:03:00.000Z", {
        skillId: "terminal",
        invocationId: "unfinished"
      })
    ];
    const result = aggregateAnalytics(snapshot([
      run({ runId: "completed", status: "completed" }),
      run({ runId: "failed", status: "failed" }),
      run({ runId: "rejected", status: "rejected" }),
      run({ runId: "cancelled", status: "cancelled" }),
      run({ runId: "running", status: "running", finishedAt: undefined }),
      run({ runId: "waiting", status: "waiting_approval", finishedAt: undefined })
    ], new Map([["completed", metricEvents.map((value) => ({ ...value, runId: "completed" }))]])), EMPTY_FILTERS);

    expect(result.kpis.successRate).toBe(0.25);
    expect(result.kpis.skillCalls).toBe(3);
    expect(result.skills).toEqual([{
      skillId: "terminal",
      started: 1,
      completed: 1,
      failed: 1,
      inProgress: 1,
      successRate: 0.5,
      medianDurationMs: null,
      retries: 0,
      artifacts: 0
    }]);
  });

  it("computes medians from matched durations without terminal-only activities", () => {
    const runs = [
      run({
        runId: "short",
        startedAt: "2026-07-28T00:00:00.000Z",
        finishedAt: "2026-07-28T00:00:00.100Z"
      }),
      run({
        runId: "long",
        startedAt: "2026-07-28T01:00:00.000Z",
        finishedAt: "2026-07-28T01:00:00.300Z"
      })
    ];
    const eventsByRun = new Map<string, RuntimeEvent[]>([
      ["short", [
        event("evt_1", "skill.started", "2026-07-28T00:00:01.000Z", {
          skillId: "timed",
          invocationId: "short"
        }, { runId: "short" }),
        event("evt_2", "skill.finished", "2026-07-28T00:00:01.100Z", {
          skillId: "timed",
          invocationId: "short"
        }, { runId: "short" })
      ]],
      ["long", [
        event("evt_3", "skill.started", "2026-07-28T01:00:01.000Z", {
          skillId: "timed",
          invocationId: "long"
        }, { runId: "long" }),
        event("evt_4", "skill.finished", "2026-07-28T01:00:01.300Z", {
          skillId: "timed",
          invocationId: "long"
        }, { runId: "long" }),
        event("evt_5", "skill.failed", "2026-07-28T01:00:02.000Z", {
          skillId: "timed",
          invocationId: "terminal_only"
        }, { runId: "long" })
      ]]
    ]);

    const result = aggregateAnalytics(snapshot(runs, eventsByRun), EMPTY_FILTERS);

    expect(result.kpis.medianDurationMs).toBe(200);
    expect(result.skills[0]?.medianDurationMs).toBe(200);
  });

  it("excludes nonterminal runs with stale finishedAt values from median duration", () => {
    const result = aggregateAnalytics(snapshot([
      run({
        runId: "completed",
        status: "completed",
        startedAt: "2026-07-28T00:00:00.000Z",
        finishedAt: "2026-07-28T00:10:00.000Z"
      }),
      run({
        runId: "running",
        status: "running",
        startedAt: "2026-07-28T01:00:00.000Z",
        finishedAt: "2026-07-28T03:00:00.000Z"
      })
    ]), EMPTY_FILTERS);

    expect(result.kpis.medianDurationMs).toBe(600_000);
  });

  it("uses hourly UTC trend buckets for ranges of at most 48 hours", () => {
    const result = aggregateAnalytics(snapshot([
      run({ runId: "completed", startedAt: "2026-07-28T01:59:59.000Z" }),
      run({ runId: "failed", status: "failed", startedAt: "2026-07-28T01:30:00.000Z" })
    ]), {
      ...EMPTY_FILTERS,
      from: "2026-07-28T00:00:00.000Z",
      to: "2026-07-30T00:00:00.000Z"
    });

    expect(result.runTrend).toEqual([{
      bucket: "2026-07-28T01:00:00.000Z",
      completed: 1,
      failed: 1,
      rejected: 0,
      cancelled: 0
    }]);
  });

  it("returns complete zero-valued output when no runs match", () => {
    const result = aggregateAnalytics(primarySnapshot(), {
      ...EMPTY_FILTERS,
      skills: ["not-present"]
    });

    expect(result.kpis).toEqual({
      runs: 0,
      successRate: null,
      medianDurationMs: null,
      skillCalls: 0,
      artifacts: 0,
      approvalRate: null
    });
    expect(result.runTrend).toEqual([]);
    expect(result.harnessFunnel).toEqual([
      { phase: "plan", runs: 0 },
      { phase: "build", runs: 0 },
      { phase: "evaluate", runs: 0 },
      { phase: "artifact", runs: 0 }
    ]);
    expect(result.harnessPhases).toEqual([]);
    expect(result.skills).toEqual([]);
    expect(result.artifacts).toEqual([]);
    expect(result.approvals).toEqual({
      requested: 0,
      approved: 0,
      modified: 0,
      rejected: 0,
      decisionRate: null,
      medianDecisionMs: null
    });
    expect(result.quality).toEqual({
      unclassifiedEventCount: 0,
      unattributedArtifactCount: 0,
      warnings: []
    });
  });
});

describe("collectAnalyticsDimensions", () => {
  it("collects deduplicated sorted dimensions and run start range through canonical mappers", () => {
    const mapper: RuntimeAnalyticsMapper = (input) => input.type === "custom.skill"
      ? {
          kind: "skill",
          eventId: input.eventId,
          runId: input.runId,
          nodeId: input.nodeId,
          occurredAt: input.occurredAt,
          skillId: "adapter-skill",
          invocationId: "adapter-call",
          lifecycle: "started"
        }
      : undefined;
    const source = primarySnapshot();
    const eventsByRun = new Map(source.eventsByRun);
    eventsByRun.set("run_failed", [
      event("evt_20", "custom.skill", "2026-07-28T01:01:00.000Z", {}, {
        runId: "run_failed",
        source: "pi-harness"
      }),
      event("evt_21", "harness.plan.started", "2026-07-28T01:02:00.000Z", {}, {
        runId: "run_failed",
        source: "pi-harness"
      })
    ]);

    expect(collectAnalyticsDimensions({ ...source, eventsByRun }, [mapper])).toEqual({
      skills: ["adapter-skill", "design_pairwise_tests"],
      harnesses: ["pi-harness", "test-harness"],
      modes: ["pi-rpc", "test"],
      statuses: ["completed", "failed"],
      artifactKinds: ["log", "test-report"],
      range: {
        earliest: "2026-07-28T00:00:00.000Z",
        latest: "2026-07-28T01:00:00.000Z"
      }
    });
  });
});
