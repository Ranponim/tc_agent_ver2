import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlEventStore } from "../src/event-store.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { RuntimeManager } from "../src/runtime.js";
import { OmpRpcAdapter, normalizeOmpEvent } from "../src/upstream/omp.js";
import { InMemoryTransport } from "../src/upstream/transport.js";
import type { EventInput, RuntimeContext, RuntimeEvent } from "../src/contracts.js";

async function setupManager() {
  const dir = await mkdtemp(join(tmpdir(), "omp-test-"));
  const eventStore = new JsonlEventStore(join(dir, "events"));
  const artifactStore = new LocalArtifactStore(join(dir, "artifacts"));
  const manager = new RuntimeManager({ eventStore, artifactStore, inputRoot: dir });
  await manager.initialize();
  return { dir, manager };
}

async function waitUntil(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition");
}

describe("OmpRpcAdapter", () => {
  it("normalizes OMP event types into the generic event envelope", () => {
    const normalized = normalizeOmpEvent({ type: "extension_ui_request", method: "confirm", title: "Confirm?" }, "node_x");
    expect(normalized).toEqual({
      nodeId: "node_x",
      type: "omp.extension_ui.requested",
      payload: { method: "confirm", title: "Confirm?" }
    });
    expect(normalizeOmpEvent({ type: "response", ok: true }, "node_x")).toBeUndefined();
    expect(normalizeOmpEvent({ type: "unknown" }, "node_x")).toBeUndefined();
  });

  it("classifies non-dialog OMP UI updates as notices", () => {
    expect(normalizeOmpEvent({
      type: "extension_ui_request",
      id: "widget-1",
      method: "setWidget",
      widgetKey: "autoresearch"
    }, "node_x")?.type).toBe("omp.extension_ui.notice");
  });

  it("emits normalized events through context.emit and resolves on agent_end", async () => {
    const transport = new InMemoryTransport();
    const adapter = new OmpRpcAdapter({
      command: "noop",
      args: [],
      transport,
      nodeIdPrefix: "run_xyz_omp"
    });
    const emitted: EventInput[] = [];
    const ctx: RuntimeContext = {
      runId: "run_xyz",
      inputPath: "/tmp/sample.md",
      signal: new AbortController().signal,
      emit: async input => {
        emitted.push(input);
        return {
          schemaVersion: 1,
          eventId: `e_${emitted.length}`,
          runId: ctx.runId,
          sequence: emitted.length,
          occurredAt: new Date().toISOString(),
          ...input
        } as RuntimeEvent;
      },
      requestApproval: async () => ({ kind: "approved" })
    };
    const execution = adapter.execute(ctx);
    await new Promise(resolve => setImmediate(resolve));
    transport.emit({ type: "agent_start" });
    transport.emit({ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } });
    transport.emit({ type: "message_update", delta: "Hello" });
    transport.emit({ type: "agent_end" });
    await execution;
    const types = emitted.map(event => event.type);
    expect(types).toContain("omp.agent.started");
    expect(types).toContain("omp.tool.started");
    expect(types).toContain("omp.message.updated");
    expect(types).toContain("omp.agent.finished");
  });

  it("integrates with RuntimeManager.createRun and survives a fake transcript", async () => {
    const { dir, manager } = await setupManager();
    try {
      const transport = new InMemoryTransport();
      const adapter = new OmpRpcAdapter({
        command: "noop",
        args: [],
        transport,
        nodeIdPrefix: "run_xxx_omp"
      });
      const override = new RuntimeManager({
        eventStore: new JsonlEventStore(join(dir, "events-override")),
        artifactStore: new LocalArtifactStore(join(dir, "artifacts-override")),
        inputRoot: dir,
        executors: { test: adapter, "omp-rpc": adapter }
      });
      await override.initialize();
      const run = await override.createRun({ mode: "omp-rpc" });
      await new Promise(resolve => setImmediate(resolve));
      transport.emit({ type: "agent_start" });
      transport.emit({ type: "agent_end" });
      await new Promise(resolve => setTimeout(resolve, 50));
      const events = await override.listEvents(run.runId);
      const types = events.map(event => event.type);
      expect(types).toContain("run.started");
      expect(types).toContain("omp.agent.started");
      expect(types).toContain("omp.agent.finished");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("turns an OMP extension dialog into an approval and sends rejection upstream", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omp-dialog-"));
    try {
      const transport = new InMemoryTransport();
      const adapter = new OmpRpcAdapter({ command: "noop", args: [], transport });
      const eventStore = new JsonlEventStore(join(dir, "events"));
      const artifactStore = new LocalArtifactStore(join(dir, "artifacts"));
      const manager = new RuntimeManager({
        eventStore,
        artifactStore,
        inputRoot: dir,
        executors: { "omp-rpc": adapter }
      });
      await manager.initialize();
      const run = await manager.createRun({ mode: "omp-rpc" });
      transport.emit({
        type: "extension_ui_request",
        id: "omp-dialog",
        method: "confirm",
        title: "Continue?",
        message: "Approve tool execution"
      });
      await waitUntil(async () => (await manager.getRun(run.runId))?.status === "waiting_approval");

      await manager.command({
        commandId: "reject-omp",
        runId: run.runId,
        type: "approval.reject",
        actor: { id: "operator", role: "reviewer" },
        expectedSequence: await eventStore.latestSequence(run.runId),
        payload: { reason: "not allowed" }
      });
      await waitUntil(async () => transport.sends.some(command =>
        command.type === "extension_ui_response" && command.id === "omp-dialog"
      ));
      expect(transport.sends).toContainEqual({
        id: "omp-dialog",
        type: "extension_ui_response",
        cancelled: true
      });
      await waitUntil(async () => (await manager.getRun(run.runId))?.status === "rejected");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
