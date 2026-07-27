import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeAndPromote, summarizeUpstreamPayload } from "../src/upstream/summarize.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { OrderedUpstreamEvents } from "../src/upstream/ordered-events.js";
import type { ArtifactStore, EventInput, RuntimeContext, RuntimeEvent } from "../src/contracts.js";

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

  it("promotes deliverables from the pi result details envelope", async () => {
    const { dir, store } = await setupStore();
    try {
      const matrix = "# | A | B\n--- | --- | ---\n1 | a1 | b1\n".padEnd(400, "row\n");
      const event = {
        type: "tool_execution_end",
        toolName: "design_pairwise_tests",
        result: {
          content: [{ type: "text", text: "Generated 4 cases" }],
          details: { ok: true, matrix },
          isError: false
        }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_pi",
        artifactStore: store,
        toolName: "design_pairwise_tests"
      });

      expect(out.artifacts).toHaveLength(1);
      expect((out.artifacts as Array<{ name: string }>)[0].name).toContain("design_pairwise_tests-matrix");
      const [artifact] = await store.listByRun("run_pi");
      expect(artifact).toBeDefined();
      const storedContent = await store.read(artifact.artifactId);
      expect(Buffer.from(storedContent!).toString("utf8")).toBe(matrix);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reuses the persisted artifact when a tool result is replayed after ordered-event reconstruction", async () => {
    const { dir, store } = await setupStore();
    try {
      const runId = "run_replayed_result";
      const matrix = "# Pairwise matrix\n\n| A | B |\n| --- | --- |\n| a1 | b1 |\n".padEnd(400, "row\n");
      const event = {
        type: "tool_execution_end",
        toolResult: {
          toolCallId: "call_replayed_result",
          content: [{ type: "text", text: JSON.stringify({ matrix }) }]
        }
      };
      const emitted: EventInput[] = [];
      const createContext = (artifactStore: LocalArtifactStore): RuntimeContext => ({
        runId,
        inputPath: "/tmp/input",
        signal: new AbortController().signal,
        artifactStore,
        emit: async input => {
          emitted.push(input);
          return {
            schemaVersion: 1,
            eventId: `event_${emitted.length}`,
            runId,
            sequence: emitted.length,
            occurredAt: new Date().toISOString(),
            ...input
          } as RuntimeEvent;
        },
        requestApproval: async () => ({ kind: "approved" })
      });

      const firstOrdered = new OrderedUpstreamEvents(createContext(store), "test-adapter");
      await firstOrdered.enqueue(
        event,
        { nodeId: "node_1", type: "tool.finished", payload: { toolName: "pairwise" } }
      );
      await firstOrdered.drain();

      const reconstructedStore = new LocalArtifactStore(join(dir, "artifacts"));
      await reconstructedStore.initialize();
      const replayedOrdered = new OrderedUpstreamEvents(createContext(reconstructedStore), "test-adapter");
      await replayedOrdered.enqueue(
        event,
        { nodeId: "node_1", type: "tool.finished", payload: { toolName: "pairwise" } }
      );
      await replayedOrdered.drain();

      const artifacts = await reconstructedStore.listByRun(runId);
      expect(artifacts).toHaveLength(1);
      const createdIds = emitted
        .filter(input => input.type === "artifact.created")
        .map(input => (input.payload as { artifactId: string }).artifactId);
      expect(createdIds).toEqual([artifacts[0].artifactId, artifacts[0].artifactId]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("promotes sufficiently long plain Markdown content without JSON", async () => {
    const { dir, store } = await setupStore();
    try {
      const markdown = [
        "# Pairwise test report",
        "",
        "| Case | Browser | Locale |",
        "| --- | --- | --- |",
        "| 1 | Chrome | ko-KR |",
        "| 2 | Firefox | en-US |"
      ].join("\n").padEnd(300, "\n- verified");
      const event = {
        type: "tool_execution_end",
        toolResult: {
          toolCallId: "call_plain_markdown",
          content: markdown
        }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_plain_markdown",
        artifactStore: store,
        toolName: "reporter"
      });

      expect(out.artifacts).toHaveLength(1);
      const [artifact] = await store.listByRun("run_plain_markdown");
      expect(artifact.name).toContain("reporter-content");
      const storedContent = await store.read(artifact.artifactId);
      expect(Buffer.from(storedContent!).toString("utf8")).toBe(markdown);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not promote or emit deliverable content from an event marked as an error", async () => {
    const { dir, store } = await setupStore();
    try {
      const rejected = "# Failed report\n\n| Step | Result |\n| --- | --- |\n| build | failed |\n"
        .padEnd(300, "\n- retry failed");
      const event = {
        type: "tool_execution_end",
        isError: true,
        toolResult: {
          toolCallId: "call_event_error",
          content: rejected
        }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_event_error",
        artifactStore: store,
        toolName: "reporter"
      });

      expect(out).not.toHaveProperty("artifacts");
      expect(JSON.stringify(out)).not.toContain("retry failed");
      expect(await store.listByRun("run_event_error")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not promote or emit deliverable content from an error result envelope", async () => {
    const { dir, store } = await setupStore();
    try {
      const rejected = "# Error details\n\n- credential lookup failed\n- generation aborted\n"
        .padEnd(300, "\n- no artifact");
      const event = {
        type: "tool_execution_end",
        toolResult: {
          toolCallId: "call_result_error",
          isError: true,
          content: rejected
        }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_result_error",
        artifactStore: store,
        toolName: "reporter"
      });

      expect(out).not.toHaveProperty("artifacts");
      expect(JSON.stringify(out)).not.toContain("credential lookup failed");
      expect(await store.listByRun("run_result_error")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects plain Markdown containing think blocks without emitting the raw content", async () => {
    const { dir, store } = await setupStore();
    try {
      const rejected = [
        "<think>private chain of thought sentinel</think>",
        "# Pairwise report",
        "",
        "| Case | Browser |",
        "| --- | --- |",
        "| 1 | Chrome |"
      ].join("\n").padEnd(300, "\n- verified");
      const event = {
        type: "tool_execution_end",
        toolResult: { toolCallId: "call_think", content: rejected }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_think",
        artifactStore: store,
        toolName: "reporter"
      });

      expect(out).not.toHaveProperty("artifacts");
      expect(JSON.stringify(out)).not.toContain("Pairwise report");
      expect(JSON.stringify(out)).not.toContain("private chain of thought sentinel");
      expect(await store.listByRun("run_think")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects structured reasoning signals without emitting adjacent deliverable content", async () => {
    const { dir, store } = await setupStore();
    try {
      const rejected = "# Internal report\n\n- private step one\n- private step two\n"
        .padEnd(300, "\n- private result");
      const event = {
        type: "tool_execution_end",
        assistantMessageEvent: {
          type: "reasoning_delta",
          delta: "hidden reasoning"
        },
        toolResult: { toolCallId: "call_reasoning", content: rejected }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_reasoning",
        artifactStore: store,
        toolName: "reporter"
      });

      expect(out).not.toHaveProperty("artifacts");
      expect(JSON.stringify(out)).not.toContain("private step one");
      expect(await store.listByRun("run_reasoning")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects Markdown containing likely credentials without emitting them", async () => {
    const { dir, store } = await setupStore();
    try {
      const credential = "api_key=sk-test-1234567890abcdefghijklmnop";
      const rejected = `# Deployment notes\n\n- ${credential}\n- rotate after use\n`
        .padEnd(300, "\n- deployment step");
      const event = {
        type: "tool_execution_end",
        toolResult: { toolCallId: "call_credential", content: rejected }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_credential",
        artifactStore: store,
        toolName: "reporter"
      });

      expect(out).not.toHaveProperty("artifacts");
      expect(JSON.stringify(out)).not.toContain(credential);
      expect(await store.listByRun("run_credential")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects Markdown containing a standalone API token without emitting it", async () => {
    const { dir, store } = await setupStore();
    try {
      const credential = "sk-proj-1234567890abcdefghijklmnopqrstuv";
      const rejected = `# Deployment notes\n\n- token: ${credential}\n- rotate after use\n`
        .padEnd(300, "\n- deployment step");
      const event = {
        type: "tool_execution_end",
        toolResult: { toolCallId: "call_standalone_token", content: rejected }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_standalone_token",
        artifactStore: store,
        toolName: "reporter"
      });

      expect(out).not.toHaveProperty("artifacts");
      expect(JSON.stringify(out)).not.toContain(credential);
      expect(await store.listByRun("run_standalone_token")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects Markdown containing exposed absolute filesystem paths without emitting them", async () => {
    const { dir, store } = await setupStore();
    try {
      const exposedPath = "C:\\Users\\operator\\AppData\\Local\\agent\\credentials.json";
      const rejected = `# Debug report\n\n- Read ${exposedPath}\n- inspect configuration\n`
        .padEnd(300, "\n- diagnostic step");
      const event = {
        type: "tool_execution_end",
        toolResult: { toolCallId: "call_path", content: rejected }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_path",
        artifactStore: store,
        toolName: "reporter"
      });

      expect(out).not.toHaveProperty("artifacts");
      expect(JSON.stringify(out)).not.toContain("credentials.json");
      expect(await store.listByRun("run_path")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects Markdown containing absolute POSIX paths outside common home roots", async () => {
    const { dir, store } = await setupStore();
    try {
      const exposedPath = "/data/private/credentials.json";
      const rejected = `# Debug report\n\n- Read ${exposedPath}\n- inspect configuration\n`
        .padEnd(300, "\n- diagnostic step");
      const event = {
        type: "tool_execution_end",
        toolResult: { toolCallId: "call_posix_path", content: rejected }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_posix_path",
        artifactStore: store,
        toolName: "reporter"
      });

      expect(out).not.toHaveProperty("artifacts");
      expect(JSON.stringify(out)).not.toContain(exposedPath);
      expect(await store.listByRun("run_posix_path")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["/secrets.env", "path=/data/private/credentials.json"])(
    "rejects Markdown containing the absolute POSIX path form %s",
    async exposedPath => {
      const { dir, store } = await setupStore();
      try {
        const rejected = `# Debug report\n\n- Observed ${exposedPath}\n- inspect configuration\n`
          .padEnd(300, "\n- diagnostic step");
        const event = {
          type: "tool_execution_end",
          toolResult: { toolCallId: `call_path_${exposedPath.length}`, content: rejected }
        };

        const out = await summarizeAndPromote(event, {
          runId: `run_path_${exposedPath.length}`,
          artifactStore: store,
          toolName: "reporter"
        });

        expect(out).not.toHaveProperty("artifacts");
        expect(JSON.stringify(out)).not.toContain(exposedPath);
        expect(await store.listByRun(`run_path_${exposedPath.length}`)).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  it.each(["reasoning", "thinking"])(
    "rejects a parsed JSON deliverable carrying a %s signal",
    async signal => {
      const { dir, store } = await setupStore();
      try {
        const report = "# Private report\n\n- internal step one\n- internal step two\n"
          .padEnd(300, "\n- internal result");
        const event = {
          type: "tool_execution_end",
          toolResult: {
            toolCallId: `call_parsed_${signal}`,
            content: JSON.stringify({ [signal]: "private analysis sentinel", report })
          }
        };

        const out = await summarizeAndPromote(event, {
          runId: `run_parsed_${signal}`,
          artifactStore: store,
          toolName: "reporter"
        });

        expect(out).not.toHaveProperty("artifacts");
        expect(JSON.stringify(out)).not.toContain("private analysis sentinel");
        expect(JSON.stringify(out)).not.toContain("Private report");
        expect(await store.listByRun(`run_parsed_${signal}`)).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  it("does not treat a long unstructured status message as Markdown or emit it", async () => {
    const { dir, store } = await setupStore();
    try {
      const rejected = "Generation is still running and no deliverable is available yet. "
        .repeat(8)
        .trim();
      const event = {
        type: "tool_execution_end",
        toolResult: { toolCallId: "call_status", content: rejected }
      };

      const out = await summarizeAndPromote(event, {
        runId: "run_long_status",
        artifactStore: store,
        toolName: "reporter"
      });

      expect(out).not.toHaveProperty("artifacts");
      expect(JSON.stringify(out)).not.toContain("Generation is still running");
      expect(await store.listByRun("run_long_status")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not include internal promotion keys or raw content in warnings", async () => {
    let promotionKey = "";
    const rejected = "# Report\n\n- safe row one\n- safe row two\n"
      .padEnd(300, "\n- safe row");
    const failingStore: ArtifactStore = {
      initialize: async () => undefined,
      put: async () => {
        throw new Error("ordinary put must not be used");
      },
      putIfAbsent: async (_runId, key, _name, content) => {
        promotionKey = key;
        throw new Error(`store failure for identity=${key}; content=${String(content)}`);
      },
      get: async () => undefined,
      read: async () => undefined,
      listByRun: async () => []
    };
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const out = await summarizeAndPromote({
        type: "tool_execution_end",
        toolResult: { toolCallId: "call_warning", content: rejected }
      }, {
        runId: "run_warning",
        artifactStore: failingStore,
        toolName: "reporter"
      });

      expect(out).not.toHaveProperty("artifacts");
      expect(promotionKey).not.toBe("");
      const emittedWarning = warning.mock.calls.flat().map(String).join(" ");
      expect(emittedWarning).not.toContain(promotionKey);
      expect(emittedWarning).not.toContain("safe row one");
    } finally {
      warning.mockRestore();
    }
  });

  it("uses the normalized tool name when promoting an upstream result", async () => {
    const { dir, store } = await setupStore();
    try {
      const emitted: EventInput[] = [];
      const context: RuntimeContext = {
        runId: "run_ordered",
        inputPath: "/tmp/input",
        signal: new AbortController().signal,
        artifactStore: store,
        emit: async input => {
          emitted.push(input);
          return {
            schemaVersion: 1,
            eventId: `event_${emitted.length}`,
            runId: "run_ordered",
            sequence: emitted.length,
            occurredAt: new Date().toISOString(),
            ...input
          } as RuntimeEvent;
        },
        requestApproval: async () => ({ kind: "approved" })
      };
      const matrix = "# | A | B\n--- | --- | ---\n1 | a1 | b1\n".padEnd(400, "row\n");
      const ordered = new OrderedUpstreamEvents(context, "test-adapter");

      await ordered.enqueue(
        { type: "tool_execution_end", toolResult: { content: [{ type: "text", text: JSON.stringify({ matrix }) }] } },
        { nodeId: "node_1", type: "tool.finished", payload: { toolName: "normalized tool" } }
      );

      expect((await store.listByRun("run_ordered"))[0].name).toContain("normalized_tool-matrix");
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

  it("does not promote short non-JSON status text", async () => {
    const { dir, store } = await setupStore();
    try {
      const event = {
        type: "tool_execution_end",
        toolResult: {
          toolCallId: "c4",
          content: [{ type: "text", text: "Generated 4 cases" }]
        }
      };
      const out = await summarizeAndPromote(event, { runId: "run_test", artifactStore: store });
      expect(out).not.toHaveProperty("artifacts");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns the base summary unchanged when no artifactStore is provided", async () => {
    const matrix = "# Matrix\n\n| A | B |\n| --- | --- |\n| a1 | b1 |\n"
      .padEnd(500, "\n- verified row");
    const event = {
      type: "tool_execution_end",
      toolResult: {
        toolCallId: "c5",
        content: [{ type: "text", text: JSON.stringify({ matrix }) }]
      }
    };
    const out = await summarizeAndPromote(event, { runId: "run_test" });
    expect(out).not.toHaveProperty("artifacts");
    expect(out.resultText).toContain("matrix");
  });

  it.each(["read", "todo", "glob"])("does not promote long markdown emitted by the %s tool", async toolName => {
    const { dir, store } = await setupStore();
    try {
      const markdown = `# Internal ${toolName} state\n\n${"- diagnostic detail\n".repeat(30)}`;
      const out = await summarizeAndPromote({
        type: "tool_execution_end",
        toolCallId: `${toolName}-1`,
        toolName,
        result: {
          content: [{ type: "text", text: markdown }],
          isError: false
        }
      }, { runId: "run_internal", artifactStore: store, toolName });

      expect(out).not.toHaveProperty("artifacts");
      expect(await store.listByRun("run_internal")).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
