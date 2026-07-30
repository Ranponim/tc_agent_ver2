import type { EventInput, PipelineRuntime, RuntimeContext } from "../contracts.js";
import { RunCancelledError } from "../runtime.js";
import { OrderedUpstreamEvents } from "./ordered-events.js";
import { summarizeUpstreamPayload } from "./summarize.js";
import {
  StdioJsonlTransport,
  type UpstreamAdapterInfo,
  type UpstreamEvent,
  type UpstreamTransport
} from "./transport.js";

type NormalizedClineEvent = Omit<EventInput, "source" | "visibility">;

export interface ClineCliAdapterOptions {
  command?: string;
  args?: string[];
  spawnProcess?: typeof import("node:child_process").spawn;
  nodeIdPrefix?: string;
  inheritStderr?: boolean;
  env?: Record<string, string>;
  cwd?: string;
  initialMessage?: string;
  transport?: UpstreamTransport;
}

export function normalizeClineEvent(
  event: UpstreamEvent,
  nodeIdPrefix: string
): NormalizedClineEvent | undefined {
  if (event.type === "run_result") {
    return {
      nodeId: `${nodeIdPrefix}_run`,
      type: "cline.run.finished",
      payload: compact({
        text: stringValue(event.text),
        finishReason: stringValue(event.finishReason),
        usage: summarizeUsage(event.usage)
      })
    };
  }

  const nested = recordValue(event.event);
  if (!nested) return undefined;

  if (event.type === "hook_event") {
    if (nested.type === "agent_start") {
      return { nodeId: `${nodeIdPrefix}_agent`, type: "cline.agent.started", payload: {} };
    }
    if (nested.type === "agent_end") {
      return { nodeId: `${nodeIdPrefix}_agent`, type: "cline.agent.finished", payload: {} };
    }
    return undefined;
  }

  if (event.type !== "agent_event") return undefined;
  if (nested.type === "usage") {
    return {
      nodeId: `${nodeIdPrefix}_usage`,
      type: "cline.usage",
      payload: compact({ usage: summarizeUsage(nested.usage) })
    };
  }
  if (nested.type === "done") {
    return { nodeId: `${nodeIdPrefix}_agent`, type: "cline.agent.done", payload: {} };
  }
  if (nested.type !== "content_start" && nested.type !== "content_end") return undefined;

  const isStart = nested.type === "content_start";
  switch (nested.contentType) {
    case "reasoning":
      return {
        nodeId: `${nodeIdPrefix}_thinking`,
        type: isStart ? "cline.thinking.delta" : "cline.thinking.finished",
        payload: summarizeUpstreamPayload({
          type: isStart ? "reasoning_delta" : "reasoning_end",
          ...(isStart
            ? { delta: nested.reasoning, accumulated: nested.accumulated }
            : { content: nested.reasoning })
        })
      };
    case "text":
      return {
        nodeId: `${nodeIdPrefix}_message`,
        type: isStart ? "cline.message.delta" : "cline.message.finished",
        payload: isStart
          ? compact({ delta: stringValue(nested.text), accumulated: stringValue(nested.accumulated) })
          : compact({ content: stringValue(nested.text) })
      };
    case "tool":
      return {
        nodeId: `${nodeIdPrefix}_tool`,
        type: isStart ? "cline.tool.started" : "cline.tool.finished",
        payload: isStart
          ? compact({ toolName: stringValue(nested.toolName), input: nested.input })
          : compact({ output: nested.output, durationMs: numberValue(nested.durationMs) })
      };
    default:
      return undefined;
  }
}

export class ClineCliAdapter implements PipelineRuntime {
  private readonly staticInfo: UpstreamAdapterInfo = {
    id: "cline-cli",
    displayName: "Cline CLI (one-shot JSONL)",
    command: "cline",
    args: ["--json", "--yolo", "--timeout", "600"]
  };

  public constructor(private readonly options: ClineCliAdapterOptions = {}) {}

  public get info(): UpstreamAdapterInfo {
    return this.staticInfo;
  }

  public async execute(context: RuntimeContext): Promise<void> {
    const prompt = context.prompt
      ?? this.options.initialMessage
      ?? "Execute the configured company skill pipeline and emit a final result.";
    const args = [...(this.options.args ?? this.staticInfo.args)];
    if (this.options.cwd !== undefined) args.push("--cwd", this.options.cwd);
    args.push(prompt);

    const transport = this.options.transport ?? new StdioJsonlTransport({
      command: this.options.command ?? this.staticInfo.command,
      args,
      spawnProcess: this.options.spawnProcess,
      inheritStderr: this.options.inheritStderr,
      env: this.options.env,
      cwd: this.options.cwd,
      shell: false
    });
    const nodeIdPrefix = this.options.nodeIdPrefix ?? `${context.runId}_cline`;
    const ordered = new OrderedUpstreamEvents(context, "cline-cli-adapter");

    type Outcome = { ok: true } | { ok: false; error: Error };
    let settle: ((outcome: Outcome) => void) | undefined;
    let settled = false;
    const completion = new Promise<Outcome>(resolve => {
      settle = outcome => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
    });
    const settleOnce = (outcome: Outcome): void => settle?.(outcome);

    const unsubscribeEvent = transport.onEvent(event => {
      const normalized = normalizeClineEvent(event, nodeIdPrefix);
      if (normalized) {
        const queued = ordered.enqueue(queueSafeEvent(normalized), normalized);
        void queued.catch(error => settleOnce({ ok: false, error: asError(error) }));
      }
      if (event.type !== "run_result") return;
      if (event.finishReason === "completed") {
        settleOnce({ ok: true });
      } else {
        settleOnce({
          ok: false,
          error: new Error(`Cline run failed with finish reason '${stringValue(event.finishReason) ?? "unknown"}'`)
        });
      }
    });
    const unsubscribeParseError = transport.onParseError(({ error }) => {
      settleOnce({ ok: false, error });
    });
    const unsubscribeExit = transport.onExit(({ code, signal }) => {
      settleOnce({
        ok: false,
        error: new Error(
          `Cline exited before run_result with code ${code ?? "unknown"}${signal ? ` (${signal})` : ""}`
        )
      });
    });
    const onAbort = () => {
      settleOnce({ ok: false, error: new RunCancelledError() });
      transport.kill("SIGTERM");
    };
    context.signal.addEventListener("abort", onAbort, { once: true });
    if (context.signal.aborted) onAbort();

    try {
      const outcome = await completion;
      await ordered.drain();
      if (!outcome.ok) throw outcome.error;
      if (context.signal.aborted) throw new RunCancelledError();
    } finally {
      context.signal.removeEventListener("abort", onAbort);
      unsubscribeEvent();
      unsubscribeParseError();
      unsubscribeExit();
      await transport.close();
    }
  }
}

function queueSafeEvent(normalized: NormalizedClineEvent): UpstreamEvent {
  const payload = recordValue(normalized.payload) ?? {};
  if (payload.reasoning === "[redacted]") {
    return { type: "reasoning_redacted" };
  }
  if (normalized.type === "cline.tool.started" && recordValue(payload.input)) {
    return { type: normalized.type, ...payload, input: JSON.stringify(payload.input) };
  }
  return { type: normalized.type, ...payload };
}

function summarizeUsage(value: unknown): Record<string, unknown> | undefined {
  const usage = recordValue(value);
  if (!usage) return undefined;
  const summarized = summarizeUpstreamPayload({ type: "usage", usage });
  return recordValue(summarized.usage) ?? {};
}

function compact(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
