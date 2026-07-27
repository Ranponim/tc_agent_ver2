import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { FileArtifactTracker } from "../src/upstream/file-artifacts.js";
import { OrderedUpstreamEvents } from "../src/upstream/ordered-events.js";
import type { EventInput, RuntimeContext, RuntimeEvent } from "../src/contracts.js";

async function withStore(test: (root: string, store: LocalArtifactStore) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "file-artifacts-"));
  const store = new LocalArtifactStore(join(root, "artifacts"));
  await store.initialize();
  try {
    await test(root, store);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("FileArtifactTracker", () => {
  it("copies exact bytes from a successful observed write using the original basename", async () => {
    await withStore(async (root, store) => {
      const path = join(root, "generated-report.bin");
      const bytes = Uint8Array.from([0, 255, 16, 128]);
      const tracker = new FileArtifactTracker(store, "run_written_file");

      await tracker.observe({
        type: "tool_execution_start",
        toolName: "write",
        toolCallId: "write-1",
        args: { path }
      });
      await writeFile(path, bytes);
      const observation = await tracker.observe({
        type: "tool_execution_end",
        toolName: "write",
        toolCallId: "write-1",
        isError: false
      });

      expect(observation).toMatchObject({ name: "generated-report.bin", runId: "run_written_file" });
      const artifacts = await store.listByRun("run_written_file");
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]?.name).toBe("generated-report.bin");
      expect(await store.read(artifacts[0]!.artifactId)).toEqual(Buffer.from(bytes));
    });
  });

  it("does not promote failed writes", async () => {
    await withStore(async (root, store) => {
      const path = join(root, "failed.txt");
      const tracker = new FileArtifactTracker(store, "run_failed_write");
      await tracker.observe({ type: "tool_execution_start", toolName: "write_file", toolCallId: "write-2", args: { path } });
      await writeFile(path, "partial output");

      await tracker.observe({
        type: "tool_execution_end",
        toolName: "write_file",
        toolCallId: "write-2",
        isError: true
      });

      expect(await store.listByRun("run_failed_write")).toEqual([]);
    });
  });

  it("reports a structured failure when a successful write's observed file is missing", async () => {
    await withStore(async (root, store) => {
      const path = join(root, "missing.txt");
      const tracker = new FileArtifactTracker(store, "run_missing_file");
      await tracker.observe({ type: "tool_execution_start", toolName: "write", toolCallId: "write-3", args: { path } });

      const observation = await tracker.observe({
        type: "tool_execution_end",
        toolName: "write",
        toolCallId: "write-3",
        isError: false
      });

      expect(observation).toMatchObject({
        type: "artifact.promotion_failed",
        toolCallId: "write-3",
        path: "missing.txt",
        error: { code: "file_unavailable", message: "The observed output file could not be promoted." }
      });
      const serialized = JSON.stringify(observation);
      expect(serialized).not.toContain(path);
      expect(serialized).not.toContain(root);
      expect(serialized).not.toContain("ENOENT");
      expect(await store.listByRun("run_missing_file")).toEqual([]);
    });
  });

  it("does not promote a completed write when its start/end pair is replayed", async () => {
    await withStore(async (root, store) => {
      const path = join(root, "replayed.txt");
      const tracker = new FileArtifactTracker(store, "run_replayed_write");
      const start = { type: "tool_execution_start", toolName: "write", toolCallId: "write-replayed", args: { path } } as const;
      const end = { type: "tool_execution_end", toolName: "write", toolCallId: "write-replayed", isError: false } as const;

      await tracker.observe(start);
      await writeFile(path, "first version");
      await tracker.observe(end);
      await writeFile(path, "replayed version");
      await tracker.observe(start);
      await tracker.observe(end);

      const artifacts = await store.listByRun("run_replayed_write");
      expect(artifacts).toHaveLength(1);
      expect(await store.read(artifacts[0]!.artifactId)).toEqual(Buffer.from("first version"));
    });
  });

  it("keeps nested result isError as a fallback for non-pi envelopes", async () => {
    await withStore(async (root, store) => {
      const path = join(root, "fallback-error.txt");
      const tracker = new FileArtifactTracker(store, "run_fallback_error");
      await tracker.observe({ type: "tool_execution_start", toolName: "write", toolCallId: "write-fallback", args: { path } });
      await writeFile(path, "partial output");

      await tracker.observe({
        type: "tool_execution_end",
        toolName: "write",
        toolCallId: "write-fallback",
        result: { isError: true }
      });

      expect(await store.listByRun("run_fallback_error")).toEqual([]);
    });
  });

  it("does not read paths from unrelated tools", async () => {
    await withStore(async (root, store) => {
      const path = join(root, "unobserved.txt");
      const tracker = new FileArtifactTracker(store, "run_unrelated_tool");
      await writeFile(path, "must remain unpromoted");

      await tracker.observe({ type: "tool_execution_start", toolName: "bash", toolCallId: "bash-1", args: { path } });
      await tracker.observe({ type: "tool_execution_end", toolName: "bash", toolCallId: "bash-1", isError: false });

      expect(await store.listByRun("run_unrelated_tool")).toEqual([]);
    });
  });
});

