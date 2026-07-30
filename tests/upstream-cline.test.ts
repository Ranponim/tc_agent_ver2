import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { EventInput, RuntimeContext, RuntimeEvent } from "../src/contracts.js";
import { RunCancelledError } from "../src/runtime.js";
import { ClineCliAdapter, normalizeClineEvent } from "../src/upstream/cline.js";
import { InMemoryTransport } from "../src/upstream/transport.js";

type WritableFakeChild = ChildProcess & { stdout: PassThrough };

function createContext(
  signal: AbortSignal = new AbortController().signal,
  emit: (input: EventInput) => Promise<RuntimeEvent> = async input => ({
    schemaVersion: 1,
    eventId: "event_1",
    runId: "run_cline",
    sequence: 1,
    occurredAt: new Date().toISOString(),
    ...input
  })
): RuntimeContext {
  return {
    runId: "run_cline",
    inputPath: "/tmp/input.md",
    prompt: "Review the repository",
    signal,
    emit,
    requestApproval: async () => ({ kind: "approved" })
  };
}

function createSpawnStub() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn()
  }) as unknown as WritableFakeChild;
  child.stdin?.once("finish", () => finishSpawnedChild(child));
  return {
    child,
    spawnProcess: vi.fn(() => child) as unknown as typeof spawn
  };
}

function finishSpawnedChild(
  child: WritableFakeChild,
  code: number | null = 0,
  signal: NodeJS.Signals | null = null
): void {
  child.emit("exit", code, signal);
  child.stdout.end();
  child.emit("close", code, signal);
}

function createSpawnErrorStub() {
  const child = Object.assign(new EventEmitter(), {
    stdin: null,
    stdout: null,
    stderr: null,
    kill: vi.fn()
  }) as unknown as ChildProcess;
  const spawnProcess = vi.fn(() => {
    setImmediate(() => child.emit("error", new Error("spawn ENOENT")));
    return child;
  }) as unknown as typeof spawn;
  return { spawnProcess };
}

async function nextTurn(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve));
}

