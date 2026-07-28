import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { AnalyticsService } from "../src/analytics/index.js";
import { buildApp } from "../src/api.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { JsonlEventStore } from "../src/event-store.js";
import { RuntimeManager } from "../src/runtime.js";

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
    const manager = new RuntimeManager({
      eventStore: new JsonlEventStore(join(root, "events")),
      artifactStore: new LocalArtifactStore(join(root, "artifacts")),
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

    await app.close();
    const piRun = await manager.createRun({ mode: "pi-rpc" });
    await expect.poll(async () => (await manager.getRun(piRun.runId))?.status)
      .toBe("completed");
    expect((await analytics.dimensions()).modes).toEqual(["test"]);
  });
});