describe("OrderedUpstreamEvents file artifacts", () => {
  it("emits a promoted file artifact before the terminal upstream event is accepted", async () => {
    await withStore(async (root, artifactStore) => {
      const emitted: EventInput[] = [];
      const context: RuntimeContext = {
        runId: "run_ordered_file",
        inputPath: root,
        signal: new AbortController().signal,
        artifactStore,
        emit: async input => {
          emitted.push(input);
          return { ...input, schemaVersion: 1, eventId: `event_${emitted.length}`, runId: "run_ordered_file", sequence: emitted.length, occurredAt: new Date().toISOString() } as RuntimeEvent;
        },
        requestApproval: async () => ({ kind: "approved" })
      };
      const path = join(root, "terminal-order.txt");
      const ordered = new OrderedUpstreamEvents(context, "pi-rpc-adapter");

      await ordered.enqueue(
        { type: "tool_execution_start", toolName: "write", toolCallId: "write-ordered", args: { path } },
        { nodeId: "tool", type: "pi.tool.started", payload: {} }
      );
      await writeFile(path, "ordered output");
      await ordered.enqueue(
        { type: "tool_execution_end", toolName: "write", toolCallId: "write-ordered", isError: false },
        { nodeId: "tool", type: "pi.tool.finished", payload: {} }
      );
      await ordered.enqueue({ type: "agent_settled" }, { nodeId: "agent", type: "pi.agent.settled", payload: {} });
      await ordered.drain();

      const types = emitted.map(event => event.type);
      expect(types).toEqual(["pi.tool.started", "pi.tool.finished", "artifact.created", "pi.agent.settled"]);
    });
  });

  it("emits a non-fatal promotion failure event", async () => {
    await withStore(async (root, artifactStore) => {
      const emitted: EventInput[] = [];
      const context: RuntimeContext = {
        runId: "run_promotion_warning",
        inputPath: root,
        signal: new AbortController().signal,
        artifactStore,
        emit: async input => {
          emitted.push(input);
          return { ...input, schemaVersion: 1, eventId: `event_${emitted.length}`, runId: "run_promotion_warning", sequence: emitted.length, occurredAt: new Date().toISOString() } as RuntimeEvent;
        },
        requestApproval: async () => ({ kind: "approved" })
      };
      const ordered = new OrderedUpstreamEvents(context, "pi-rpc-adapter");
      const path = join(root, "missing.txt");

      await ordered.enqueue(
        { type: "tool_execution_start", toolName: "write", toolCallId: "missing-ordered", args: { path } },
        { nodeId: "tool", type: "pi.tool.started", payload: {} }
      );
      await ordered.enqueue(
        { type: "tool_execution_end", toolName: "write", toolCallId: "missing-ordered", isError: false },
        { nodeId: "tool", type: "pi.tool.finished", payload: {} }
      );

      expect(emitted.map(event => event.type)).toEqual(["pi.tool.started", "pi.tool.finished", "artifact.promotion_failed"]);
    });
  });
});
