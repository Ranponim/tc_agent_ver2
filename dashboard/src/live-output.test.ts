import { describe, expect, it } from "vitest";
import { activityEvents, appendRuntimeEvent, reduceRuntimeEvents } from "./live-output";
import type { RuntimeEvent } from "./types";

function runtimeEvent(
  eventId: string,
  type: string,
  payload: unknown,
  nodeId = "node-1"
): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId,
    runId: "run-1",
    sequence: Number(eventId.replace(/\D/g, "")) || 1,
    nodeId,
    type,
    source: "test",
    payload,
    visibility: "summary",
    occurredAt: "2026-07-31T00:00:00.000Z"
  };
}

describe("reduceRuntimeEvents", () => {
  it.each([
    { adapter: "omp", eventType: "omp.message.updated" },
    { adapter: "pi", eventType: "pi.message.updated" }
  ])("preserves exact $adapter text fragments and reconciles to authoritative end content", ({
    adapter,
    eventType
  }) => {
    const fragments = ["안", "녕", "\n", " world"];
    const events = fragments.map((delta, index) =>
      runtimeEvent(`event-${index + 1}`, eventType, { type: "text_delta", delta }, `${adapter}-message`)
    );
    const streamed = reduceRuntimeEvents(events);
    expect(streamed.messages[0]?.content).toBe("안녕\n world");

    const state = appendRuntimeEvent(streamed, runtimeEvent("event-5", eventType, {
      type: "text_end",
      content: "안녕\n authoritative world"
    }, `${adapter}-message`));

    expect(state.messages).toEqual([
      expect.objectContaining({
        adapter,
        content: "안녕\n authoritative world",
        status: "completed"
      })
    ]);
  });

  it.each([
    { adapter: "omp", eventType: "omp.message.updated" },
    { adapter: "pi", eventType: "pi.message.updated" }
  ])("reconciles $adapter thinking deltas without normalizing fragments", ({ adapter, eventType }) => {
    const state = reduceRuntimeEvents([
      runtimeEvent("event-1", eventType, { type: "thinking_delta", delta: " 첫" }, `${adapter}-thinking`),
      runtimeEvent("event-2", eventType, { type: "thinking_delta", delta: "\n둘 " }, `${adapter}-thinking`),
      runtimeEvent("event-3", eventType, { type: "thinking_end", content: " authoritative" }, `${adapter}-thinking`)
    ]);

    expect(state.thinking).toEqual([
      expect.objectContaining({
        adapter,
        content: " authoritative",
        status: "completed"
      })
    ]);
  });

  it("projects Cline reasoning and text content streams independently", () => {
    const state = reduceRuntimeEvents([
      runtimeEvent("event-1", "cline.thinking.delta", {
        reasoning: "숨",
        accumulated: "숨"
      }, "cline-thinking"),
      runtimeEvent("event-2", "cline.thinking.delta", {
        reasoning: "\n결",
        accumulated: "숨\n결"
      }, "cline-thinking"),
      runtimeEvent("event-3", "cline.thinking.finished", {
        reasoning: "숨\n결 authoritative"
      }, "cline-thinking"),
      runtimeEvent("event-4", "cline.message.delta", {
        delta: "안",
        accumulated: "안"
      }, "cline-message"),
      runtimeEvent("event-5", "cline.message.delta", {
        delta: "녕\n",
        accumulated: "안녕\n"
      }, "cline-message"),
      runtimeEvent("event-6", "cline.message.finished", {
        content: "안녕\nfinal"
      }, "cline-message")
    ]);

    expect(state.thinking).toEqual([
      expect.objectContaining({ content: "숨\n결 authoritative", status: "completed" })
    ]);
    expect(state.messages).toEqual([
      expect.objectContaining({ content: "안녕\nfinal", status: "completed" })
    ]);
  });

  it("updates a Cline tool record from start through completion", () => {
    const state = reduceRuntimeEvents([
      runtimeEvent("event-1", "cline.tool.started", {
        toolName: "read_file",
        input: { path: "README.md" }
      }, "cline-tool"),
      runtimeEvent("event-2", "cline.tool.finished", {
        output: "contents\n그대로",
        durationMs: 41
      }, "cline-tool")
    ]);

    expect(state.tools).toEqual([
      expect.objectContaining({
        adapter: "cline",
        name: "read_file",
        input: { path: "README.md" },
        output: "contents\n그대로",
        durationMs: 41,
        status: "completed"
      })
    ]);
  });

  it("uses the terminal final result and latest usage", () => {
    const state = reduceRuntimeEvents([
      runtimeEvent("event-1", "cline.usage", {
        usage: { inputTokens: 3, outputTokens: 2 }
      }),
      runtimeEvent("event-2", "cline.run.finished", {
        text: "authoritative result",
        usage: { inputTokens: 8, outputTokens: 5 }
      })
    ]);

    expect(state.finalResult).toBe("authoritative result");
    expect(state.usage).toEqual({ inputTokens: 8, outputTokens: 5 });
  });

  it("records content mismatches without leaking raw reasoning", () => {
    const state = reduceRuntimeEvents([
      runtimeEvent("event-1", "pi.message.updated", {
        type: "thinking_delta",
        delta: "private streamed reasoning"
      }, "pi-thinking"),
      runtimeEvent("event-2", "pi.message.updated", {
        type: "thinking_end",
        content: "private authoritative reasoning"
      }, "pi-thinking")
    ]);

    expect(state.diagnostics).toContainEqual(expect.objectContaining({
      type: "stream.content_mismatch",
      adapter: "pi",
      contentKind: "thinking",
      matched: false
    }));
    expect(JSON.stringify(state.diagnostics)).not.toContain("private");
    expect(JSON.stringify(state.diagnostics)).not.toContain("reasoning content");
  });

  it("diagnoses an empty opened stream when non-empty authoritative content arrives", () => {
    const state = reduceRuntimeEvents([
      runtimeEvent("event-1", "omp.message.updated", {
        type: "text_start"
      }, "omp-message"),
      runtimeEvent("event-2", "omp.message.updated", {
        type: "text_end",
        content: "authoritative"
      }, "omp-message")
    ]);

    expect(state.diagnostics).toContainEqual(expect.objectContaining({
      streamedLength: 0,
      authoritativeLength: 13,
      matched: false
    }));
  });

  it("uses an upstream message ID in the logical record ID when available", () => {
    const state = reduceRuntimeEvents([
      runtimeEvent("event-1", "pi.message.updated", {
        messageId: "message-7",
        type: "text_delta",
        delta: "hello"
      }, "pi-message")
    ]);

    expect(state.messages[0]?.id).toBe("pi:pi-message:message:message-7");
  });

  it("ignores replayed event IDs and leaves the previous state immutable", () => {
    const delta = runtimeEvent("event-1", "cline.message.delta", { delta: "hello" }, "cline-message");
    const initial = reduceRuntimeEvents([delta]);
    const replayed = appendRuntimeEvent(initial, delta);

    expect(replayed).toBe(initial);
    expect(replayed.messages[0]?.content).toBe("hello");
    expect(replayed.processedEventIds).toEqual(["event-1"]);
  });
});

describe("activityEvents", () => {
  it("includes operational events while default-denying stream noise and unknown types", () => {
    const includedTypes = [
      "run.started",
      "stage.started",
      "harness.build.finished",
      "pi.agent.finished",
      "cline.tool.started",
      "omp.tool.finished",
      "approval.requested",
      "approval.approved",
      "upstream.parse.error",
      "run.failed",
      "pi.retry.started",
      "pi.compaction.finished",
      "artifact.created",
      "cline.usage",
      "cline.run.finished"
    ];
    const excludedTypes = [
      "cline.thinking.delta",
      "cline.message.delta",
      "omp.message.updated",
      "pi.tool.updated",
      "pi.bash.output",
      "pi.queue.updated",
      "vendor.unknown"
    ];
    const events = [...includedTypes, ...excludedTypes].map((type, index) =>
      runtimeEvent(`event-${index + 1}`, type, {})
    );

    expect(activityEvents(events).map(event => event.type)).toEqual(includedTypes);
  });
});
