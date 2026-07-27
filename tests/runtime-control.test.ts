import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../src/artifact-store.js";
import type { ApprovalDecision, PipelineRuntime, RuntimeContext } from "../src/contracts.js";
import { JsonlEventStore } from "../src/event-store.js";
import { BadRequestError, ConflictError, RunRejectedError, RuntimeManager } from "../src/runtime.js";

async function waitFor(
  manager: RuntimeManager,
  runId: string,
  predicate: (value: Awaited<ReturnType<RuntimeManager["getRun"]>>) => boolean
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate(await manager.getRun(runId))) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for run state");
}

async function setup(runtime: PipelineRuntime) {
  const root = await mkdtemp(join(tmpdir(), "runtime-control-"));
  const inputRoot = join(root, "input");
  await mkdir(inputRoot);
  await writeFile(join(inputRoot, "design.md"), "# design");
  const eventStore = new JsonlEventStore(join(root, "events"));
  const artifactStore = new LocalArtifactStore(join(root, "artifacts"));
  const manager = new RuntimeManager({
    eventStore,
    artifactStore,
    inputRoot,
    executors: { test: runtime }
  });
  await manager.initialize();
  return { manager, eventStore };
}

class GateRuntime implements PipelineRuntime {
  public decision?: ApprovalDecision;
  public readonly steered: string[] = [];

  public readonly control = {
    steer: async (_runId: string, message: string) => {
      this.steered.push(message);
    }
  };

  public async execute(context: RuntimeContext): Promise<void> {
    this.decision = await context.requestApproval({
      subject: "query",
      reason: "review query",
      evidence: [],
      editableFields: ["query"]
    });
    if (this.decision.kind === "rejected") throw new RunRejectedError(this.decision.reason);
  }
}

describe("RuntimeManager controls", () => {
  it("uses the terminal agent answer instead of a longer streaming draft", async () => {
    const runtime: PipelineRuntime = {
      execute: async context => {
        await context.emit({
          nodeId: "agent",
          type: "omp.message.updated",
          source: "adapter",
          visibility: "summary",
          payload: { text: "this is a much longer stale streaming draft" }
        });
        await context.emit({
          nodeId: "agent",
          type: "omp.agent.finished",
          source: "adapter",
          visibility: "summary",
          payload: { text: "FINAL" }
        });
      }
    };
    const { manager } = await setup(runtime);
    const run = await manager.createRun({ mode: "test", inputPath: "design.md" });
    await waitFor(manager, run.runId, value => value?.status === "completed");
    const finished = (await manager.listEvents(run.runId)).find(event => event.type === "run.finished");
    expect(finished?.payload).toMatchObject({ finalAnswer: "FINAL" });
  });

  it("returns rejection to the adapter before marking the run rejected", async () => {
    const runtime = new GateRuntime();
    const { manager, eventStore } = await setup(runtime);
    const run = await manager.createRun({ mode: "test", inputPath: "design.md" });
    await waitFor(manager, run.runId, value => value?.status === "waiting_approval");
    const sequence = await eventStore.latestSequence(run.runId);

    await manager.command({
      commandId: "reject-1",
      runId: run.runId,
      type: "approval.reject",
      actor: { id: "operator", role: "reviewer" },
      expectedSequence: sequence,
      payload: { reason: "unsafe" }
    });

    await waitFor(manager, run.runId, value => value?.status === "rejected");
    expect(runtime.decision).toEqual({ kind: "rejected", reason: "unsafe" });
  });

  it("rejects modified fields outside the current approval allow-list", async () => {
    const { manager, eventStore } = await setup(new GateRuntime());
    const run = await manager.createRun({ mode: "test", inputPath: "design.md" });
    await waitFor(manager, run.runId, value => value?.status === "waiting_approval");

    await expect(manager.command({
      commandId: "modify-invalid",
      runId: run.runId,
      type: "approval.modify",
      actor: { id: "operator", role: "reviewer" },
      expectedSequence: await eventStore.latestSequence(run.runId),
      payload: { patch: { forbidden: true } }
    })).rejects.toBeInstanceOf(BadRequestError);
  });

  it("delivers take-control through the adapter without settling the gate", async () => {
    const runtime = new GateRuntime();
    const { manager, eventStore } = await setup(runtime);
    const run = await manager.createRun({ mode: "test", inputPath: "design.md" });
    await waitFor(manager, run.runId, value => value?.status === "waiting_approval");

    await manager.command({
      commandId: "steer-1",
      runId: run.runId,
      type: "runtime.take_control",
      actor: { id: "operator", role: "reviewer" },
      expectedSequence: await eventStore.latestSequence(run.runId),
      payload: { message: "focus on coverage" }
    });

    expect(runtime.steered).toEqual(["focus on coverage"]);
    expect((await manager.getRun(run.runId))?.status).toBe("waiting_approval");
    expect(runtime.decision).toBeUndefined();
  });

  it("rejects controls after a run is terminal", async () => {
    const runtime: PipelineRuntime = { execute: async () => undefined };
    const { manager } = await setup(runtime);
    const run = await manager.createRun({ mode: "test", inputPath: "design.md" });
    await waitFor(manager, run.runId, value => value?.status === "completed");

    await expect(manager.command({
      commandId: "cancel-terminal",
      runId: run.runId,
      type: "run.cancel",
      actor: { id: "operator", role: "reviewer" },
      expectedSequence: (await manager.listEvents(run.runId)).at(-1)!.sequence
    })).rejects.toBeInstanceOf(ConflictError);
  });
});
