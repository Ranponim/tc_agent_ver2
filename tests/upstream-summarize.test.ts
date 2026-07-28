import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeAndPromote, summarizeUpstreamPayload } from "../src/upstream/summarize.js";
import { LocalArtifactStore } from "../src/artifact-store.js";

describe("summarizeUpstreamPayload", () => {
  it("redacts nested OMP reasoning deltas instead of publishing their content", () => {
    const out = summarizeUpstreamPayload({
      type: "message_update",
      assistantMessageEvent: {
        type: "thinking_delta",
        delta: "private reasoning content",
        contentIndex: 0
      },
      message: {
        role: "assistant",
        model: "MiniMax-M3"
      }
    });

    expect(JSON.stringify(out)).not.toContain("private reasoning content");
    expect(out.reasoning).toBe("[redacted]");
  });

  it("retains only explicit analytics identity fields when reasoning is redacted", () => {
    const out = summarizeUpstreamPayload({
      type: "tool_execution_end",
      agentId: " agent-1 ",
      skillId: " report-skill ",
      invocationId: " invocation-1 ",
      harness: " pi-harness ",
      phase: "build",
      phaseInvocationId: " phase-1 ",
      nodeId: " node-1 ",
      toolName: "must-not-become-attribution",
      toolResult: {
        isError: true,
        content: [{
          type: "thinking_delta",
          delta: "private reasoning content"
        }]
      }
    });

    expect(out).toEqual({
      agentId: "agent-1",
      skillId: "report-skill",
      invocationId: "invocation-1",
      harness: "pi-harness",
      phase: "build",
      phaseInvocationId: "phase-1",
      nodeId: "node-1",
      isError: true,
      reasoning: "[redacted]"
    });
    expect(JSON.stringify(out)).not.toContain("private reasoning content");
    expect(out).not.toHaveProperty("toolName");

    expect(summarizeUpstreamPayload({
      type: "tool_execution_end",
      skillId: "report-skill",
      invocationId: "invocation-2",
      result: {
        isError: false,
        content: [{
          type: "reasoning_delta",
          delta: "private result reasoning"
        }]
      }
    })).toEqual({
      skillId: "report-skill",
      invocationId: "invocation-2",
      isError: false,
      reasoning: "[redacted]"
    });
  });

  it("extracts assistant text from PI message_update nested content blocks", () => {
    const event = {
      type: "message_update",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Hello, " },
          { type: "text", text: "I parsed your request." }
        ],
        api: "anthropic-messages",
        provider: "minimax",
        model: "MiniMax-M3",
        stopReason: "end_turn",
        timestamp: 1234567890
      }
    };
    const out = summarizeUpstreamPayload(event);
    expect(out).toMatchObject({
      role: "assistant",
      text: "Hello, I parsed your request.",
      provider: "minimax",
      model: "MiniMax-M3",
      stopReason: "end_turn"
    });
    expect(out).not.toHaveProperty("timestamp");
  });

  it("extracts tool call name + args from OMP tool_execution_start", () => {
    const event = {
      type: "tool_execution_start",
      toolCall: {
        id: "tc_1",
        name: "bash",
        args: { command: "ls -la /tmp", timeout: 5000 }
      }
    };
    const out = summarizeUpstreamPayload(event);
    expect(out.toolName).toBe("bash");
    expect(out.toolCallId).toBe("tc_1");
    expect(out.args).toBe('{"command":"ls -la /tmp","timeout":5000}');
  });

  it("extracts tool result text and isError flag", () => {
    const event = {
      type: "tool_execution_end",
      toolResult: {
        toolCallId: "tc_1",
        isError: false,
        content: [{ type: "text", text: "file1.txt\nfile2.txt" }]
      }
    };
    const out = summarizeUpstreamPayload(event);
    expect(out).toMatchObject({
      toolCallId: "tc_1",
      isError: false,
      resultText: "file1.txt\nfile2.txt"
    });
  });

  it("captures errorMessage and usage from a failing assistant message", () => {
    const event = {
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        provider: "minimax",
        model: "MiniMax-M3",
        stopReason: "error",
        errorMessage: "404 404 page not found",
        usage: { input: 12, output: 0, totalTokens: 12, cost: { input: 0, output: 0 } }
      }
    };
    const out = summarizeUpstreamPayload(event);
    expect(out).toMatchObject({
      role: "assistant",
      provider: "minimax",
      model: "MiniMax-M3",
      stopReason: "error",
      errorMessage: "404 404 page not found"
    });
    expect(out.usage).toMatchObject({ input: 12, output: 0, totalTokens: 12 });
  });

  it("drops the heavy messages/toolResults/entries arrays", () => {
    const event = {
      type: "agent_end",
      messages: [{ role: "user", content: [] }, { role: "assistant", content: [] }],
      toolResults: [{ id: "1" }, { id: "2" }],
      entries: [{ a: 1 }],
      sessionInfo: { cwd: "/tmp", sessionId: "abc" }
    };
    const out = summarizeUpstreamPayload(event);
    expect(out).not.toHaveProperty("messages");
    expect(out).not.toHaveProperty("toolResults");
    expect(out).not.toHaveProperty("entries");
    expect(out).toMatchObject({ cwd: "/tmp", sessionId: "abc" });
  });

  it("redacts thinking/secret fields", () => {
    const event = {
      type: "message_update",
      thinking: "user-secret prompt here",
      message: { role: "assistant", content: [{ type: "text", text: "ok" }] }
    };
    const out = summarizeUpstreamPayload(event);
    expect(out.thinking).toBe("[redacted]");
    expect(out.text).toBe("ok");
  });

  it("caps long strings and concatenates short message arrays", () => {
    const long = "x".repeat(25000);
    const event = {
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: long }] }
    };
    const out = summarizeUpstreamPayload(event);
    expect(typeof out.text).toBe("string");
    expect((out.text as string).length).toBeLessThanOrEqual(20001);
    expect((out.text as string).endsWith("…")).toBe(true);
  });

  it("extracts the last assistant message from pi agent_end messages array", () => {
    const event = {
      type: "agent_end",
      messages: [
        { role: "user", content: [{ type: "text", text: "list 3 colors" }] },
        { role: "assistant", content: [{ type: "text", text: "red, green, blue" }], model: "MiniMax-M3", usage: { totalTokens: 42 } }
      ]
    };
    const out = summarizeUpstreamPayload(event);
    expect(out).toMatchObject({
      role: "assistant",
      text: "red, green, blue",
      model: "MiniMax-M3"
    });
    expect(out.messageCount).toBe(2);
    expect(out.usage).toMatchObject({ totalTokens: 42 });
  });

  it("extracts the assistant text from turn_end message and toolResults count", () => {
    const event = {
      type: "turn_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        model: "MiniMax-M3",
        stopReason: "end_turn"
      },
      toolResults: [{ id: "1" }, { id: "2" }, { id: "3" }]
    };
    const out = summarizeUpstreamPayload(event);
    expect(out).toMatchObject({
      role: "assistant",
      text: "done",
      model: "MiniMax-M3",
      stopReason: "end_turn"
    });
    expect(out.toolResultCount).toBe(3);
  });

  it("removes embedded <think> blocks while preserving assistant text", () => {
    const raw = "<think>The user asked for 3 colors.\n\nSimple list task.</think>\n\nred, green, blue";
    const event = {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: raw }],
        model: "MiniMax-M3"
      }
    };
    const out = summarizeUpstreamPayload(event);
    expect(out.text).toBe("red, green, blue");
    expect(out.reasoning).toBe("[redacted]");
    expect(JSON.stringify(out)).not.toContain("The user asked for 3 colors.");
    expect(out.text).not.toContain("<think>");
    expect(out.text).not.toContain("</think>");
  });

  it("redacts a message entirely inside a <think> block", () => {
    const event = {
      type: "message_update",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "<think>just thinking, no answer yet</think>" }]
      }
    };
    const out = summarizeUpstreamPayload(event);
    expect(out.text).toBeUndefined();
    expect(out.reasoning).toBe("[redacted]");
  });

  it("redacts multiple think blocks", () => {
    const raw = "<think>plan A</think>after A<think>plan B</think>after B";
    const event = {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: raw }] }
    };
    const out = summarizeUpstreamPayload(event);
    expect(out.text).toBe("after Aafter B");
    expect(out.reasoning).toBe("[redacted]");
    expect(JSON.stringify(out)).not.toContain("plan A");
  });

  it("preserves separators inside the raw text between think blocks", () => {
    const raw = "<think>plan A</think>after A\n\n<think>plan B</think>\n\nafter B";
    const event = {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: raw }] }
    };
    const out = summarizeUpstreamPayload(event);
    expect(out.text).toBe("after A\n\n\n\nafter B");
    expect(out.reasoning).toBe("[redacted]");
    expect(JSON.stringify(out)).not.toContain("plan B");
  });

  it("redacts thinking from agent_end messages array", () => {
    const event = {
      type: "agent_end",
      messages: [
        { role: "user", content: [{ type: "text", text: "list 2 colors" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "<think>trivial list</think>\n\nred, blue" }]
        }
      ]
    };
    const out = summarizeUpstreamPayload(event);
    expect(out.role).toBe("assistant");
    expect(out.text).toBe("red, blue");
    expect(out.reasoning).toBe("[redacted]");
    expect(JSON.stringify(out)).not.toContain("trivial list");
    expect(out.messageCount).toBe(2);
  });
});

