import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { JsonlEventStore } from "../src/event-store.js";
import { ConflictError, RuntimeManager } from "../src/runtime.js";

async function waitForType(store: JsonlEventStore, runId: string, type: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await store.list(runId)).some(event => event.type === type)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${type}`);
}

async function waitForApprovalCount(store: JsonlEventStore, runId: string, count: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await store.list(runId)).filter(event => event.type === "approval.requested").length >= count) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for approval count ${count}`);
}

async function makeManager() {
  const root = await mkdtemp(join(tmpdir(), "tc-runtime-"));
  const inputRoot = join(root, "input");
  await writeFile(join(root, "placeholder"), "created");
  await import("node:fs/promises").then(fs => fs.mkdir(inputRoot, { recursive: true }));
  await writeFile(join(inputRoot, "design.md"), "# Design\n\n## Functional Requirements\n- Login succeeds with valid credentials.\n- Invalid password is rejected.\n\n## Design Gap\n- Password expiry is not defined.\n\n## Table\n| Field | Type |\n| email | string |\n");
  const events = new JsonlEventStore(join(root, "events"));
  const artifacts = new LocalArtifactStore(join(root, "artifacts"));
  await events.initialize();
  await artifacts.initialize();
  return { manager: new RuntimeManager({ eventStore: events, artifactStore: artifacts, inputRoot }), events };
}

describe("RuntimeManager test pipeline", () => {
  it("pauses at both gates and completes after a modified final approval", async () => {
    const { manager, events } = await makeManager();
    const run = await manager.createRun({ mode: "test", inputPath: "design.md" });
    await waitForType(events, run.runId, "approval.requested");
    const firstEvents = await events.list(run.runId);
    const firstGate = firstEvents.find(event => event.type === "approval.requested");
    expect(firstGate).toBeDefined();
    expect((await manager.getRun(run.runId))?.status).toBe("waiting_approval");

    await manager.command({
      commandId: "approve-preprocess",
      runId: run.runId,
      type: "approval.approve",
      actor: { id: "operator", role: "reviewer" },
      expectedSequence: firstGate!.sequence
    });
    await waitForApprovalCount(events, run.runId, 2);
    const secondGate = (await events.list(run.runId)).filter(event => event.type === "approval.requested").at(-1)!;
    await manager.command({
      commandId: "modify-final",
      runId: run.runId,
      type: "approval.modify",
      actor: { id: "operator", role: "reviewer" },
      expectedSequence: secondGate.sequence,
      payload: { patch: { reviewerNote: "verified by human" } }
    });

    await waitForType(events, run.runId, "run.finished");
    expect((await manager.getRun(run.runId))?.status).toBe("completed");
    expect((await events.list(run.runId)).map(event => event.type)).toContain("approval.modified");
    expect((await manager.listArtifacts(run.runId)).length).toBeGreaterThanOrEqual(3);
  });

  it("rejects a stale command and cancels a waiting run", async () => {
    const { manager, events } = await makeManager();
    const run = await manager.createRun({ mode: "test", inputPath: "design.md" });
    await waitForType(events, run.runId, "approval.requested");
    await expect(manager.command({
      commandId: "stale",
      runId: run.runId,
      type: "approval.approve",
      actor: { id: "operator", role: "reviewer" },
      expectedSequence: 0
    })).rejects.toBeInstanceOf(ConflictError);

    const current = (await events.list(run.runId)).at(-1)!;
    await manager.command({
      commandId: "cancel",
      runId: run.runId,
      type: "run.cancel",
      actor: { id: "operator", role: "reviewer" },
      expectedSequence: current.sequence
    });
    await waitForType(events, run.runId, "run.cancelled");
    expect((await manager.getRun(run.runId))?.status).toBe("cancelled");
  });
});
