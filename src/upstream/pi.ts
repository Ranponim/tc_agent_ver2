import type { ApprovalDecision, EventInput, PipelineRuntime, RuntimeContext } from "../contracts.js";
import { RunCancelledError } from "../runtime.js";
import { StdioJsonlTransport, type UpstreamAdapterInfo, type UpstreamCommand, type UpstreamEvent, type UpstreamTransport } from "./transport.js";
import { summarizeUpstreamPayload } from "./summarize.js";
import { approvalRequestForDialog, dialogFromEvent, responseForDecision, type UpstreamDialog } from "./dialog.js";
import { OrderedUpstreamEvents } from "./ordered-events.js";
import { RunRejectedError } from "../runtime.js";

export interface PiRpcAdapterOptions {
  command?: string;
  args?: string[];
  spawnProcess?: typeof import("node:child_process").spawn;
  nodeIdPrefix?: string;
  inheritStderr?: boolean;
  env?: Record<string, string>;
  cwd?: string;
  initialMessage?: string;
  provider?: string;
  model?: string;
  transport?: UpstreamTransport;
}

const PI_TYPE_MAP: Readonly<Record<string, string>> = Object.freeze({
  agent_start: "pi.agent.started",
  agent_end: "pi.agent.finished",
  agent_settled: "pi.agent.settled",
  turn_start: "pi.turn.started",
  turn_end: "pi.turn.finished",
  message_start: "pi.message.started",
  message_update: "pi.message.updated",
  message_end: "pi.message.finished",
  bash_execution_update: "pi.bash.output",
  tool_execution_start: "pi.tool.started",
  tool_execution_update: "pi.tool.updated",
  tool_execution_end: "pi.tool.finished",
  queue_update: "pi.queue.updated",
  compaction_start: "pi.compaction.started",
  compaction_end: "pi.compaction.finished",
  auto_retry_start: "pi.retry.started",
  auto_retry_end: "pi.retry.finished",
  summarization_retry_scheduled: "pi.summarization.retry_scheduled",
  summarization_retry_attempt_start: "pi.summarization.retry_attempt_started",
  summarization_retry_finished: "pi.summarization.retry_finished",
  extension_error: "pi.extension.error",
  extension_ui_request: "pi.extension_ui.requested"
});

export function normalizePiEvent(event: UpstreamEvent, nodeIdPrefix: string): Omit<EventInput, "source" | "visibility"> | undefined {
  if (!event.type || event.type === "response") return undefined;
  if (event.type === "extension_ui_request") return normalizePiExtensionUi(event, nodeIdPrefix);
  const mapped = PI_TYPE_MAP[event.type];
  if (!mapped) return undefined;
  return {
    nodeId: `${nodeIdPrefix}_${event.type}`,
    type: mapped,
    payload: summarizeUpstreamPayload(event as Record<string, unknown>)
  };
}

function normalizePiExtensionUi(event: UpstreamEvent, nodeIdPrefix: string): Omit<EventInput, "source" | "visibility"> | undefined {
  const method = typeof event.method === "string" ? event.method : "unknown";
  const dialogMethods = new Set(["select", "confirm", "input", "editor"]);
  if (!dialogMethods.has(method)) {
    return {
      nodeId: `${nodeIdPrefix}_ui`,
      type: "pi.extension_ui.notice",
      payload: summarizePiEvent(event)
    };
  }
  return {
    nodeId: `${nodeIdPrefix}_ui_${method}`,
    type: "pi.extension_ui.requested",
    payload: {
      dialogId: typeof event.id === "string" ? event.id : undefined,
      method,
      title: typeof event.title === "string" ? event.title : null,
      message: typeof event.message === "string" ? event.message : null,
      options: Array.isArray(event.options) ? event.options.map(value => String(value)) : undefined,
      prefill: typeof event.prefill === "string" ? event.prefill : undefined,
      placeholder: typeof event.placeholder === "string" ? event.placeholder : undefined,
      timeoutMs: typeof event.timeout === "number" ? event.timeout : undefined
    }
  };
}

export class PiRpcAdapter implements PipelineRuntime {
  private externalTransport: UpstreamTransport | undefined;
  private readonly sessions = new Map<string, { transport: UpstreamTransport; dialog?: UpstreamDialog }>();
  private staticInfo: UpstreamAdapterInfo = {
    id: "pi-rpc",
    displayName: "pi (Mario Zechner / Earendil — RPC over stdio)",
    command: "pi",
    args: ["--mode", "rpc", "--no-session"]
  };

  public constructor(private readonly options: PiRpcAdapterOptions = {}) {
    this.externalTransport = options.transport;
  }

  public get info(): UpstreamAdapterInfo {
    return this.staticInfo;
  }

