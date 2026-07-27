import type { ApprovalDecision, EventInput, PipelineRuntime, RuntimeContext } from "../contracts.js";
import { RunCancelledError } from "../runtime.js";
import { StdioJsonlTransport, type UpstreamAdapterInfo, type UpstreamCommand, type UpstreamEvent, type UpstreamTransport } from "./transport.js";
import { summarizeUpstreamPayload } from "./summarize.js";
import { approvalRequestForDialog, dialogFromEvent, responseForDecision, type UpstreamDialog } from "./dialog.js";
import { OrderedUpstreamEvents } from "./ordered-events.js";
import { RunRejectedError } from "../runtime.js";

export function normalizeOmpEvent(event: UpstreamEvent, nodeId: string): Omit<EventInput, "source" | "visibility"> | undefined {
  if (event.type === "response") return undefined;
  const nativeSkill = nativeSkillEvent(event, nodeId);
  if (nativeSkill) return nativeSkill;
  if (event.type === "extension_ui_request" && !dialogFromEvent(event)) {
    return { nodeId, type: "omp.extension_ui.notice", payload: summarizeOmpEvent(event) };
  }
  const typeMap: Record<string, string> = {
    agent_start: "omp.agent.started",
    agent_end: "omp.agent.finished",
    message_update: "omp.message.updated",
    tool_execution_start: "omp.tool.started",
    tool_execution_update: "omp.tool.updated",
    tool_execution_end: "omp.tool.finished",
    extension_ui_request: "omp.extension_ui.requested"
  };
  const explicit = event.type ? typeMap[event.type] : undefined;
  if (!explicit) return undefined;
  return { nodeId, type: explicit, payload: summarizeOmpEvent(event) };
}

type NormalizedOmpEvent = Omit<EventInput, "source" | "visibility">;

function nativeSkillEvent(event: UpstreamEvent, nodeId: string): NormalizedOmpEvent | undefined {
  if (event.type !== "message_start" && event.type !== "message_end") return undefined;
  const message = asRecord(event.message);
  if (message?.customType !== "skill-prompt") return undefined;
  const details = asRecord(message.details);
  const name = typeof details?.name === "string" ? details.name : "unknown";
  const payload: Record<string, unknown> = { name, provenance: "native" };
  for (const field of ["path", "args", "lineCount"] as const) {
    if (typeof details?.[field] === "string" || typeof details?.[field] === "number") payload[field] = details[field];
  }
  return {
    nodeId: `${nodeId}_skill_${safeNodeSegment(name)}`,
    type: event.type === "message_start" ? "omp.skill.started" : "omp.skill.finished",
    payload
  };
}

class OmpSkillTracker {
  private readonly active = new Map<string, { name: string; uri: string; nodeId: string }>();

