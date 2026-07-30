import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, subscribeToReplaySafeStream } from "../src/api.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { JsonlEventStore } from "../src/event-store.js";
import { RuntimeManager } from "../src/runtime.js";
import { ClineCliAdapter } from "../src/upstream/cline.js";
import { OmpRpcAdapter } from "../src/upstream/omp.js";
import { InMemoryTransport } from "../src/upstream/transport.js";
import type { RuntimeEvent } from "../src/contracts.js";

function runtimeEvent(sequence: number): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `event_${sequence}`,
    runId: "run_overlap",
    sequence,
    nodeId: "node_overlap",
    type: "runtime.test",
    source: "test",
    payload: { sequence },
    visibility: "summary",
    occurredAt: "2026-07-31T00:00:00.000Z"
  };
}

async function waitUntil(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition");
}

describe("dashboard API", () => {
  it.each([
    {
      command: "approve",
      payload: undefined,
      expectedMessage: "Approved"
    },
    {
      command: "modify",
      payload: { patch: { response: "Use the reviewed query" } },
      expectedMessage: "Use the reviewed query"
    },
    {
      command: "reject",
      payload: { reason: "unsafe" },
      expectedMessage: "REJECTED: unsafe"
    },
    {
      command: "cancel",
      payload: undefined,
      expectedMessage: "REJECTED: cancelled by operator"
    }
  ])("routes hub $command decisions through the API as OMP steering", async ({
    command,
    payload,
    expectedMessage
  }) => {
    const root = await mkdtemp(join(tmpdir(), `tc-api-hub-${command}-`));
    const events = new JsonlEventStore(join(root, "events"));
    const artifacts = new LocalArtifactStore(join(root, "artifacts"));
    const transport = new InMemoryTransport();
    const manager = new RuntimeManager({
      eventStore: events,
      artifactStore: artifacts,
      inputRoot: root,
      executors: { "omp-rpc": new OmpRpcAdapter({ transport }) }
    });
    await manager.initialize();
    const app = await buildApp(manager);
    const created = await app.inject({
      method: "POST",
      url: "/runs",
      payload: { mode: "omp-rpc" }
    });
    const runId = created.json<{ runId: string }>().runId;
    transport.emit({
      type: "tool_execution_start",
      toolName: "hub",
      op: "wait",
      toolCallId: `hub-${command}`
    });
    await waitUntil(async () => {
      const [run, persistedEvents] = await Promise.all([
        manager.getRun(runId),
        events.list(runId)
      ]);
      return run?.status === "waiting_approval"
        && persistedEvents.some(event => event.type === "approval.requested");
    });

    const response = await app.inject({
      method: "POST",
      url: `/runs/${runId}/commands/${command}`,
      payload: {
        expectedSequence: await events.latestSequence(runId),
        ...(payload ? { payload } : {})
      }
    });

    expect(response.statusCode).toBe(200);
    await waitUntil(async () => transport.sends.some(sent =>
      sent.type === "steer" && sent.message === expectedMessage
    ));
    if (command === "cancel") {
      const steerIndex = transport.sends.findIndex(sent => sent.type === "steer");
      const abortIndex = transport.sends.findIndex(sent => sent.type === "abort");
      expect(steerIndex).toBeGreaterThanOrEqual(0);
      expect(abortIndex).toBeGreaterThan(steerIndex);
    } else if (command === "approve" || command === "modify") {
      transport.emit({ type: "agent_end" });
    }
    await app.close();
  });

  it("buffers overlapping live events until replay is sent in sequence order", async () => {
    let liveListener: ((event: RuntimeEvent) => void) | undefined;
    let resolveReplay: ((events: RuntimeEvent[]) => void) | undefined;
    const replay = new Promise<RuntimeEvent[]>(resolve => {
      resolveReplay = resolve;
    });
    const sent: number[] = [];
    let unsubscribed = false;

    const subscription = subscribeToReplaySafeStream({
      after: 0,
      list: () => replay,
      subscribe: listener => {
        liveListener = listener;
        return () => {
          unsubscribed = true;
        };
      },
      send: event => {
        sent.push(event.sequence);
      }
    });

    liveListener?.(runtimeEvent(3));
    liveListener?.(runtimeEvent(2));
    resolveReplay?.([runtimeEvent(1), runtimeEvent(2), runtimeEvent(3)]);
    const unsubscribe = await subscription;
    liveListener?.(runtimeEvent(4));

    expect(sent).toEqual([1, 2, 3, 4]);
    unsubscribe();
    expect(unsubscribed).toBe(true);
  });

  it("creates a test run and exposes its event log", async () => {
    const root = await mkdtemp(join(tmpdir(), "tc-api-"));
    const events = new JsonlEventStore(join(root, "events"));
    const artifacts = new LocalArtifactStore(join(root, "artifacts"));
    await events.initialize();
    await artifacts.initialize();
    const app = await buildApp(new RuntimeManager({ eventStore: events, artifactStore: artifacts, inputRoot: join(process.cwd(), "fixtures") }));

    const created = await app.inject({ method: "POST", url: "/runs", payload: { mode: "test" } });
    expect(created.statusCode).toBe(201);
    const body = created.json<{ runId: string }>();
    expect(body.runId).toMatch(/^run_/);

    const list = await app.inject({ method: "GET", url: "/runs" });
    expect(list.statusCode).toBe(200);
    expect(list.json<Array<{ runId: string }>>().some(run => run.runId === body.runId)).toBe(true);
  });

  it("downloads artifact bytes without UTF-8 conversion", async () => {
    const root = await mkdtemp(join(tmpdir(), "tc-api-binary-"));
    const events = new JsonlEventStore(join(root, "events"));
    const artifacts = new LocalArtifactStore(join(root, "artifacts"));
    const manager = new RuntimeManager({ eventStore: events, artifactStore: artifacts, inputRoot: join(process.cwd(), "fixtures") });
    await manager.initialize();
    const artifact = await artifacts.put(
      "run_binary",
      "result.bin",
      Uint8Array.from([0, 255, 1, 254]),
      "application/octet-stream",
      "binary-result"
    );
    const app = await buildApp(manager);

    const response = await app.inject({ method: "GET", url: `/artifacts/${artifact.artifactId}` });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/octet-stream");
    expect(response.rawPayload).toEqual(Buffer.from([0, 255, 1, 254]));
    expect(response.headers["content-disposition"]).toContain("result.bin");
  });

  it("advertises cline-cli in runtime metadata when its executor is supplied", async () => {
    const root = await mkdtemp(join(tmpdir(), "tc-api-cline-"));
    const events = new JsonlEventStore(join(root, "events"));
    const artifacts = new LocalArtifactStore(join(root, "artifacts"));
    await events.initialize();
    await artifacts.initialize();
    const app = await buildApp(new RuntimeManager({
      eventStore: events,
      artifactStore: artifacts,
      inputRoot: join(process.cwd(), "fixtures"),
      executors: { "cline-cli": new ClineCliAdapter() }
    }), {
      availableModes: [{ mode: "cline-cli", source: "configured", enabled: true }]
    });

    const response = await app.inject({ method: "GET", url: "/runtime/info" });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ modes: Array<{ mode: string }> }>().modes).toContainEqual(
      expect.objectContaining({ mode: "cline-cli" })
    );
  });
});
