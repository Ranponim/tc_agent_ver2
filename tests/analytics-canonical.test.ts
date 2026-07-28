import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../src/contracts.js";
import { mapCanonicalActivity } from "../src/analytics/index.js";

function event(type: string, payload: unknown = {}, overrides: Partial<RuntimeEvent> = {}): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: "evt_1",
    runId: "run_1",
    sequence: 1,
    nodeId: "node_1",
    type,
    source: "tc-test-skill",
    payload,
    visibility: "summary",
    occurredAt: "2026-07-28T00:00:00.000Z",
    ...overrides
  };
}

describe("canonical analytics mapping", () => {
  it("maps native harness lifecycle events", () => {
    const activity = mapCanonicalActivity(event("harness.plan.started"));

    expect(activity).toMatchObject({
      kind: "harness",
      phase: "plan",
      lifecycle: "started",
      harness: "tc-test-skill",
      eventId: "evt_1",
      runId: "run_1",
      nodeId: "node_1",
      occurredAt: "2026-07-28T00:00:00.000Z"
    });
  });

  it("maps only explicitly identified skill calls", () => {
    expect(mapCanonicalActivity(event("skill.started", {
      skillId: "design_pairwise_tests",
      invocationId: "call_1"
    }))).toMatchObject({
      kind: "skill",
      skillId: "design_pairwise_tests",
      invocationId: "call_1",
      lifecycle: "started"
    });
    expect(mapCanonicalActivity(event("message.updated", {
      text: "please use design_pairwise_tests"
    }))).toBeUndefined();
  });

  it("maps approval decisions", () => {
    expect(mapCanonicalActivity(event("approval.approved", {
      approvalId: "approval_1"
    }))).toMatchObject({
      kind: "approval",
      approvalId: "approval_1",
      lifecycle: "approved"
    });
  });

  it("preserves event sequence and trims canonical identifiers", () => {
    expect(mapCanonicalActivity(event("skill.started", {
      skillId: "  design_pairwise_tests  ",
      invocationId: "  call_1  "
    }, { sequence: 7 }))).toMatchObject({
      sequence: 7,
      skillId: "design_pairwise_tests",
      invocationId: "call_1"
    });
    expect(mapCanonicalActivity(event("harness.plan.started", {}, {
      source: "  tc-test-skill  "
    }))).toMatchObject({
      harness: "tc-test-skill"
    });
    expect(mapCanonicalActivity(event("approval.approved", {
      approvalId: "  approval_1  "
    }))).toMatchObject({
      approvalId: "approval_1"
    });
  });

  it("rejects incomplete native payloads", () => {
    expect(mapCanonicalActivity(event("skill.finished", { skillId: "design_pairwise_tests" }))).toBeUndefined();
    expect(mapCanonicalActivity(event("approval.rejected", { approvalId: "" }))).toBeUndefined();
  });

  it("does not send invalid native payloads to upstream mappers", () => {
    const mapper = (input: RuntimeEvent) => ({
      kind: "skill" as const,
      eventId: input.eventId,
      runId: input.runId,
      nodeId: input.nodeId,
      occurredAt: input.occurredAt,
      skillId: "invalid-fallback",
      invocationId: "call_4",
      lifecycle: "started" as const
    });

    expect(mapCanonicalActivity(event("skill.failed", { skillId: "design_pairwise_tests" }), [mapper])).toBeUndefined();
    expect(mapCanonicalActivity(event("approval.modified", { approvalId: " " }), [mapper])).toBeUndefined();
  });

  it("uses upstream mappers only after native mappings and supplies their event sequence", () => {
    const mapper = (input: RuntimeEvent) => input.type === "omp.skill.completed"
      ? { kind: "skill" as const, eventId: input.eventId, runId: input.runId, nodeId: input.nodeId, occurredAt: input.occurredAt, skillId: "omp", invocationId: "call_2", lifecycle: "completed" as const }
      : undefined;

    expect(mapCanonicalActivity(event("omp.skill.completed", {}, { sequence: 9 }), [mapper])).toMatchObject({
      kind: "skill",
      skillId: "omp",
      sequence: 9
    });
    expect(mapCanonicalActivity(event("harness.build.failed"), [input => ({
      kind: "skill",
      eventId: input.eventId,
      runId: input.runId,
      nodeId: input.nodeId,
      occurredAt: input.occurredAt,
      skillId: "incorrect-upstream-result",
      invocationId: "call_3",
      lifecycle: "started"
    })])).toMatchObject({
      kind: "harness",
      phase: "build",
      lifecycle: "failed"
    });
  });
});