describe("normalizeClineEvent", () => {
  it.each([
    {
      name: "reasoning delta",
      event: {
        type: "agent_event",
        event: {
          type: "content_start",
          contentType: "reasoning",
          reasoning: "private chain of thought",
          accumulated: "private chain of thought"
        }
      },
      type: "cline.thinking.delta",
      payload: { reasoning: "[redacted]" }
    },
    {
      name: "reasoning end",
      event: {
        type: "agent_event",
        event: {
          type: "content_end",
          contentType: "reasoning",
          reasoning: "private completed thought"
        }
      },
      type: "cline.thinking.finished",
      payload: { reasoning: "[redacted]" }
    },
    {
      name: "message delta",
      event: {
        type: "agent_event",
        event: {
          type: "content_start",
          contentType: "text",
          text: "안녕",
          accumulated: "안녕"
        }
      },
      type: "cline.message.delta",
      payload: { delta: "안녕", accumulated: "안녕" }
    },
    {
      name: "message end",
      event: {
        type: "agent_event",
        event: {
          type: "content_end",
          contentType: "text",
          text: "안녕하세요"
        }
      },
      type: "cline.message.finished",
      payload: { content: "안녕하세요" }
    },
    {
      name: "tool start",
      event: {
        type: "agent_event",
        event: {
          type: "content_start",
          contentType: "tool",
          toolName: "read_file",
          input: { path: "README.md" }
        }
      },
      type: "cline.tool.started",
      payload: { toolName: "read_file", input: { path: "README.md" } }
    },
    {
      name: "tool end",
      event: {
        type: "agent_event",
        event: {
          type: "content_end",
          contentType: "tool",
          output: "file contents",
          durationMs: 41
        }
      },
      type: "cline.tool.finished",
      payload: { output: "file contents", durationMs: 41 }
    },
    {
      name: "usage",
      event: {
        type: "agent_event",
        event: {
          type: "usage",
          usage: { inputTokens: 12, outputTokens: 8, nested: { secret: "drop" } }
        }
      },
      type: "cline.usage",
      payload: { usage: { inputTokens: 12, outputTokens: 8 } }
    },
    {
      name: "done",
      event: { type: "agent_event", event: { type: "done" } },
      type: "cline.agent.done",
      payload: {}
    },
    {
      name: "lifecycle start",
      event: { type: "hook_event", event: { type: "agent_start" } },
      type: "cline.agent.started",
      payload: {}
    },
    {
      name: "lifecycle end",
      event: { type: "hook_event", event: { type: "agent_end" } },
      type: "cline.agent.finished",
      payload: {}
    },
    {
      name: "run result",
      event: {
        type: "run_result",
        text: "Repository review complete",
        finishReason: "completed",
        usage: { inputTokens: 20, outputTokens: 10, raw: { secret: "drop" } }
      },
      type: "cline.run.finished",
      payload: {
        text: "Repository review complete",
        finishReason: "completed",
        usage: { inputTokens: 20, outputTokens: 10 }
      }
    }
  ])("normalizes $name without copying unknown raw fields", ({ event, type, payload }) => {
    const normalized = normalizeClineEvent(event, "node_cline");

    expect(normalized).toMatchObject({ type, payload });
    expect(JSON.stringify(normalized)).not.toContain("secret");
    expect(JSON.stringify(normalized)).not.toContain("private chain of thought");
    expect(JSON.stringify(normalized)).not.toContain("private completed thought");
  });

  it("ignores unknown outer and nested event discriminators", () => {
    expect(normalizeClineEvent({ type: "diagnostic", raw: "do not copy" }, "node")).toBeUndefined();
    expect(normalizeClineEvent({ type: "agent_event", event: { type: "unknown" } }, "node")).toBeUndefined();
    expect(normalizeClineEvent({
      type: "agent_event",
      event: { type: "content_start", contentType: "image", data: "raw" }
    }, "node")).toBeUndefined();
    expect(normalizeClineEvent({ type: "hook_event", event: { type: "unknown" } }, "node")).toBeUndefined();
  });

  it("recursively redacts secret-bearing tool input while retaining its safe shape", () => {
    const normalized = normalizeClineEvent({
      type: "agent_event",
      event: {
        type: "content_start",
        contentType: "tool",
        toolName: "deploy",
        input: {
          path: "release.json",
          auth: {
            apiKey: "api-secret-value",
            access_token: "token-secret-value",
            nested: { clientSecret: "client-secret-value", region: "ap-northeast-2" }
          },
          env: {
            OPENAI_API_KEY: "environment-secret-value",
            SAFE_MODE: "true"
          },
          steps: [{ password: "password-secret-value", name: "publish" }]
        }
      }
    }, "node");

    expect(normalized?.payload).toEqual({
      toolName: "deploy",
      input: {
        path: "release.json",
        auth: {
          apiKey: "[redacted]",
          access_token: "[redacted]",
          nested: { clientSecret: "[redacted]", region: "ap-northeast-2" }
        },
        env: "[redacted]",
        steps: [{ password: "[redacted]", name: "publish" }]
      }
    });
    expect(JSON.stringify(normalized)).not.toMatch(
      /api-secret-value|token-secret-value|client-secret-value|environment-secret-value|password-secret-value/
    );
  });

  it("redacts credential patterns in message, tool, result, and nested string fields", () => {
    const bearer = "Bearer review-token-123456789";
    const apiKey = "sk-review-secret-123456789";
    const cases = [
      normalizeClineEvent({
        type: "agent_event",
        event: {
          type: "content_start",
          contentType: "text",
          text: ` before ${bearer}\n${apiKey} after `,
          accumulated: ` before ${bearer}\n${apiKey} after `
        }
      }, "node"),
      normalizeClineEvent({
        type: "agent_event",
        event: {
          type: "content_end",
          contentType: "tool",
          output: {
            stdout: `result=${bearer}`,
            nested: [`OPENAI_API_KEY=${apiKey}`, { note: `token: ${apiKey}` }]
          }
        }
      }, "node"),
      normalizeClineEvent({
        type: "run_result",
        text: `done with ${bearer} and ${apiKey}`,
        finishReason: "completed"
      }, "node")
    ];

    const serialized = JSON.stringify(cases);
    expect(serialized).not.toContain("review-token-123456789");
    expect(serialized).not.toContain("sk-review-secret-123456789");
    expect(cases[0]?.payload).toEqual({
      delta: " before Bearer [redacted]\n[redacted] after ",
      accumulated: " before Bearer [redacted]\n[redacted] after "
    });
    expect(cases[1]?.payload).toEqual({
      output: {
        stdout: "result=Bearer [redacted]",
        nested: ["OPENAI_API_KEY=[redacted]", { note: "token: [redacted]" }]
      }
    });
    expect(cases[2]?.payload).toEqual({
      text: "done with Bearer [redacted] and [redacted]",
      finishReason: "completed"
    });
  });
});

