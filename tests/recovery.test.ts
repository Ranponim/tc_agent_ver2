import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { runModeSchema } from "../src/contracts.js";
import { JsonlEventStore } from "../src/event-store.js";
import { ConflictError, RuntimeManager } from "../src/runtime.js";

async function seed(root: string, terminal: boolean) {
  const events = new JsonlEventStore(join(root, "events"));
  const artifacts = new LocalArtifactStore(join(root, "artifacts"));
  await events.initialize();
  await artifacts.initialize();
  await events.append("run_saved", {
    nodeId: "run_saved",
    type: "run.started",
    source: "runtime-manager",
    visibility: "summary",
    payload: { mode: "test", inputPath: "design.md" }
  });
  await artifacts.put("run_saved", "result.bin", Uint8Array.from([1, 2, 3]), "application/octet-stream", "result");
  if (terminal) {
    await events.append("run_saved", {
      nodeId: "run_saved",
      type: "run.finished",
      source: "runtime-manager",
      visibility: "summary",
      payload: { status: "completed" }
    });
  }
}

async function restart(root: string) {
  const manager = new RuntimeManager({
    eventStore: new JsonlEventStore(join(root, "events")),
    artifactStore: new LocalArtifactStore(join(root, "artifacts")),
    inputRoot: join(root, "input")
  });
  await manager.initialize();
  return manager;
}

describe("RuntimeManager recovery", () => {
  it("recovers every declared run mode and fails interrupted Cline history once", async () => {
    const root = await mkdtemp(join(tmpdir(), "runtime-recovery-modes-"));
    const events = new JsonlEventStore(join(root, "events"));
    const artifacts = new LocalArtifactStore(join(root, "artifacts"));
    await events.initialize();
    await artifacts.initialize();
    for (const mode of runModeSchema.options) {
      const runId = `run_${mode}`;
      await events.append(runId, {
        nodeId: runId,
        type: "run.started",
        source: "runtime-manager",
        visibility: "summary",
        payload: { mode, inputPath: `${mode}.md` }
      });
      if (mode !== "cline-cli") {
        await events.append(runId, {
          nodeId: runId,
          type: "run.finished",
          source: "runtime-manager",
          visibility: "summary",
          payload: { status: "completed" }
        });
      }
    }

    const manager = await restart(root);
    for (const mode of runModeSchema.options) {
      expect(await manager.getRun(`run_${mode}`)).toMatchObject({
        mode,
        status: mode === "cline-cli" ? "failed" : "completed"
      });
    }
    expect((await manager.listEvents("run_cline-cli")).map(event => event.type)).toEqual([
      "run.started",
      "run.failed"
    ]);

    const managerAgain = await restart(root);
    expect((await managerAgain.listEvents("run_cline-cli")).map(event => event.type)).toEqual([
      "run.started",
      "run.failed"
    ]);
  });

  it("reconstructs completed runs and keeps historical artifacts readable", async () => {
    const root = await mkdtemp(join(tmpdir(), "runtime-recovery-complete-"));
    await seed(root, true);

    const manager = await restart(root);
    const run = await manager.getRun("run_saved");
    expect(run).toMatchObject({ runId: "run_saved", mode: "test", status: "completed" });
    expect(await manager.listArtifacts("run_saved")).toHaveLength(1);
    await expect(manager.command({
      commandId: "historical-control",
      runId: "run_saved",
      type: "run.cancel",
      actor: { id: "operator", role: "reviewer" },
      expectedSequence: 2
    })).rejects.toBeInstanceOf(ConflictError);
  });

  it("marks an interrupted history failed exactly once after restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "runtime-recovery-interrupted-"));
    await seed(root, false);

    const manager = await restart(root);
    expect(await manager.getRun("run_saved")).toMatchObject({
      runId: "run_saved",
      status: "failed",
      error: expect.stringMatching(/server restart/i)
    });
    expect((await manager.listEvents("run_saved")).map(event => event.type)).toEqual([
      "run.started",
      "run.failed"
    ]);

    const managerAgain = await restart(root);
    expect((await managerAgain.listEvents("run_saved")).map(event => event.type)).toEqual([
      "run.started",
      "run.failed"
    ]);
  });
});