  public observe(event: UpstreamEvent, nodeIdPrefix: string): NormalizedOmpEvent[] {
    const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
    if (event.type === "tool_execution_start" && toolCallId && event.toolName === "read") {
      const args = asRecord(event.args);
      const uri = typeof args?.path === "string" ? args.path : typeof event.path === "string" ? event.path : undefined;
      if (!uri?.startsWith("skill://")) return [];
      const name = uri.slice("skill://".length).split(/[/?#]/, 1)[0] || "unknown";
      const skill = { name, uri, nodeId: `${nodeIdPrefix}_skill_${safeNodeSegment(name)}` };
      this.active.set(toolCallId, skill);
      return [{ nodeId: skill.nodeId, type: "omp.skill.started", payload: { name, uri, toolCallId, provenance: "skill-read" } }];
    }
    if (event.type === "tool_execution_end" && toolCallId) {
      const skill = this.active.get(toolCallId);
      if (!skill) return [];
      this.active.delete(toolCallId);
      return [{
        nodeId: skill.nodeId,
        type: "omp.skill.finished",
        payload: { name: skill.name, uri: skill.uri, toolCallId, isError: event.isError === true, provenance: "skill-read" }
      }];
    }
    return [];
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function safeNodeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "_");
}

export interface OmpRpcAdapterOptions {
  command?: string;
  args?: string[];
  spawnProcess?: typeof import("node:child_process").spawn;
  nodeIdPrefix?: string;
  inheritStderr?: boolean;
  env?: Record<string, string>;
  initialMessage?: string;
  transport?: UpstreamTransport;
}

export class OmpRpcAdapter implements PipelineRuntime {
  private externalTransport: UpstreamTransport | undefined;
  private readonly sessions = new Map<string, { transport: UpstreamTransport; dialog?: UpstreamDialog }>();
  private staticInfo: UpstreamAdapterInfo = {
    id: "omp-rpc",
    displayName: "OMP (RPC over stdio)",
    command: "omp",
    args: ["--mode", "rpc", "--no-session"]
  };

  public constructor(private readonly options: OmpRpcAdapterOptions = {}) {
    this.externalTransport = options.transport;
  }

  public get info(): UpstreamAdapterInfo {
    return this.staticInfo;
  }

  public readonly control = {
    steer: async (runId: string, message: string): Promise<void> => {
      const session = this.sessions.get(runId);
      if (!session) throw new Error("OMP RPC process is not running");
      session.transport.send({ id: `steer_${Date.now()}`, type: "steer", message } satisfies UpstreamCommand);
    },
    respondToApproval: async (runId: string, decision: ApprovalDecision): Promise<void> => {
      const session = this.sessions.get(runId);
      if (!session?.dialog) throw new Error("OMP has no active approval dialog");
      session.transport.send(responseForDecision(session.dialog, decision));
    }
  };

  public async execute(context: RuntimeContext): Promise<void> {
    const transport = this.externalTransport ?? new StdioJsonlTransport({
      command: this.options.command ?? this.staticInfo.command,
      args: this.options.args ?? this.staticInfo.args,
      spawnProcess: this.options.spawnProcess,
      inheritStderr: this.options.inheritStderr,
      env: this.options.env
    });

    const nodeIdPrefix = this.options.nodeIdPrefix ?? `${context.runId}_omp`;
    const session: { transport: UpstreamTransport; dialog?: UpstreamDialog } = { transport };
    this.sessions.set(context.runId, session);
    const ordered = new OrderedUpstreamEvents(context, "omp-rpc-adapter");
    const skills = new OmpSkillTracker();
    const completion = new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleOnce = (callback: () => void) => {
        if (settled) return;
        settled = true;
        callback();
      };
      transport.onEvent(event => {
        const normalized = normalizeOmpEvent(event, nodeIdPrefix);
        const derived = skills.observe(event, nodeIdPrefix);
        const dialog = event.type === "extension_ui_request" ? dialogFromEvent(event) : undefined;
        const task = ordered.enqueue(event, normalized, dialog ? async () => {
          session.dialog = dialog;
          const decision = await context.requestApproval(approvalRequestForDialog(dialog));
          session.dialog = undefined;
          if (decision.kind === "cancelled") throw new RunCancelledError();
          if (decision.kind === "rejected") throw new RunRejectedError(decision.reason);
        } : undefined, derived);
        void task.catch(error => settleOnce(() => reject(error)));
        if (event.type === "agent_end") settleOnce(resolve);
      });
      transport.onParseError(({ error }) => settleOnce(() => reject(error)));
      transport.onExit(({ code }) => {
        if (settled) return;
        if (code === 0 || code === null) settleOnce(resolve);
        else settleOnce(() => reject(new Error(`OMP exited with code ${code ?? "unknown"}`)));
      });
    });

    const onAbort = () => {
      try {
        transport.send({ id: `abort_${Date.now()}`, type: "abort" } satisfies UpstreamCommand);
      } catch {
        /* ignore */
      }
      void transport.close();
    };
    context.signal.addEventListener("abort", onAbort, { once: true });

    transport.send({
      id: `prompt_${Date.now()}`,
      type: "prompt",
      message: context.prompt ?? this.options.initialMessage ?? "Execute the configured company skill pipeline and emit structured summaries."
    } satisfies UpstreamCommand);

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

  public send(command: UpstreamCommand): void {
    if (!this.externalTransport) throw new Error("OMP RPC adapter requires an active execute() to access send()");
    this.externalTransport.send(command);
  }
}

function summarizeOmpEvent(event: UpstreamEvent): Record<string, unknown> {
  return summarizeUpstreamPayload(event as Record<string, unknown>);
}
