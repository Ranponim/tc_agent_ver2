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

  it("promotes skill reads into structured lifecycle events", async () => {
    const transport = new InMemoryTransport();
    const adapter = new OmpRpcAdapter({ command: "noop", args: [], transport, nodeIdPrefix: "run_skill_omp" });
    const emitted: EventInput[] = [];
    const ctx: RuntimeContext = {
      runId: "run_skill",
      inputPath: "/tmp/sample.md",
      signal: new AbortController().signal,
      emit: async input => {
        emitted.push(input);
        return {
          schemaVersion: 1,
          eventId: `e_${emitted.length}`,
          runId: "run_skill",
          sequence: emitted.length,
          occurredAt: new Date().toISOString(),
          ...input
        } as RuntimeEvent;
      },
      requestApproval: async () => ({ kind: "approved" })
    };

    const execution = adapter.execute(ctx);
    await new Promise(resolve => setImmediate(resolve));
    transport.emit({
      type: "tool_execution_start",
      toolCallId: "skill-read-1",
      toolName: "read",
      args: { path: "skill://brainstorming" }
    });
    transport.emit({
      type: "tool_execution_end",
      toolCallId: "skill-read-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "# Brainstorming\n".padEnd(400, "guidance\n") }] },
      isError: false
    });
    transport.emit({ type: "agent_end", message: { role: "assistant", content: [{ type: "text", text: "Done" }] } });
    await execution;

    expect(emitted.filter(event => event.type.startsWith("omp.skill."))).toEqual([
      expect.objectContaining({
        type: "omp.skill.started",
        payload: expect.objectContaining({ name: "brainstorming", uri: "skill://brainstorming", toolCallId: "skill-read-1" })
      }),
      expect.objectContaining({
        type: "omp.skill.finished",
        payload: expect.objectContaining({ name: "brainstorming", uri: "skill://brainstorming", toolCallId: "skill-read-1", isError: false })
      })
    ]);
  });

  it("normalizes native OMP skill-prompt messages without persisting instruction content", () => {
    const normalized = normalizeOmpEvent({
      type: "message_start",
      message: {
        role: "custom",
        customType: "skill-prompt",
        details: {
          name: "brainstorming",
          path: "C:\\skills\\brainstorming\\SKILL.md",
          args: "cars",
          lineCount: 120
        },
        content: [{ type: "text", text: "PRIVATE FULL SKILL INSTRUCTIONS" }]
      }
    }, "run_native_omp");

    expect(normalized).toEqual({
      nodeId: "run_native_omp_skill_brainstorming",
      type: "omp.skill.started",
      payload: {
        name: "brainstorming",
        path: "C:\\skills\\brainstorming\\SKILL.md",
        args: "cars",
        lineCount: 120,
        provenance: "native"
      }
    });
    expect(JSON.stringify(normalized)).not.toContain("PRIVATE FULL SKILL INSTRUCTIONS");
  });

  it("emits native skill lifecycle events with the safe normalized payload", async () => {
    const transport = new InMemoryTransport();
    const adapter = new OmpRpcAdapter({ transport, nodeIdPrefix: "run_native_omp" });
    const emitted: EventInput[] = [];
    const execution = adapter.execute({
      runId: "run_native",
      inputPath: "/tmp/sample.md",
      signal: new AbortController().signal,
      emit: async input => {
        emitted.push(input);
        return { ...input, schemaVersion: 1, eventId: `e_${emitted.length}`, runId: "run_native", sequence: emitted.length, occurredAt: new Date().toISOString() } as RuntimeEvent;
      },
      requestApproval: async () => ({ kind: "approved" })
    });
    await new Promise(resolve => setImmediate(resolve));
    transport.emit({
      type: "message_start",
      message: {
        role: "custom",
        customType: "skill-prompt",
        details: { name: "brainstorming", lineCount: 120 },
        content: [{ type: "text", text: "PRIVATE FULL SKILL INSTRUCTIONS" }]
      }
    });
    transport.emit({ type: "agent_end", message: { role: "assistant", content: [{ type: "text", text: "Done" }] } });
    await execution;

    const skillEvent = emitted.find(event => event.type === "omp.skill.started");
    expect(skillEvent?.payload).toEqual({ name: "brainstorming", lineCount: 120, provenance: "native" });
    expect(JSON.stringify(skillEvent)).not.toContain("PRIVATE FULL SKILL INSTRUCTIONS");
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
