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
import {
  approvalRequestForDialog,
  dialogFromHubEvent,
  responseForDecision
} from "../src/upstream/dialog.js";
import { OmpRpcAdapter, isHubWaitEvent, normalizeOmpEvent } from "../src/upstream/omp.js";
import { InMemoryTransport } from "../src/upstream/transport.js";
import type { EventInput, RuntimeContext, RuntimeEvent } from "../src/contracts.js";
import { reduceRuntimeEvents } from "../dashboard/src/live-output.js";

type WritableFakeChild = ChildProcess & { stdout: PassThrough };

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

describe("OmpRpcAdapter", () => {
  it("settles an active non-gate execution when it is cancelled", async () => {
    const transport = new InMemoryTransport();
    const controller = new AbortController();
    const adapter = new OmpRpcAdapter({ transport });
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

  it("turns only hub wait starts into hub confirmation dialogs and steer responses", () => {
    const event = {
      type: "tool_execution_start",
      toolName: "hub",
      op: "wait",
      toolCallId: "hub-call-1"
    };
    const dialog = dialogFromHubEvent(event);
    expect(dialog).toMatchObject({
      dialogId: "hub-call-1",
      method: "confirm",
      source: "hub"
    });
    expect(approvalRequestForDialog(dialog!)).toMatchObject({
      editableFields: ["response"]
    });
    expect(isHubWaitEvent({ ...event, type: "tool_execution_update" })).toBe(false);

    expect(responseForDecision(dialog!, { kind: "approved" })).toMatchObject({ type: "steer", message: "Approved" });
    expect(responseForDecision(dialog!, { kind: "modified", patch: { response: "Use the safe path" } }))
      .toMatchObject({ type: "steer", message: "Use the safe path" });
    expect(responseForDecision(dialog!, { kind: "modified", patch: {} }))
      .toMatchObject({ type: "steer", message: "Approved with modifications" });
    expect(responseForDecision(dialog!, { kind: "rejected", reason: "unsafe" }))
      .toMatchObject({ type: "steer", message: "REJECTED: unsafe" });
    expect(responseForDecision(dialog!, { kind: "cancelled" }))
      .toMatchObject({ type: "steer", message: "REJECTED: cancelled by operator" });
  });

  it("filters hub wait updates while preserving summarized reasoning events", () => {
    expect(normalizeOmpEvent({ type: "tool_execution_update", toolName: "hub", op: "wait" }, "node_x")).toBeUndefined();
    expect(normalizeOmpEvent({
      type: "message_update",
      message: { content: [{ type: "thinking_delta", text: "private reasoning" }] }
    }, "node_x")).toMatchObject({
      type: "omp.message.updated",
      payload: { reasoning: "private reasoning" }
    });
    expect(normalizeOmpEvent({ type: "message_update", thinking: "private reasoning" }, "node_x")).toMatchObject({
      type: "omp.message.updated",
      payload: { thinking: "private reasoning" }
    });
  });

  it("passes its configured cwd to the OMP transport", async () => {
    const { child, spawnProcess } = createSpawnStub();
    const adapter = new OmpRpcAdapter({ command: "omp", args: [], cwd: "/workspace", spawnProcess });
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
    child.stdout?.write(`${JSON.stringify({ type: "agent_end" })}\n`);
    await execution;

    expect(vi.mocked(spawnProcess).mock.calls[0]?.[2]?.cwd).toBe("/workspace");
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

  it("preserves exact long Unicode stream deltas and authoritative content through projection", async () => {
    const transport = new InMemoryTransport();
    const adapter = new OmpRpcAdapter({ transport, nodeIdPrefix: "run_exact_omp" });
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
    transport.emit({ type: "agent_end" });
    await execution;

    expect((emitted[0]?.payload as Record<string, unknown>).delta).toBe(delta);
    expect((emitted[1]?.payload as Record<string, unknown>).content).toBe(authoritative);
    expect(reduceRuntimeEvents(emitted).messages[0]?.content).toBe(authoritative);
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
