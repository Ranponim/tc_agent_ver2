import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { JsonlEventStore } from "../src/event-store.js";

describe("JsonlEventStore", () => {
  it("assigns ordered sequences, publishes events, and rehydrates from JSONL", async () => {
    const root = await mkdtemp(join(tmpdir(), "tc-event-store-"));
    const store = new JsonlEventStore(root);
    await store.initialize();
    const received: number[] = [];
    const unsubscribe = store.subscribe("run-1", event => received.push(event.sequence));

    const first = await store.append("run-1", {
      nodeId: "run-1",
      type: "run.started",
      source: "test",
      payload: { mode: "test" },
      visibility: "summary"
    });
    const second = await store.append("run-1", {
      nodeId: "node-1",
      parentNodeId: "run-1",
      type: "stage.started",
      source: "test",
      payload: {},
      visibility: "summary"
    });

    expect(first.sequence).toBe(1);
    expect(second.sequence).toBe(2);
    expect(received).toEqual([1, 2]);
    expect((await store.list("run-1", 1)).map(event => event.type)).toEqual(["stage.started"]);
    expect((await readFile(join(root, "run-1.jsonl"), "utf8")).trim().split("\n")).toHaveLength(2);

    unsubscribe();
    const rehydrated = new JsonlEventStore(root);
    await rehydrated.initialize();
    expect((await rehydrated.list("run-1")).map(event => event.sequence)).toEqual([1, 2]);
  });
});