  public readonly control = {
    steer: async (runId: string, message: string): Promise<void> => {
      const session = this.sessions.get(runId);
      if (!session) throw new Error("pi RPC process is not running");
      session.transport.send({ id: `steer_${Date.now()}`, type: "steer", message } satisfies UpstreamCommand);
    },
    respondToApproval: async (runId: string, decision: ApprovalDecision): Promise<void> => {
      const session = this.sessions.get(runId);
      if (!session?.dialog) throw new Error("pi has no active approval dialog");
      session.transport.send(responseForDecision(session.dialog, decision));
    }
  };

  public async execute(context: RuntimeContext): Promise<void> {
    const args = [...(this.options.args ?? this.staticInfo.args)];
    if (this.options.provider && !args.includes("--provider")) args.push("--provider", this.options.provider);
    if (this.options.model && !args.includes("--model")) args.push("--model", this.options.model);
    const transport = this.externalTransport ?? new StdioJsonlTransport({
      command: this.options.command ?? this.staticInfo.command,
      args,
      spawnProcess: this.options.spawnProcess,
      inheritStderr: this.options.inheritStderr,
      env: this.options.env,
      cwd: this.options.cwd
    });

    const nodeIdPrefix = this.options.nodeIdPrefix ?? `${context.runId}_pi`;
    const session: { transport: UpstreamTransport; dialog?: UpstreamDialog } = { transport };
    this.sessions.set(context.runId, session);
    const ordered = new OrderedUpstreamEvents(context, "pi-rpc-adapter");
    let cancelCompletion: () => void = () => undefined;
    const completion = new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleOnce = (callback: () => void) => {
        if (settled) return;
        settled = true;
        callback();
      };
      cancelCompletion = () => settleOnce(() => reject(new RunCancelledError()));
      transport.onEvent(event => {
        const normalized = normalizePiEvent(event, nodeIdPrefix);
        const dialog = event.type === "extension_ui_request" ? dialogFromEvent(event) : undefined;
        const task = ordered.enqueue(event, normalized, dialog ? async () => {
          session.dialog = dialog;
          const decision = await context.requestApproval(approvalRequestForDialog(dialog));
          session.dialog = undefined;
          if (decision.kind === "cancelled") throw new RunCancelledError();
          if (decision.kind === "rejected") throw new RunRejectedError(decision.reason);
        } : undefined);
        void task.catch(error => settleOnce(() => reject(error)));
        if (event.type === "agent_settled" || event.type === "agent_end") {
          settleOnce(resolve);
        }
      });
      transport.onParseError(({ error }) => settleOnce(() => reject(error)));
      transport.onExit(({ code }) => {
        if (settled) return;
        if (code === 0 || code === null) settleOnce(resolve);
        else settleOnce(() => reject(new Error(`pi exited with code ${code ?? "unknown"}`)));
      });
    });

    const onAbort = () => {
      cancelCompletion();
      try {
        transport.send({ id: `abort_${Date.now()}`, type: "abort" } satisfies UpstreamCommand);
      } catch {
        /* ignore */
      }
      void transport.close();
    };
    context.signal.addEventListener("abort", onAbort, { once: true });

    if (context.signal.aborted) {
      onAbort();
    } else {
      transport.send({
        id: `prompt_${Date.now()}`,
        type: "prompt",
        message: context.prompt ?? this.options.initialMessage ?? "Execute the configured skill pipeline and stream structured events."
      } satisfies UpstreamCommand);
    }

    try {
      await completion;
      await ordered.drain();
      if (context.signal.aborted) throw new RunCancelledError();
    } finally {
      context.signal.removeEventListener("abort", onAbort);
      this.sessions.delete(context.runId);
      await transport.close();
    }
  }

  public async steer(message: string): Promise<void> {
    const runId = this.sessions.keys().next().value as string | undefined;
    if (!runId) throw new Error("pi RPC process is not running");
    await this.control.steer(runId, message);
  }

  public async followUp(message: string): Promise<void> {
    if (!this.externalTransport) throw new Error("pi RPC process is not running");
    this.externalTransport.send({ id: `followup_${Date.now()}`, type: "follow_up", message } satisfies UpstreamCommand);
  }

  public async respondToExtensionUi(dialogId: string, decision: { value?: string; confirmed?: boolean; cancelled?: boolean }): Promise<void> {
    if (!this.externalTransport) throw new Error("pi RPC process is not running");
    this.externalTransport.send({ id: dialogId, type: "extension_ui_response", ...decision } satisfies UpstreamCommand);
  }

  public send(command: UpstreamCommand): void {
    if (!this.externalTransport) throw new Error("pi RPC adapter requires an active execute() to access send()");
    this.externalTransport.send(command);
  }
}

function summarizePiEvent(event: UpstreamEvent): Record<string, unknown> {
  return summarizeUpstreamPayload(event as Record<string, unknown>);
}
