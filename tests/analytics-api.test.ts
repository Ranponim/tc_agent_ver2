import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AnalyticsService,
  type AnalyticsSnapshot
} from "../src/analytics/index.js";
import { buildApp } from "../src/api.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import type {
  PipelineRuntime,
  RuntimeContext,
  RuntimeEvent
} from "../src/contracts.js";
import { JsonlEventStore } from "../src/event-store.js";
import { RuntimeManager } from "../src/runtime.js";
import {
  OmpRpcAdapter,
  PiRpcAdapter,
  UPSTREAM_ANALYTICS_MAPPERS
} from "../src/upstream/index.js";
import {
  InMemoryTransport,
  type UpstreamEvent
} from "../src/upstream/transport.js";

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function createAnalyticsApp(options: { seeded?: boolean } = {}): Promise<FastifyInstance> {
  const root = await mkdtemp(join(tmpdir(), "tc-analytics-api-"));
  const eventStore = new JsonlEventStore(join(root, "events"));
  const artifactStore = new LocalArtifactStore(join(root, "artifacts"));
  await eventStore.initialize();
  await artifactStore.initialize();

  if (options.seeded) {
    await eventStore.append("run_sensitive", {
      nodeId: "run_sensitive",
      type: "run.started",
      source: "runtime-manager",
      visibility: "summary",
      payload: {
        mode: "test",
        inputPath: "private/input.md",
        prompt: "TOP_SECRET_PROMPT",
        env: "TOP_SECRET_ENV"
      }
    });
    await eventStore.append("run_sensitive", {
      nodeId: "run_sensitive",
      type: "run.finished",
      source: "runtime-manager",
      visibility: "summary",
      payload: { status: "completed", raw: "TOP_SECRET_PAYLOAD" }
    });
    await artifactStore.put(
      "run_sensitive",
      "private.txt",
      "TOP_SECRET_ARTIFACT_CONTENT",
      "text/plain",
      "private-result"
    );
  }

  const manager = new RuntimeManager({
    eventStore,
    artifactStore,
    inputRoot: root
  });
  await manager.initialize();
  const analytics = new AnalyticsService({
    load: () => manager.analyticsSnapshot()
  });
  const app = await buildApp(manager, { analytics });
  apps.push(app);
  return app;
}

async function executeAdapterEvents(
  runId: string,
  adapter: PipelineRuntime,
  transport: InMemoryTransport,
  upstreamEvents: UpstreamEvent[]
): Promise<RuntimeEvent[]> {
  const emitted: RuntimeEvent[] = [];
  const context: RuntimeContext = {
    runId,
    inputPath: "fixture.md",
    signal: new AbortController().signal,
    emit: async input => {
      const runtimeEvent: RuntimeEvent = {
        schemaVersion: 1,
        eventId: `${runId}_event_${emitted.length + 1}`,
        runId,
        sequence: emitted.length + 1,
        occurredAt: new Date(
          Date.parse("2026-07-28T00:00:00.000Z") + emitted.length * 1_000
        ).toISOString(),
        ...input
      };
      emitted.push(runtimeEvent);
      return runtimeEvent;
    },
    requestApproval: async () => ({ kind: "approved" })
  };
  const execution = adapter.execute(context);
  await new Promise(resolve => setImmediate(resolve));
  for (const event of upstreamEvents) transport.emit(event);
  await execution;
  return emitted;
}