describe("summarizeAndPromote", () => {
  async function setupStore() {
    const dir = await mkdtemp(join(tmpdir(), "promote-"));
    const store = new LocalArtifactStore(join(dir, "artifacts"));
    await store.initialize();
    return { dir, store };
  }

  it("persists a recognised deliverable field as an artifact and attaches its id", async () => {
    const { dir, store } = await setupStore();
    try {
      const matrix = "# | a | b\n--- | --- | ---\n1 | x | y\n2 | x | z\n".padEnd(400, "\n# tail");
      const event = {
        type: "tool_execution_end",
        toolResult: {
          toolCallId: "c1",
          content: [{ type: "text", text: JSON.stringify({ ok: true, matrix, totalPairs: 2, caseCount: 2 }) }]
        }
      };
      const out = await summarizeAndPromote(event, { runId: "run_test", artifactStore: store, toolName: "design_pairwise_tests" });
      expect(out.resultText).toContain("\"ok\":true");
      expect(Array.isArray(out.artifacts)).toBe(true);
      const artifacts = out.artifacts as Array<{ artifactId: string; name: string; kind: string }>;
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0].name).toContain("design_pairwise_tests");
      expect(artifacts[0].name).toContain("matrix");
      expect(artifacts[0].kind).toBe("skill-output");
      const listed = await store.listByRun("run_test");
      expect(listed).toHaveLength(1);
      const content = await store.read(listed[0].artifactId);
      expect(Buffer.from(content!).toString("utf8")).toBe(matrix);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("propagates only explicitly supplied producer attribution to promoted artifacts", async () => {
    const { dir, store } = await setupStore();
    try {
      const report = "# Report\n".padEnd(400, "\nverified");
      const event = {
        type: "tool_execution_end",
        toolName: "bash",
        toolResult: {
          toolCallId: "c-producer",
          content: [{ type: "text", text: JSON.stringify({ report }) }]
        }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_producer",
        artifactStore: store,
        toolName: "bash",
        producer: {
          skillId: "explicit-skill",
          harness: "pi-harness",
          phase: "build",
          nodeId: "build-1"
        }
      });

      expect((out.artifacts as Array<{ producer?: unknown }>)[0]?.producer).toEqual({
        skillId: "explicit-skill",
        harness: "pi-harness",
        phase: "build",
        nodeId: "build-1"
      });
      expect((await store.listByRun("run_producer"))[0]?.producer).toEqual({
        skillId: "explicit-skill",
        harness: "pi-harness",
        phase: "build",
        nodeId: "build-1"
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is a no-op for tool results that lack a recognised deliverable field", async () => {
    const { dir, store } = await setupStore();
    try {
      const event = {
        type: "tool_execution_end",
        toolResult: {
          toolCallId: "c2",
          content: [{ type: "text", text: JSON.stringify({ stdout: "hi", exitCode: 0 }) }]
        }
      };
      const out = await summarizeAndPromote(event, { runId: "run_test", artifactStore: store });
      expect(out).not.toHaveProperty("artifacts");
      expect(await store.listByRun("run_test")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips very short deliverable strings to avoid trivial saves", async () => {
    const { dir, store } = await setupStore();
    try {
      const event = {
        type: "tool_execution_end",
        toolResult: {
          toolCallId: "c3",
          content: [{ type: "text", text: JSON.stringify({ matrix: "tiny" }) }]
        }
      };
      const out = await summarizeAndPromote(event, { runId: "run_test", artifactStore: store });
      expect(out).not.toHaveProperty("artifacts");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("tolerates non-JSON result text without throwing", async () => {
    const { dir, store } = await setupStore();
    try {
      const event = {
        type: "tool_execution_end",
        toolResult: {
          toolCallId: "c4",
          content: [{ type: "text", text: "not-json at all" }]
        }
      };
      const out = await summarizeAndPromote(event, { runId: "run_test", artifactStore: store });
      expect(out).not.toHaveProperty("artifacts");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns the base summary unchanged when no artifactStore is provided", async () => {
    const event = {
      type: "tool_execution_end",
      toolResult: {
        toolCallId: "c5",
        content: [{ type: "text", text: JSON.stringify({ matrix: "x".repeat(500) }) }]
      }
    };
    const out = await summarizeAndPromote(event, { runId: "run_test" });
    expect(out).not.toHaveProperty("artifacts");
    expect(out.resultText).toContain("matrix");
  });
});
