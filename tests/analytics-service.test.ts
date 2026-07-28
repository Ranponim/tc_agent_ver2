import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AnalyticsService,
  type AnalyticsFilters,
  type AnalyticsSnapshot
} from "../src/analytics/index.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import type {
  EventStore,
  PipelineRuntime,
  RuntimeContext
} from "../src/contracts.js";
import { JsonlEventStore } from "../src/event-store.js";
import { RuntimeManager } from "../src/runtime.js";

const filters: AnalyticsFilters = {
  from: "2026-07-21T00:00:00.000Z",
  to: "2026-07-28T00:00:00.000Z",
  skills: ["design_pairwise_tests"],
  harnesses: ["test-harness"],
  modes: ["test"],
  statuses: ["completed"],
  artifactKinds: ["test-report"]
};

const snapshot: AnalyticsSnapshot = {
  runs: [],
  eventsByRun: new Map(),
  artifactsByRun: new Map()
};

describe("AnalyticsService", () => {
  it("caches equivalent normalized overview queries for the default 30 seconds", async () => {
    const load = vi.fn().mockResolvedValue(snapshot);
    let now = 1_000;
    const service = new AnalyticsService({
      load,
      now: () => now
    });

    await service.overview(filters);
    now += 29_999;
    await service.overview({
      ...filters,
      skills: [...filters.skills]
    });
    expect(load).toHaveBeenCalledTimes(1);

    now += 1;
    await service.overview(filters);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("bounds distinct overview entries with least-recently-used eviction", async () => {
    const load = vi.fn().mockResolvedValue(snapshot);
    const service = new AnalyticsService({
      load,
      maxEntries: 2
    });
    const alpha = { ...filters, skills: ["alpha"] };
    const beta = { ...filters, skills: ["beta"] };
    const gamma = { ...filters, skills: ["gamma"] };

    await service.overview(alpha);
    await service.overview(beta);
    await service.overview(alpha);
    await service.overview(gamma);
    await service.overview(beta);

    expect(load).toHaveBeenCalledTimes(4);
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

  it("retries an overview load after a rejection", async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error("snapshot unavailable"))
      .mockResolvedValueOnce(snapshot);
    const service = new AnalyticsService({ load });

    await expect(service.overview(filters)).rejects.toThrow("snapshot unavailable");
    await expect(service.overview(filters)).resolves.toMatchObject({
      filters,
      kpis: { runs: 0 }
    });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("does not repopulate the cache from a load invalidated while in flight", async () => {
    let resolveFirstLoad: (value: AnalyticsSnapshot) => void = () => undefined;
    const firstLoad = new Promise<AnalyticsSnapshot>(resolve => {
      resolveFirstLoad = resolve;
    });
    const load = vi.fn()
      .mockImplementationOnce(() => firstLoad)
      .mockResolvedValueOnce(snapshot);
    const service = new AnalyticsService({ load });

    const pendingOverview = service.overview(filters);
    service.invalidate();
    resolveFirstLoad(snapshot);
    await pendingOverview;
    await service.overview(filters);

    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("RuntimeManager analytics integration", () => {
  it("returns a read-only snapshot of runs, events, and artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "analytics-snapshot-"));
    const eventStore = new JsonlEventStore(join(root, "events"));
    const artifactStore = new LocalArtifactStore(join(root, "artifacts"));
    await eventStore.initialize();
    await artifactStore.initialize();
    await eventStore.append("run_saved", {
      nodeId: "run_saved",
      type: "run.started",
      source: "runtime-manager",
      visibility: "summary",
      payload: { mode: "test", inputPath: "design.md" }
    });
    await eventStore.append("run_saved", {
      nodeId: "run_saved",
      type: "run.finished",
      source: "runtime-manager",
      visibility: "summary",
      payload: { status: "completed" }
    });
    const artifact = await artifactStore.put(
      "run_saved",
      "report.md",
      "# report",
      "text/markdown",
      "test-report"
    );
    const manager = new RuntimeManager({
      eventStore,
      artifactStore,
      inputRoot: root
    });
    await manager.initialize();

    const result = await manager.analyticsSnapshot();

    expect(result.runs).toEqual([
      expect.objectContaining({ runId: "run_saved", status: "completed" })
    ]);
    expect(result.eventsByRun.get("run_saved")?.map(event => event.type)).toEqual([
      "run.started",
      "run.finished"
    ]);
    expect(result.artifactsByRun.get("run_saved")).toEqual([artifact]);
  });

  it("persists normalized producer attribution through the public put options", async () => {
    const root = await mkdtemp(join(tmpdir(), "analytics-producer-"));
    const store = new LocalArtifactStore(join(root, "artifacts"));
    await store.initialize();

    const written = await store.put(
      "run_producer",
      "report.md",
      "# report",
      "text/markdown",
      "  test-report  ",
      {
        producer: {
          agentId: "  agent-1  ",
          skillId: "  design_pairwise_tests  ",
          harness: "  omp-harness  ",
          phase: "evaluate",
          nodeId: "  node-1  "
        }
      }
    );
    const reopened = new LocalArtifactStore(join(root, "artifacts"));
    await reopened.initialize();

    expect(written).toMatchObject({
      kind: "test-report",
      producer: {
        agentId: "agent-1",
        skillId: "design_pairwise_tests",
        harness: "omp-harness",
        phase: "evaluate",
        nodeId: "node-1"
      }
    });
    expect(await reopened.get(written.artifactId)).toEqual(written);
  });

  it("notifies after successful lifecycle and runtime event appends until unsubscribed", async () => {
    const root = await mkdtemp(join(tmpdir(), "analytics-listener-"));
    let emitEvent: RuntimeContext["emit"] | undefined;
    let finish: () => void = () => undefined;
    const blocked = new Promise<void>(resolve => {
      finish = resolve;
    });
    const runtime: PipelineRuntime = {
      execute: async context => {
        emitEvent = context.emit;
        await blocked;
      }
    };
    const manager = new RuntimeManager({
      eventStore: new JsonlEventStore(join(root, "events")),
      artifactStore: new LocalArtifactStore(join(root, "artifacts")),
      inputRoot: root,
      executors: { test: runtime }
    });
    await manager.initialize();
    let changes = 0;
    const unsubscribe = manager.onAnalyticsChanged(() => {
      changes += 1;
    });

    const run = await manager.createRun({ mode: "test" });
    expect(changes).toBe(1);

    await emitEvent?.({
      nodeId: "worker",
      type: "runtime.progress",
      source: "test-runtime",
      visibility: "summary",
      payload: { percent: 50 }
    });
    expect(changes).toBe(2);

    unsubscribe();
    finish();
    await vi.waitFor(async () => {
      expect((await manager.getRun(run.runId))?.status).toBe("completed");
    });
    expect(changes).toBe(2);
  });

  it("isolates a throwing analytics listener and still notifies later listeners", async () => {
    const root = await mkdtemp(join(tmpdir(), "analytics-listener-throws-"));
    let executions = 0;
    let finish: () => void = () => undefined;
    const blocked = new Promise<void>(resolve => {
      finish = resolve;
    });
    const manager = new RuntimeManager({
      eventStore: new JsonlEventStore(join(root, "events")),
      artifactStore: new LocalArtifactStore(join(root, "artifacts")),
      inputRoot: root,
      executors: {
        test: {
          execute: async () => {
            executions += 1;
            await blocked;
          }
        }
      }
    });
    await manager.initialize();
    manager.onAnalyticsChanged(() => {
      throw new Error("observer failed");
    });
    let healthyChanges = 0;
    manager.onAnalyticsChanged(() => {
      healthyChanges += 1;
    });

    const run = await manager.createRun({ mode: "test" });
    expect(executions).toBe(1);
    expect(healthyChanges).toBe(1);
    expect((await manager.listEvents(run.runId)).map(event => event.type)).toEqual([
      "run.started"
    ]);

    finish();
    await vi.waitFor(async () => {
      expect((await manager.getRun(run.runId))?.status).toBe("completed");
    });
    expect(healthyChanges).toBe(2);
  });

  it("does not notify analytics listeners when an append fails", async () => {
    const appendError = new Error("append failed");
    const eventStore: EventStore = {
      initialize: async () => undefined,
      listRunIds: async () => [],
      append: async () => {
        throw appendError;
      },
      list: async () => [],
      latestSequence: async () => 0,
      subscribe: () => () => undefined
    };
    const root = await mkdtemp(join(tmpdir(), "analytics-listener-failure-"));
    const manager = new RuntimeManager({
      eventStore,
      artifactStore: new LocalArtifactStore(join(root, "artifacts")),
      inputRoot: root
    });
    await manager.initialize();
    let changes = 0;
    manager.onAnalyticsChanged(() => {
      changes += 1;
    });

    await expect(manager.createRun({ mode: "test" })).rejects.toBe(appendError);
    expect(changes).toBe(0);
  });
});