describe("analytics API", () => {
  it("returns available dimensions", async () => {
    const app = await createAnalyticsApp();

    const response = await app.inject({
      method: "GET",
      url: "/analytics/dimensions"
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      skills: [],
      harnesses: [],
      modes: [],
      statuses: [],
      artifactKinds: [],
      range: {}
    });
  });

  it("preserves repeated query filters and returns only aggregate data", async () => {
    const app = await createAnalyticsApp({ seeded: true });

    const response = await app.inject({
      method: "GET",
      url: "/analytics/overview?from=2026-07-01T00%3A00%3A00Z&to=2030-08-01T00%3A00%3A00Z&mode=test&mode=pi-rpc"
    });
    const body = response.json<{
      filters: { modes: string[] };
      kpis: { runs: number };
    }>();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body.filters.modes).toEqual(["pi-rpc", "test"]);
    expect(body.kpis.runs).toBe(1);
    for (const forbidden of [
      "inputPath",
      "payload",
      "prompt",
      "storagePath",
      "TOP_SECRET_PROMPT",
      "TOP_SECRET_ENV",
      "TOP_SECRET_PAYLOAD",
      "TOP_SECRET_ARTIFACT_CONTENT"
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it.each([
    "/analytics/overview?from=not-a-date",
    "/analytics/overview?from=2026-02-30T00%3A00%3A00Z",
    "/analytics/overview?from=2026-08-01T00%3A00%3A00Z&to=2026-07-01T00%3A00%3A00Z"
  ])("returns a structured validation error for %s", async (url) => {
    const app = await createAnalyticsApp();

    const response = await app.inject({ method: "GET", url });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        code: "validation_error"
      }
    });
  });

  it("returns a complete zero-valued overview for a valid filter with no matches", async () => {
    const app = await createAnalyticsApp({ seeded: true });

    const response = await app.inject({
      method: "GET",
      url: "/analytics/overview?from=2020-01-01T00%3A00%3A00Z&to=2030-01-01T00%3A00%3A00Z&mode=omp-rpc"
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      filters: {
        from: "2020-01-01T00:00:00.000Z",
        to: "2030-01-01T00:00:00.000Z",
        skills: [],
        harnesses: [],
        modes: ["omp-rpc"],
        statuses: [],
        artifactKinds: []
      },
      range: {
        from: "2020-01-01T00:00:00.000Z",
        to: "2030-01-01T00:00:00.000Z"
      },
      kpis: {
        runs: 0,
        successRate: null,
        medianDurationMs: null,
        skillCalls: 0,
        artifacts: 0,
        approvalRate: null
      },
      runTrend: [],
      harnessFunnel: [
        { phase: "plan", runs: 0 },
        { phase: "build", runs: 0 },
        { phase: "evaluate", runs: 0 },
        { phase: "artifact", runs: 0 }
      ],
      harnessPhases: [],
      skills: [],
      artifacts: [],
      approvals: {
        requested: 0,
        approved: 0,
        modified: 0,
        rejected: 0,
        decisionRate: null,
        medianDecisionMs: null
      },
      quality: {
        unclassifiedEventCount: 0,
        unattributedArtifactCount: 0,
        warnings: []
      }
    });
  });

  it("returns internal_error for a rejected snapshot load and succeeds on retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "tc-analytics-retry-"));
    const manager = new RuntimeManager({
      eventStore: new JsonlEventStore(join(root, "events")),
      artifactStore: new LocalArtifactStore(join(root, "artifacts")),
      inputRoot: root
    });
    await manager.initialize();
    const emptySnapshot: AnalyticsSnapshot = {
      runs: [],
      eventsByRun: new Map(),
      artifactsByRun: new Map()
    };
    const load = vi.fn()
      .mockRejectedValueOnce(new Error("snapshot unavailable"))
      .mockResolvedValueOnce(emptySnapshot);
    const app = await buildApp(manager, {
      analytics: new AnalyticsService({ load })
    });
    apps.push(app);
    const url = "/analytics/overview?from=2026-07-01T00%3A00%3A00Z&to=2026-08-01T00%3A00%3A00Z";

    const failed = await app.inject({ method: "GET", url });
    const retried = await app.inject({ method: "GET", url });

    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({
      error: {
        code: "internal_error",
        message: "Internal server error"
      }
    });
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toMatchObject({
      kpis: { runs: 0 }
    });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("maps explicit OMP and Pi lifecycle identities from actual adapter events", async () => {
    const ompTransport = new InMemoryTransport();
    const piTransport = new InMemoryTransport();
    const ompEvents = await executeAdapterEvents(
      "run_omp",
      new OmpRpcAdapter({ transport: ompTransport, nodeIdPrefix: "omp-node" }),
      ompTransport,
      [
        {
          type: "agent_start",
          harness: "omp-harness",
          phase: "plan",
          phaseInvocationId: "omp-plan-1"
        },
        {
          type: "tool_execution_start",
          skillId: "omp-explicit-skill",
          invocationId: "omp-call-1",
          toolCall: { id: "generic-call-1", name: "bash", args: { command: "pwd" } }
        },
        {
          type: "tool_execution_end",
          skillId: "omp-explicit-skill",
          invocationId: "omp-call-1",
          toolName: "bash",
          toolCallId: "generic-call-1",
          isError: false
        },
        {
          type: "tool_execution_start",
          toolCall: { id: "generic-call-2", name: "bash", args: { command: "ls" } }
        },
        {
          type: "tool_execution_end",
          toolName: "bash",
          toolCallId: "generic-call-2",
          isError: false
        },
        {
          type: "agent_end",
          harness: "omp-harness",
          phase: "plan",
          phaseInvocationId: "omp-plan-1",
          assistantMessageEvent: {
            type: "thinking_delta",
            delta: "private OMP reasoning"
          }
        }
      ]
    );
    const piEvents = await executeAdapterEvents(
      "run_pi",
      new PiRpcAdapter({ transport: piTransport, nodeIdPrefix: "pi-node" }),
      piTransport,
      [
        {
          type: "agent_start",
          harness: "pi-harness",
          phase: "build",
          phaseInvocationId: "pi-build-1"
        },
        {
          type: "tool_execution_start",
          skillId: "pi-explicit-skill",
          invocationId: "pi-call-1",
          toolCall: { id: "pi-tool-1", name: "bash", args: { command: "false" } }
        },
        {
          type: "tool_execution_end",
          skillId: "pi-explicit-skill",
          invocationId: "pi-call-1",
          toolName: "bash",
          toolCallId: "pi-tool-1",
          toolResult: {
            isError: true,
            content: [{
              type: "reasoning_delta",
              delta: "private Pi reasoning"
            }]
          }
        },
        {
          type: "agent_end",
          harness: "pi-harness",
          phase: "build",
          phaseInvocationId: "pi-build-1"
        },
        {
          type: "agent_settled",
          harness: "pi-harness",
          phase: "build",
          phaseInvocationId: "pi-build-1"
        }
      ]
    );
    const snapshot: AnalyticsSnapshot = {
      runs: [
        {
          runId: "run_omp",
          mode: "omp-rpc",
          status: "completed",
          inputPath: "fixture.md",
          startedAt: "2026-07-28T00:00:00.000Z",
          finishedAt: "2026-07-28T00:10:00.000Z"
        },
        {
          runId: "run_pi",
          mode: "pi-rpc",
          status: "failed",
          inputPath: "fixture.md",
          startedAt: "2026-07-28T01:00:00.000Z",
          finishedAt: "2026-07-28T01:10:00.000Z"
        }
      ],
      eventsByRun: new Map([
        ["run_omp", ompEvents],
        ["run_pi", piEvents]
      ]),
      artifactsByRun: new Map([
        ["run_omp", []],
        ["run_pi", []]
      ])
    };
    const root = await mkdtemp(join(tmpdir(), "tc-analytics-upstream-"));
    const manager = new RuntimeManager({
      eventStore: new JsonlEventStore(join(root, "events")),
      artifactStore: new LocalArtifactStore(join(root, "artifacts")),
      inputRoot: root
    });
    await manager.initialize();
    const app = await buildApp(manager, {
      analytics: new AnalyticsService({
        load: async () => snapshot,
        mappers: UPSTREAM_ANALYTICS_MAPPERS
      })
    });
    apps.push(app);

    const dimensions = await app.inject({
      method: "GET",
      url: "/analytics/dimensions"
    });
    const overview = await app.inject({
      method: "GET",
      url: "/analytics/overview?from=2026-07-01T00%3A00%3A00Z&to=2026-08-01T00%3A00%3A00Z"
    });
    const body = overview.json<{
      kpis: { skillCalls: number };
      skills: Array<{
        skillId: string;
        completed: number;
        failed: number;
      }>;
      harnessPhases: Array<{
        harness: string;
        phase: string;
        completed: number;
      }>;
    }>();

    expect(dimensions.json()).toMatchObject({
      skills: ["omp-explicit-skill", "pi-explicit-skill"],
      harnesses: ["omp-harness", "pi-harness"]
    });
    expect(overview.statusCode).toBe(200);
    expect(body.kpis.skillCalls).toBe(2);
    expect(body.skills).toEqual([
      expect.objectContaining({
        skillId: "omp-explicit-skill",
        completed: 1,
        failed: 0
      }),
      expect.objectContaining({
        skillId: "pi-explicit-skill",
        completed: 0,
        failed: 1
      })
    ]);
    expect(body.skills.map(({ skillId }) => skillId)).not.toContain("bash");
    expect(body.harnessPhases).toEqual([
      expect.objectContaining({
        harness: "omp-harness",
        phase: "plan",
        completed: 1
      }),
      expect.objectContaining({
        harness: "pi-harness",
        phase: "build",
        completed: 1
      })
    ]);
  });

  it.each(["/analytics/dimensions", "/analytics/overview"])(
    "returns 503 from %s when analytics is not configured",
    async (url) => {
      const root = await mkdtemp(join(tmpdir(), "tc-analytics-unavailable-"));
      const manager = new RuntimeManager({
        eventStore: new JsonlEventStore(join(root, "events")),
        artifactStore: new LocalArtifactStore(join(root, "artifacts")),
        inputRoot: root
      });
      await manager.initialize();
      const app = await buildApp(manager);
      apps.push(app);

      const response = await app.inject({ method: "GET", url });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        error: {
          code: "analytics_unavailable",
          message: "Analytics is not configured on this server"
        }
      });
    }
  );

  it("invalidates analytics on runtime changes and unsubscribes when the app closes", async () => {
    const root = await mkdtemp(join(tmpdir(), "tc-analytics-lifecycle-"));
    const artifactStore = new LocalArtifactStore(join(root, "artifacts"));
    const manager = new RuntimeManager({
      eventStore: new JsonlEventStore(join(root, "events")),
      artifactStore,
      inputRoot: root,
      executors: {
        test: {
          execute: async () => undefined
        },
        "pi-rpc": {
          execute: async () => undefined
        }
      }
    });
    await manager.initialize();
    const analytics = new AnalyticsService({
      load: () => manager.analyticsSnapshot(),
      now: () => 0
    });
    const app = await buildApp(manager, { analytics });
    apps.push(app);

    const empty = await app.inject({
      method: "GET",
      url: "/analytics/dimensions"
    });
    expect(empty.json<{ modes: string[] }>().modes).toEqual([]);

    const testRun = await manager.createRun({ mode: "test" });
    await expect.poll(async () => (await manager.getRun(testRun.runId))?.status)
      .toBe("completed");
    const afterTestRun = await app.inject({
      method: "GET",
      url: "/analytics/dimensions"
    });
    expect(afterTestRun.json<{ modes: string[] }>().modes).toEqual(["test"]);

    await artifactStore.put(
      testRun.runId,
      "direct.md",
      "# direct",
      "text/markdown",
      "direct-report",
      { producer: { skillId: "direct-skill" } }
    );
    const afterArtifact = await app.inject({
      method: "GET",
      url: "/analytics/dimensions"
    });
    expect(afterArtifact.json<{
      skills: string[];
      artifactKinds: string[];
    }>()).toMatchObject({
      skills: ["direct-skill"],
      artifactKinds: ["direct-report"]
    });

    await app.close();
    await artifactStore.put(
      testRun.runId,
      "after-close.md",
      "# after close",
      "text/markdown",
      "after-close-report",
      { producer: { skillId: "after-close-skill" } }
    );
    const piRun = await manager.createRun({ mode: "pi-rpc" });
    await expect.poll(async () => (await manager.getRun(piRun.runId))?.status)
      .toBe("completed");
    expect(await analytics.dimensions()).toMatchObject({
      modes: ["test"],
      skills: ["direct-skill"],
      artifactKinds: ["direct-report"]
    });
  });
});