describe("ClineCliAdapter", () => {
  it("spawns with a least-privilege environment and redacts excluded environment canaries", async () => {
    const { child, spawnProcess } = createSpawnStub();
    const previousServerSecret = process.env.TC_SERVER_SECRET;
    const previousOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.TC_SERVER_SECRET = "server-canary-123456789";
    process.env.OPENAI_API_KEY = "sk-server-secret-123456789";
    const emitted: EventInput[] = [];
    try {
      const context = createContext(undefined, async input => {
        emitted.push(input);
        return {
          schemaVersion: 1,
          eventId: `event_${emitted.length}`,
          runId: "run_cline",
          sequence: emitted.length,
          occurredAt: new Date().toISOString(),
          ...input
        };
      });
      const execution = new ClineCliAdapter({
        spawnProcess,
        env: {
          CLINE_ADAPTER_SECRET: "adapter-canary-123456789",
          CLINE_SAFE_FLAG: "enabled"
        }
      }).execute(context);

      const childEnv = vi.mocked(spawnProcess).mock.calls[0]?.[2]?.env;
      expect(childEnv).toMatchObject({
        CLINE_ADAPTER_SECRET: "adapter-canary-123456789",
        CLINE_SAFE_FLAG: "enabled"
      });
      if (process.env.PATH !== undefined) {
        expect(Object.values(childEnv ?? {})).toContain(process.env.PATH);
      }
      expect(childEnv).not.toHaveProperty("TC_SERVER_SECRET");
      expect(childEnv).not.toHaveProperty("OPENAI_API_KEY");

      child.stdout.write(`${JSON.stringify({
        type: "agent_event",
        event: {
          type: "content_start",
          contentType: "text",
          text: " server-canary-123456789 adapter-canary-123456789 ",
          accumulated: " server-canary-123456789 adapter-canary-123456789 "
        }
      })}\n`);
      child.stdout.write(`${JSON.stringify({
        type: "run_result",
        text: "server-canary-123456789 adapter-canary-123456789",
        finishReason: "completed"
      })}\n`);
      finishSpawnedChild(child);
      await execution;

      expect(JSON.stringify(emitted)).not.toMatch(/server-canary-123456789|adapter-canary-123456789/);
      expect(emitted.find(event => event.type === "cline.message.delta")?.payload).toEqual({
        delta: " [redacted] [redacted] ",
        accumulated: " [redacted] [redacted] "
      });
      expect(emitted.find(event => event.type === "cline.run.finished")?.payload).toEqual({
        text: "[redacted] [redacted]",
        finishReason: "completed"
      });
    } finally {
      if (previousServerSecret === undefined) delete process.env.TC_SERVER_SECRET;
      else process.env.TC_SERVER_SECRET = previousServerSecret;
      if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previousOpenAiKey;
    }
  });

  it("does not resolve on done or run_result and resolves only after clean EOF", async () => {
    const transport = new InMemoryTransport();
    const adapter = new ClineCliAdapter({ transport });
    let settled = false;
    const execution = adapter.execute(createContext()).finally(() => {
      settled = true;
    });

    transport.emit({ type: "agent_event", event: { type: "done" } });
    await nextTurn();
    expect(settled).toBe(false);

    transport.emit({ type: "run_result", text: "complete", finishReason: "completed" });
    await nextTurn();
    expect(settled).toBe(false);

    transport.emitExit(0);
    await execution;
    expect(settled).toBe(true);
    expect(transport.sends).toEqual([]);
  });

  it("rejects a non-completed run result", async () => {
    const transport = new InMemoryTransport();
    const execution = new ClineCliAdapter({ transport }).execute(createContext());

    transport.emit({ type: "run_result", text: "partial", finishReason: "timeout" });

    await expect(execution).rejects.toThrow(/finish reason.*timeout/i);
  });

  it("rejects exit before run_result even when the exit code is zero", async () => {
    const transport = new InMemoryTransport();
    const execution = new ClineCliAdapter({ transport }).execute(createContext());

    transport.emitExit(0);

    await expect(execution).rejects.toThrow(/before run_result.*code 0/i);
  });

  it("retains a fatal parse error that arrives after a completed run_result", async () => {
    const transport = new InMemoryTransport();
    const execution = new ClineCliAdapter({ transport }).execute(createContext());

    transport.emit({ type: "run_result", text: "complete", finishReason: "completed" });
    transport.emitParseError("{malformed", new SyntaxError("Unexpected end of JSON input"));
    transport.emitExit(0);

    await expect(execution).rejects.toThrow(/Unexpected end of JSON input/);
  });

  it("rejects malformed unterminated trailing JSON flushed at stdio close", async () => {
    const { child, spawnProcess } = createSpawnStub();
    const execution = new ClineCliAdapter({ spawnProcess }).execute(createContext());

    child.stdout.write(`${JSON.stringify({
      type: "run_result",
      text: "complete",
      finishReason: "completed"
    })}\n{"unterminated"`);
    finishSpawnedChild(child);

    await expect(execution).rejects.toThrow();
  });

  it.each([
    { name: "complete line", malformed: '{"malformed":}\n' },
    { name: "partial trailing data", malformed: '{"malformed"' }
  ])("rejects malformed $name that arrives after process exit but before EOF", async ({ malformed }) => {
    const { child, spawnProcess } = createSpawnStub();
    const execution = new ClineCliAdapter({ spawnProcess }).execute(createContext());

    child.stdout.write(`${JSON.stringify({
      type: "run_result",
      text: "complete",
      finishReason: "completed"
    })}\n`);
    child.emit("exit", 0, null);
    child.stdout.write(malformed);
    child.stdout.end();
    child.emit("close", 0, null);

    await expect(execution).rejects.toThrow();
  });

  it("kills with SIGTERM and rejects with RunCancelledError on abort", async () => {
    const transport = new InMemoryTransport();
    const controller = new AbortController();
    const execution = new ClineCliAdapter({ transport }).execute(createContext(controller.signal));

    controller.abort();

    await expect(execution).rejects.toBeInstanceOf(RunCancelledError);
    expect(transport.kills).toEqual(["SIGTERM"]);
    expect(transport.sends).toEqual([]);
  });

  it("preserves cancellation when kill synchronously emits process exit", async () => {
    class SynchronousExitTransport extends InMemoryTransport {
      public override kill(signal: NodeJS.Signals = "SIGTERM"): void {
        super.kill(signal);
        this.emitExit(null, signal);
      }
    }
    const transport = new SynchronousExitTransport();
    const controller = new AbortController();
    const execution = new ClineCliAdapter({ transport }).execute(createContext(controller.signal));

    controller.abort();

    await expect(execution).rejects.toBeInstanceOf(RunCancelledError);
    expect(transport.kills).toEqual(["SIGTERM"]);
  });

  it("drains queued normalized events before resolving", async () => {
    const transport = new InMemoryTransport();
    let releaseFirstEmit: (() => void) | undefined;
    const firstEmitGate = new Promise<void>(resolve => {
      releaseFirstEmit = resolve;
    });
    const emitted: EventInput[] = [];
    const emit = async (input: EventInput): Promise<RuntimeEvent> => {
      if (input.type === "cline.message.delta") await firstEmitGate;
      emitted.push(input);
      return {
        schemaVersion: 1,
        eventId: `event_${emitted.length}`,
        runId: "run_cline",
        sequence: emitted.length,
        occurredAt: new Date().toISOString(),
        ...input
      };
    };
    let settled = false;
    const execution = new ClineCliAdapter({ transport }).execute(createContext(undefined, emit)).finally(() => {
      settled = true;
    });

    transport.emit({
      type: "agent_event",
      event: { type: "content_start", contentType: "text", text: "안녕", accumulated: "안녕" }
    });
    transport.emit({ type: "run_result", text: "complete", finishReason: "completed" });
    transport.emitExit(0);
    await nextTurn();
    expect(settled).toBe(false);

    releaseFirstEmit?.();
    await execution;
    expect(emitted.map(event => event.type)).toEqual([
      "cline.message.delta",
      "cline.run.finished"
    ]);
  });

  it("persists exact long Unicode content and sanitized structured tool payloads", async () => {
    const transport = new InMemoryTransport();
    const emitted: EventInput[] = [];
    const longDelta = `첫 줄 😀\n${"가나다라마바사😀".repeat(90)}\nlast line`;
    const longAccumulated = `prefix\n${longDelta}\n${"終😀".repeat(180)}`;
    const longResult = `결과 😀\n${"완료".repeat(320)}\nend`;
    const context = createContext(undefined, async input => {
      emitted.push(input);
      return {
        schemaVersion: 1,
        eventId: `event_${emitted.length}`,
        runId: "run_cline",
        sequence: emitted.length,
        occurredAt: new Date().toISOString(),
        ...input
      };
    });
    const execution = new ClineCliAdapter({ transport }).execute(context);

    transport.emit({
      type: "agent_event",
      event: {
        type: "content_start",
        contentType: "text",
        text: longDelta,
        accumulated: longAccumulated
      }
    });
    transport.emit({
      type: "agent_event",
      event: { type: "content_end", contentType: "text", text: longAccumulated }
    });
    transport.emit({
      type: "agent_event",
      event: {
        type: "content_start",
        contentType: "tool",
        toolName: "write_report",
        input: {
          path: "보고서😀.md",
          options: { format: "markdown", apiKey: "tool-api-key" },
          lines: ["첫 줄", "둘째 줄 😀"]
        }
      }
    });
    transport.emit({
      type: "agent_event",
      event: {
        type: "content_end",
        contentType: "tool",
        output: {
          stdout: longResult,
          metadata: { encoding: "utf-8", token: "tool-output-token" }
        },
        durationMs: 91
      }
    });
    transport.emit({
      type: "run_result",
      text: longResult,
      finishReason: "completed",
      usage: { inputTokens: 50, outputTokens: 25 }
    });
    transport.emitExit(0);
    await execution;

    const payloadByType = Object.fromEntries(emitted.map(event => [event.type, event.payload]));
    expect(payloadByType["cline.message.delta"]).toEqual({
      delta: longDelta,
      accumulated: longAccumulated
    });
    expect(payloadByType["cline.message.finished"]).toEqual({ content: longAccumulated });
    expect(payloadByType["cline.tool.started"]).toEqual({
      toolName: "write_report",
      input: {
        path: "보고서😀.md",
        options: { format: "markdown", apiKey: "[redacted]" },
        lines: ["첫 줄", "둘째 줄 😀"]
      }
    });
    expect(payloadByType["cline.tool.finished"]).toEqual({
      output: {
        stdout: longResult,
        metadata: { encoding: "utf-8", token: "[redacted]" }
      },
      durationMs: 91
    });
    expect(payloadByType["cline.run.finished"]).toEqual({
      text: longResult,
      finishReason: "completed",
      usage: { inputTokens: 50, outputTokens: 25 }
    });
    expect(JSON.stringify(emitted)).not.toContain("tool-api-key");
    expect(JSON.stringify(emitted)).not.toContain("tool-output-token");
  });

  it("spawns each run with JSON, auto-approval, timeout, cwd, and the prompt", async () => {
    const { child, spawnProcess } = createSpawnStub();
    const adapter = new ClineCliAdapter({
      command: "cline",
      cwd: "/workspace",
      spawnProcess
    });
    const execution = adapter.execute(createContext());

    child.stdout.write(`${JSON.stringify({
      type: "run_result",
      text: "complete",
      finishReason: "completed"
    })}\n`);
    finishSpawnedChild(child);
    await execution;

    expect(spawnProcess).toHaveBeenCalledWith(
      "cline",
      ["--json", "--yolo", "--timeout", "600", "--cwd", "/workspace", "Review the repository"],
      expect.objectContaining({ cwd: "/workspace" })
    );
  });

  it("keeps shell metacharacters inside one prompt argument without enabling a shell", async () => {
    const { child, spawnProcess } = createSpawnStub();
    const context = createContext();
    context.prompt = "Review & echo INJECTED | type secrets > stolen.txt %PATH% \"quoted\"";
    const execution = new ClineCliAdapter({ spawnProcess }).execute(context);

    child.stdout.write(`${JSON.stringify({
      type: "run_result",
      text: "complete",
      finishReason: "completed"
    })}\n`);
    finishSpawnedChild(child);
    await execution;

    expect(spawnProcess).toHaveBeenCalledWith(
      "cline",
      [
        "--json",
        "--yolo",
        "--timeout",
        "600",
        "Review & echo INJECTED | type secrets > stolen.txt %PATH% \"quoted\""
      ],
      expect.objectContaining({ shell: false })
    );
  });

  it.skipIf(process.platform !== "win32")(
    "launches a standard Windows npm shim safely and preserves the prompt as one argument",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "cline-npm-shim-"));
      const binDir = join(root, "bin");
      const entryDir = join(root, "node_modules", "@company", "cline", "bin");
      const markerPath = join(root, "injected.txt");
      const prompt = `Review safely & echo INJECTED > "${markerPath}" | type secrets %PATH% "quoted"`;
      try {
        await mkdir(binDir, { recursive: true });
        await mkdir(entryDir, { recursive: true });
        await writeFile(join(entryDir, "cli.cjs"), [
          "const prompt = process.argv.at(-1);",
          "process.stdout.write(JSON.stringify({",
          "  type: 'run_result',",
          "  text: prompt,",
          "  finishReason: 'completed'",
          "}) + '\\n');"
        ].join("\n"));
        await writeFile(join(binDir, "cline.cmd"), [
          "@ECHO off",
          "GOTO start",
          ":find_dp0",
          "SET dp0=%~dp0",
          "EXIT /b",
          ":start",
          "SETLOCAL",
          "CALL :find_dp0",
          "IF EXIST \"%dp0%\\node.exe\" (",
          "  SET \"_prog=%dp0%\\node.exe\"",
          ") ELSE (",
          "  SET \"_prog=node\"",
          ")",
          "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\..\\node_modules\\@company\\cline\\bin\\cli.cjs\" %*"
        ].join("\r\n"));
        const emitted: EventInput[] = [];
        const context = createContext(undefined, async input => {
          emitted.push(input);
          return {
            schemaVersion: 1,
            eventId: `event_${emitted.length}`,
            runId: "run_cline",
            sequence: emitted.length,
            occurredAt: new Date().toISOString(),
            ...input
          };
        });
        context.prompt = prompt;

        await new ClineCliAdapter({
          env: { PATH: `${binDir};${process.env.PATH ?? ""}` }
        }).execute(context);

        expect(emitted.find(event => event.type === "cline.run.finished")?.payload).toMatchObject({
          text: prompt,
          finishReason: "completed"
        });
        await expect(access(markerPath)).rejects.toThrow();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it("rejects when the Cline process cannot be spawned", async () => {
    const { spawnProcess } = createSpawnErrorStub();

    await expect(new ClineCliAdapter({
      command: "Z:\\missing\\cline.exe",
      spawnProcess
    }).execute(createContext())).rejects.toThrow("spawn ENOENT");
  });
});
