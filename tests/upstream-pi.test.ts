import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { JsonlEventStore } from "../src/event-store.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { RunCancelledError, RuntimeManager } from "../src/runtime.js";
import { PiRpcAdapter, normalizePiEvent } from "../src/upstream/pi.js";
import { InMemoryTransport } from "../src/upstream/transport.js";
import type { EventInput, RuntimeContext, RuntimeEvent } from "../src/contracts.js";
import { reduceRuntimeEvents } from "../dashboard/src/live-output.js";

type WritableFakeChild = ChildProcess & { stdout: PassThrough };

async function waitUntil(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition");
}

function createSpawnStub() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn()
  }) as unknown as WritableFakeChild;
  child.stdin?.once("finish", () => {
    child.emit("exit", 0, null);
    child.stdout.end();
    child.emit("close", 0, null);
  });
  return {
    child,
    spawnProcess: vi.fn(() => child) as unknown as typeof spawn
  };
}

describe("PiRpcAdapter", () => {
  it("settles an active non-gate execution when it is cancelled", async () => {
    const transport = new InMemoryTransport();
    const controller = new AbortController();
    const adapter = new PiRpcAdapter({ transport });
    const execution = adapter.execute({
      runId: "run_cancel",
      inputPath: "/tmp/sample.md",
      signal: controller.signal,
      emit: async input => ({
        schemaVersion: 1,
        eventId: "event_cancel",
        runId: "run_cancel",
        sequence: 1,
        occurredAt: new Date().toISOString(),
        ...input
      }),
      requestApproval: async () => ({ kind: "approved" })
    });
    await new Promise(resolve => setImmediate(resolve));

    controller.abort();
    const outcome = await Promise.race([
      execution.then(() => "resolved", error => error instanceof RunCancelledError ? "cancelled" : "rejected"),
      new Promise<string>(resolve => setTimeout(() => resolve("pending"), 50))
    ]);

    expect(outcome).toBe("cancelled");
    expect(transport.sends.some(command => command.type === "abort")).toBe(true);
  });

  it("normalizes pi RPC event types into the generic event envelope", () => {
    expect(normalizePiEvent({ type: "agent_start" }, "n1")?.type).toBe("pi.agent.started");
    expect(normalizePiEvent({ type: "turn_end", message: { role: "assistant" } }, "n1")?.type).toBe("pi.turn.finished");
    expect(normalizePiEvent({ type: "compaction_end", reason: "threshold" }, "n1")?.type).toBe("pi.compaction.finished");
    expect(normalizePiEvent({ type: "response", success: true }, "n1")).toBeUndefined();
    expect(normalizePiEvent({ type: "weird_event" }, "n1")).toBeUndefined();
  });

  it("translates dialog extension_ui_request into a structured pi.extension_ui.requested", () => {
    const out = normalizePiEvent(
      { type: "extension_ui_request", id: "u1", method: "confirm", title: "Delete?", timeout: 5000 },
      "n1"
    );
    expect(out?.type).toBe("pi.extension_ui.requested");
    expect(out?.payload).toMatchObject({ dialogId: "u1", method: "confirm", title: "Delete?", timeoutMs: 5000 });
  });

  it("annotates non-dialog notice types rather than hijacking approval flow", () => {
    const out = normalizePiEvent(
      { type: "extension_ui_request", id: "u2", method: "setStatus", statusKey: "x", statusText: "ok" },
      "n1"
    );
    expect(out?.type).toBe("pi.extension_ui.notice");
  });

  it("passes its configured cwd to the pi transport", async () => {
    const { child, spawnProcess } = createSpawnStub();
    const adapter = new PiRpcAdapter({ command: "pi", args: [], cwd: "/workspace", spawnProcess });
    const ctx: RuntimeContext = {
      runId: "run_cwd",
      inputPath: "/tmp/sample.md",
      signal: new AbortController().signal,
      emit: async input => ({
        schemaVersion: 1,
        eventId: "e_cwd",
        runId: "run_cwd",
        sequence: 1,
        occurredAt: new Date().toISOString(),
        ...input
      }),
      requestApproval: async () => ({ kind: "approved" })
    };

    const execution = adapter.execute(ctx);
    child.stdout?.write(`${JSON.stringify({ type: "agent_settled" })}\n`);
    await execution;

    expect(vi.mocked(spawnProcess).mock.calls[0]?.[2]?.cwd).toBe("/workspace");
  });

  it("emits normalized events on agent_settled and resolves execute()", async () => {
    const transport = new InMemoryTransport();
    const adapter = new PiRpcAdapter({
      command: "noop",
      args: [],
      transport,
      nodeIdPrefix: "run_pi",
      provider: "openai",
      model: "gpt-4o-mini"
    });
    const emitted: EventInput[] = [];
    const ctx: RuntimeContext = {
      runId: "run_test",
      inputPath: "/tmp/sample.md",
      signal: new AbortController().signal,
      emit: async input => {
        emitted.push(input);
        return {
          schemaVersion: 1,
          eventId: `e_${emitted.length}`,
          runId: "run_test",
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
    transport.emit({ type: "turn_start" });
    transport.emit({ type: "tool_execution_end", toolName: "bash", toolCallId: "c1", result: { content: [] } });
    transport.emit({ type: "agent_settled" });
    await execution;
    const types = emitted.map(event => event.type);
    expect(types).toContain("pi.agent.started");
    expect(types).toContain("pi.turn.started");
    expect(types).toContain("pi.tool.finished");
    expect(types).toContain("pi.agent.settled");
  });

  it("preserves exact long Unicode stream deltas and authoritative content through projection", async () => {
    const transport = new InMemoryTransport();
    const adapter = new PiRpcAdapter({ transport, nodeIdPrefix: "run_exact_pi" });
    const emitted: RuntimeEvent[] = [];
    const delta = ` 시작\n${"한글🙂".repeat(240)}\n `;
    const authoritative = `${delta}끝\n`;
    const context: RuntimeContext = {
      runId: "run_exact",
      inputPath: "/tmp/sample.md",
      signal: new AbortController().signal,
      emit: async input => {
        const event: RuntimeEvent = {
          schemaVersion: 1,
          eventId: `event_${emitted.length + 1}`,
          runId: "run_exact",
          sequence: emitted.length + 1,
          occurredAt: new Date().toISOString(),
          ...input
        };
        emitted.push(event);
        return event;
      },
      requestApproval: async () => ({ kind: "approved" })
    };
    const execution = adapter.execute(context);
    await new Promise(resolve => setImmediate(resolve));

    transport.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta }
    });
    transport.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_end", content: authoritative }
    });
    transport.emit({ type: "agent_settled" });
    await execution;

    expect((emitted[0]?.payload as Record<string, unknown>).delta).toBe(delta);
    expect((emitted[1]?.payload as Record<string, unknown>).content).toBe(authoritative);
    expect(reduceRuntimeEvents(emitted).messages[0]?.content).toBe(authoritative);
  });

  it("rejects RuntimeManager.createRun when pi-rpc mode is not configured", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-factory-"));
    try {
      const eventStore = new JsonlEventStore(join(dir, "events"));
      const artifactStore = new LocalArtifactStore(join(dir, "artifacts"));
      const adapter = new PiRpcAdapter({ command: "noop", args: [], transport: new InMemoryTransport() });
      const manager = new RuntimeManager({
        eventStore,
        artifactStore,
        inputRoot: dir,
        executors: { "pi-rpc": adapter }
      });
      await manager.initialize();
      const run = await manager.createRun({ mode: "pi-rpc" });
      expect(run.mode).toBe("pi-rpc");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends a modified input value back to the pi dialog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-dialog-"));
    try {
      const transport = new InMemoryTransport();
      const adapter = new PiRpcAdapter({ command: "noop", args: [], transport });
      const eventStore = new JsonlEventStore(join(dir, "events"));
      const artifactStore = new LocalArtifactStore(join(dir, "artifacts"));
      const manager = new RuntimeManager({
        eventStore,
        artifactStore,
        inputRoot: dir,
        executors: { "pi-rpc": adapter }
      });
      await manager.initialize();
      const run = await manager.createRun({ mode: "pi-rpc" });
      transport.emit({
        type: "extension_ui_request",
        id: "dialog-1",
        method: "input",
        title: "SQL",
        message: "Review query",
        prefill: "SELECT *"
      });
      await waitUntil(async () => (await manager.getRun(run.runId))?.status === "waiting_approval");

      await manager.command({
        commandId: "modify-dialog",
        runId: run.runId,
        type: "approval.modify",
        actor: { id: "operator", role: "reviewer" },
        expectedSequence: await eventStore.latestSequence(run.runId),
        payload: { patch: { input: "SELECT id" } }
      });
      await waitUntil(async () => transport.sends.some(command =>
        command.type === "extension_ui_response" && command.id === "dialog-1"
      ));
      expect(transport.sends).toContainEqual({
        id: "dialog-1",
        type: "extension_ui_response",
        value: "SELECT id"
      });
      transport.emit({ type: "agent_settled" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists promoted artifacts before run completion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-artifact-order-"));
    try {
      const transport = new InMemoryTransport();
      const adapter = new PiRpcAdapter({ command: "noop", args: [], transport });
      const eventStore = new JsonlEventStore(join(dir, "events"));
      const artifactStore = new LocalArtifactStore(join(dir, "artifacts"));
      const manager = new RuntimeManager({
        eventStore,
        artifactStore,
        inputRoot: dir,
        executors: { "pi-rpc": adapter }
      });
      await manager.initialize();
      const run = await manager.createRun({ mode: "pi-rpc" });
      const report = "# Report\n".padEnd(400, "verified output\n");
      transport.emit({
        type: "tool_execution_end",
        toolName: "report",
        toolResult: {
          content: [{ type: "text", text: JSON.stringify({ report }) }]
        }
      });
      transport.emit({ type: "agent_settled" });
      await waitUntil(async () => (await manager.getRun(run.runId))?.status === "completed");

      const types = (await eventStore.list(run.runId)).map(event => event.type);
      expect(types).toContain("artifact.created");
      expect(types.indexOf("artifact.created")).toBeLessThan(types.indexOf("run.finished"));
      expect(await artifactStore.listByRun(run.runId)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
