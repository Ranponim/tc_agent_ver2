import { describe, expect, it } from "vitest";
import { commandSchema, eventInputSchema, runModeSchema } from "../src/contracts.js";

describe("runtime contracts", () => {
  it("accepts a versioned event input with a DAG relationship", () => {
    const result = eventInputSchema.parse({
      nodeId: "node-1",
      parentNodeId: "node-0",
      type: "stage.started",
      source: "test-runtime",
      payload: { stage: "preprocessing" },
      visibility: "summary"
    });

    expect(result.type).toBe("stage.started");
    expect(result.parentNodeId).toBe("node-0");
  });

  it("requires an optimistic-concurrency sequence on commands", () => {
    expect(() => commandSchema.parse({
      commandId: "cmd-1",
      runId: "run-1",
      type: "approval.approve",
      actor: { id: "operator-1", role: "reviewer" }
    })).toThrow();
  });

  it("accepts cline-cli as a runtime mode", () => {
    expect(runModeSchema.parse("cline-cli")).toBe("cline-cli");
  });
});
