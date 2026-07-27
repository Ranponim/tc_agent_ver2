import { randomUUID } from "node:crypto";
import { resolve, sep } from "node:path";
import {
  commandSchema,
  type ApprovalDecision,
  type ApprovalRequest,
  type ArtifactMetadata,
  type CreateRunRequest,
  type EventInput,
  type EventStore,
  type PipelineRuntime,
  type RuntimeCommand,
  type RuntimeContext,
  type RunMode,
  type RunStatus,
  type RunSummary,
  type ArtifactStore,
  type RuntimeEvent
} from "./contracts.js";
import { TestPipelineRuntime } from "./test-runtime.js";

export class RuntimeError extends Error {
  public constructor(public readonly statusCode: number, public readonly code: string, message: string) {
    super(message);
    this.name = "RuntimeError";
  }
}

export class NotFoundError extends RuntimeError {
  public constructor(message: string) {
    super(404, "not_found", message);
  }
}

export class ConflictError extends RuntimeError {
  public constructor(message: string) {
    super(409, "conflict", message);
  }
}

export class BadRequestError extends RuntimeError {
  public constructor(message: string) {
    super(400, "bad_request", message);
  }
}

export class RunCancelledError extends Error {
  public constructor() {
    super("Run cancelled");
    this.name = "RunCancelledError";
  }
}

export class RunRejectedError extends Error {
  public constructor(public readonly reason?: string) {
    super(reason ?? "Run rejected by operator");
    this.name = "RunRejectedError";
  }
}

interface ApprovalGate {
  approvalId: string;
  resolve: (decision: ApprovalDecision) => void;
  settled: boolean;
}

interface RunRecord {
  summary: RunSummary;
  requestedPrompt?: string;
  control: {
    abortController: AbortController;
    gate?: ApprovalGate;
  };
  executor: PipelineRuntime;
  processedCommands: Map<string, RunSummary>;
  commandChain: Promise<void>;
}

interface CompletionSummary extends Record<string, unknown> {
  status: "completed" | "completed_with_warnings" | "failed";
  artifactCount: number;
  warnings?: string[];
  message?: string;
}

export interface RuntimeManagerOptions {
  eventStore: EventStore;
  artifactStore: ArtifactStore;
  inputRoot: string;
  testRuntime?: PipelineRuntime;
  executors?: Partial<Record<RunMode, PipelineRuntime>>;
  ompRuntime?: PipelineRuntime;
}

export class RuntimeManager {
  private readonly runs = new Map<string, RunRecord>();
  private readonly testRuntime: PipelineRuntime;
  private readonly executors: Partial<Record<RunMode, PipelineRuntime>>;

  public constructor(private readonly options: RuntimeManagerOptions) {
    this.testRuntime = options.testRuntime ?? new TestPipelineRuntime(options.artifactStore);
    const executors: Partial<Record<RunMode, PipelineRuntime>> = { ...(options.executors ?? {}) };
    executors.test = executors.test ?? this.testRuntime;
    if (options.ompRuntime && !executors["omp-rpc"]) executors["omp-rpc"] = options.ompRuntime;
    this.executors = executors;
  }

  public async initialize(): Promise<void> {
    await this.options.eventStore.initialize();
    await this.options.artifactStore.initialize();
    for (const runId of await this.options.eventStore.listRunIds()) {
      await this.recoverRun(runId);
    }
  }

  public async createRun(request: CreateRunRequest): Promise<RunSummary> {
    const inputPath = this.resolveInputPath(request.inputPath);
    const executor = this.executors[request.mode];
    if (!executor) {
      const mode: string = request.mode;
      throw new BadRequestError(`Runtime '${mode}' is not configured. Known modes: ${Object.keys(this.executors).join(", ") || "(none)"}`);
    }

    const now = new Date().toISOString();
    const runId = `run_${randomUUID().slice(0, 12)}`;
    const summary: RunSummary = {
      runId,
      mode: request.mode,
      status: "running",
      inputPath,
      startedAt: now
    };
    const record: RunRecord = {
      summary,
      requestedPrompt: request.prompt,
      control: { abortController: new AbortController() },
      executor,
      processedCommands: new Map(),
      commandChain: Promise.resolve()
    };
    this.runs.set(runId, record);
    await this.append(record, {
      nodeId: runId,
      type: "run.started",
      source: "runtime-manager",
      payload: { mode: request.mode, inputPath: this.displayInputPath(inputPath) },
      visibility: "summary"
    });
    void this.execute(record);
    return this.snapshot(summary);
  }

  public async getRun(runId: string): Promise<RunSummary | undefined> {
    const record = this.runs.get(runId);
    return record ? this.snapshot(record.summary) : undefined;
  }

  public async listRuns(): Promise<RunSummary[]> {
    const records = [...this.runs.values()].sort((a, b) =>
      b.summary.startedAt.localeCompare(a.summary.startedAt)
    );
    return Promise.all(records.map(record => this.snapshot(record.summary)));
  }

  public async listEvents(runId: string, after = 0) {
    this.requireRun(runId);
    return this.options.eventStore.list(runId, after);
  }

  public subscribe(runId: string, listener: Parameters<EventStore["subscribe"]>[1]): () => void {
    this.requireRun(runId);
    return this.options.eventStore.subscribe(runId, listener);
  }

  public async listArtifacts(runId: string): Promise<ArtifactMetadata[]> {
    this.requireRun(runId);
    return this.options.artifactStore.listByRun(runId);
  }

  public async getArtifact(artifactId: string): Promise<{ metadata: ArtifactMetadata; content: Uint8Array } | undefined> {
    const metadata = await this.options.artifactStore.get(artifactId);
    if (!metadata) return undefined;
    const content = await this.options.artifactStore.read(artifactId);
    if (!content) return undefined;
    return { metadata, content };
  }

  public async command(command: RuntimeCommand): Promise<RunSummary> {
    const parsed = commandSchema.parse(command);
    const record = this.requireRun(parsed.runId);
    const previous = record.commandChain;
    const operation = previous.then(() => this.applyCommand(record, parsed));
    record.commandChain = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async applyCommand(record: RunRecord, command: RuntimeCommand): Promise<RunSummary> {
    const prior = record.processedCommands.get(command.commandId);
    if (prior) return this.snapshot(prior);
    if (this.isTerminal(record.summary.status)) {
      throw new ConflictError(`Run ${command.runId} is already ${record.summary.status}`);
    }

    const latestSequence = await this.options.eventStore.latestSequence(command.runId);
    if (latestSequence !== command.expectedSequence) {
      throw new ConflictError(`Command expected sequence ${command.expectedSequence}, current sequence is ${latestSequence}`);
    }

    const gate = record.control.gate;
    const nodeId = record.summary.currentNodeId ?? record.summary.runId;
    switch (command.type) {
      case "approval.approve":
        this.requireGate(record);
        await record.executor.control?.respondToApproval?.(command.runId, { kind: "approved" });
        await this.append(record, {
          nodeId,
          type: "approval.approved",
          source: "dashboard",
          payload: { approvalId: gate!.approvalId, actor: command.actor },
          visibility: "summary",
          causationId: command.commandId
        });
        this.resolveGate(record, { kind: "approved" });
        break;
      case "approval.reject":
        this.requireGate(record);
        await record.executor.control?.respondToApproval?.(command.runId, {
          kind: "rejected",
          reason: typeof command.payload?.reason === "string" ? command.payload.reason : undefined
        });
        await this.append(record, {
          nodeId,
          type: "approval.rejected",
          source: "dashboard",
          payload: { approvalId: gate!.approvalId, actor: command.actor, reason: command.payload?.reason },
          visibility: "summary",
          causationId: command.commandId
        });
        this.resolveGate(record, { kind: "rejected", reason: typeof command.payload?.reason === "string" ? command.payload.reason : undefined });
        break;
      case "approval.modify": {
        this.requireGate(record);
        const patch = command.payload?.patch;
        if (!isRecord(patch)) throw new BadRequestError("approval.modify requires payload.patch");
        const fields = Object.keys(patch);
        if (fields.length === 0) throw new BadRequestError("approval.modify requires at least one patched field");
        const allowed = new Set(record.summary.approval?.editableFields ?? []);
        const invalid = fields.filter(field => !allowed.has(field));
        if (invalid.length > 0) {
          throw new BadRequestError(`Fields are not editable: ${invalid.join(", ")}. Allowed fields: ${[...allowed].join(", ") || "(none)"}`);
        }
        await record.executor.control?.respondToApproval?.(command.runId, { kind: "modified", patch });
        await this.append(record, {
          nodeId,
          type: "approval.modified",
          source: "dashboard",
          payload: { approvalId: gate!.approvalId, actor: command.actor, patch },
          visibility: "summary",
          causationId: command.commandId
        });
        this.resolveGate(record, { kind: "modified", patch });
        break;
      }
      case "run.resume":
        if (gate) {
          await this.append(record, {
            nodeId,
            type: "approval.approved",
            source: "dashboard",
            payload: { approvalId: gate.approvalId, actor: command.actor, resumed: true },
            visibility: "summary",
            causationId: command.commandId
          });
          this.resolveGate(record, { kind: "approved" });
        } else {
          await this.append(record, {
            nodeId,
            type: "runtime.resumed",
            source: "dashboard",
            payload: { actor: command.actor },
            visibility: "summary",
            causationId: command.commandId
          });
        }
        break;
      case "run.cancel":
        await this.append(record, {
          nodeId,
          type: "runtime.cancel_requested",
          source: "dashboard",
          payload: { actor: command.actor },
          visibility: "summary",
          causationId: command.commandId
        });
        record.control.abortController.abort();
        if (gate) this.resolveGate(record, { kind: "cancelled" });
        break;
      case "runtime.take_control": {
        const message = command.payload?.message;
        if (typeof message !== "string" || message.trim().length === 0) {
          throw new BadRequestError("runtime.take_control requires payload.message");
        }
        const steer = record.executor.control?.steer;
        if (!steer) throw new ConflictError(`Runtime '${record.summary.mode}' does not support steering`);
        await steer(command.runId, message.trim());
        await this.append(record, {
          nodeId,
          type: "runtime.steered",
          source: "dashboard",
          payload: { actor: command.actor, message: message.trim() },
          visibility: "summary",
          causationId: command.commandId
        });
        break;
      }
    }

    const snapshot = await this.snapshot(record.summary);
    record.processedCommands.set(command.commandId, snapshot);
    return snapshot;
  }

  private async execute(record: RunRecord): Promise<void> {
    const context: RuntimeContext = {
      runId: record.summary.runId,
      inputPath: record.summary.inputPath,
      signal: record.control.abortController.signal,
      prompt: record.requestedPrompt,
      artifactStore: this.options.artifactStore,
      emit: input => this.append(record, input),
      requestApproval: request => this.requestApproval(record, request)
    };
    try {
      await record.executor.execute(context);
      if (!this.isTerminal(record.summary.status)) {
        const finishedAt = new Date().toISOString();
        const summary = await this.buildCompletionSummary(record);
        await this.append(record, {
          nodeId: record.summary.currentNodeId ?? record.summary.runId,
          type: summary.status === "failed" ? "run.failed" : "run.finished",
          source: "runtime-manager",
          payload: summary,
          visibility: summary.status === "failed" ? "redacted" : "summary"
        });
        record.summary.status = summary.status;
        record.summary.finishedAt = finishedAt;
        if (summary.status === "failed") record.summary.error = summary.message;
      }
    } catch (error) {
      if (record.control.abortController.signal.aborted || error instanceof RunCancelledError) {
        const finishedAt = new Date().toISOString();
        await this.append(record, {
          nodeId: record.summary.currentNodeId ?? record.summary.runId,
          type: "run.cancelled",
          source: "runtime-manager",
          payload: { reason: "operator_cancelled" },
          visibility: "summary"
        });
        record.summary.status = "cancelled";
        record.summary.finishedAt = finishedAt;
      } else if (error instanceof RunRejectedError) {
        const finishedAt = new Date().toISOString();
        await this.append(record, {
          nodeId: record.summary.currentNodeId ?? record.summary.runId,
          type: "run.rejected",
          source: "runtime-manager",
          payload: { reason: error.reason ?? "operator_rejected" },
          visibility: "summary"
        });
        record.summary.status = "rejected";
        record.summary.finishedAt = finishedAt;
      } else {
        const finishedAt = new Date().toISOString();
        const message = error instanceof Error ? error.message : "Unknown runtime error";
        await this.append(record, {
          nodeId: record.summary.currentNodeId ?? record.summary.runId,
          type: "run.failed",
          source: "runtime-manager",
          payload: { message },
          visibility: "redacted"
        });
        record.summary.status = "failed";
        record.summary.finishedAt = finishedAt;
        record.summary.error = message;
      }
    }
  }

  private async requestApproval(record: RunRecord, request: ApprovalRequest): Promise<ApprovalDecision> {
    if (record.control.abortController.signal.aborted) throw new RunCancelledError();
    const approvalId = `approval_${randomUUID().slice(0, 12)}`;
    const approval = { ...request, approvalId, requestedAt: new Date().toISOString() };
    let resolveDecision: (decision: ApprovalDecision) => void = () => undefined;
    const decision = new Promise<ApprovalDecision>(resolvePromise => {
      resolveDecision = resolvePromise;
    });
    record.control.gate = { approvalId, resolve: resolveDecision, settled: false };
    record.summary.status = "waiting_approval";
    record.summary.approval = approval;
    await this.append(record, {
      nodeId: record.summary.currentNodeId ?? record.summary.runId,
      type: "approval.requested",
      source: "runtime-manager",
      payload: approval,
      visibility: "summary"
    });

    const onAbort = () => this.resolveGate(record, { kind: "cancelled" });
    record.control.abortController.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await decision;
      if (result.kind === "cancelled") throw new RunCancelledError();
      return result;
    } finally {
      record.control.abortController.signal.removeEventListener("abort", onAbort);
      record.control.gate = undefined;
      record.summary.approval = undefined;
      if (!this.isTerminal(record.summary.status)) record.summary.status = "running";
    }
  }

  private resolveGate(record: RunRecord, decision: ApprovalDecision): void {
    const gate = record.control.gate;
    if (!gate || gate.settled) return;
    gate.settled = true;
    gate.resolve(decision);
  }

  private requireGate(record: RunRecord): void {
    if (!record.control.gate || record.summary.status !== "waiting_approval") {
      throw new BadRequestError("Run is not waiting for approval");
    }
  }

  private async append(record: RunRecord, input: EventInput) {
    record.summary.currentNodeId = input.nodeId;
    return this.options.eventStore.append(record.summary.runId, input);
  }

  private requireRun(runId: string): RunRecord {
    const record = this.runs.get(runId);
    if (!record) throw new NotFoundError(`Run ${runId} was not found`);
    return record;
  }

  private resolveInputPath(inputPath?: string): string {
    const root = resolve(this.options.inputRoot);
    const candidate = resolve(root, inputPath ?? "sample-design.md");
    if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
      throw new BadRequestError("inputPath must stay inside the configured input root");
    }
    return candidate;
  }

  private displayInputPath(inputPath: string): string {
    const root = resolve(this.options.inputRoot);
    return inputPath.startsWith(`${root}${sep}`) ? inputPath.slice(root.length + 1) : inputPath;
  }

  private async snapshot(summary: RunSummary): Promise<RunSummary> {
    const artifacts = await this.options.artifactStore.listByRun(summary.runId);
    return {
      ...summary,
      approval: summary.approval ? { ...summary.approval, evidence: [...summary.approval.evidence], editableFields: [...summary.approval.editableFields] } : undefined,
      artifacts: artifacts.length > 0 ? artifacts : undefined
    };
  }

  private isTerminal(status: RunStatus): boolean {
    return status === "completed"
      || status === "completed_with_warnings"
      || status === "failed"
      || status === "rejected"
      || status === "cancelled";
  }

  private async recoverRun(runId: string): Promise<void> {
    const events = await this.options.eventStore.list(runId);
    const started = events.find(event => event.type === "run.started");
    if (!started || !isRecord(started.payload)) return;
    const rawMode = started.payload.mode;
    if (rawMode !== "test" && rawMode !== "omp-rpc" && rawMode !== "pi-rpc") return;
    const inputPath = typeof started.payload.inputPath === "string" ? started.payload.inputPath : "";
    const terminal = [...events].reverse().find(event =>
      event.type === "run.finished"
      || event.type === "run.failed"
      || event.type === "run.rejected"
      || event.type === "run.cancelled"
    );
    const status: RunStatus = terminal?.type === "run.finished"
      ? isRecord(terminal.payload) && terminal.payload.status === "completed_with_warnings"
        ? "completed_with_warnings"
        : "completed"
      : terminal?.type === "run.rejected"
        ? "rejected"
        : terminal?.type === "run.cancelled"
          ? "cancelled"
          : terminal?.type === "run.failed"
            ? "failed"
            : "running";
    const summary: RunSummary = {
      runId,
      mode: rawMode,
      status,
      inputPath,
      startedAt: started.occurredAt,
      currentNodeId: events.at(-1)?.nodeId,
      ...(terminal ? { finishedAt: terminal.occurredAt } : {})
    };
    if (terminal?.type === "run.failed" && isRecord(terminal.payload) && typeof terminal.payload.message === "string") {
      summary.error = terminal.payload.message;
    }
    const unavailableRuntime: PipelineRuntime = {
      execute: async () => {
        throw new Error("Recovered runs cannot be executed");
      }
    };
    const record: RunRecord = {
      summary,
      control: { abortController: new AbortController() },
      executor: unavailableRuntime,
      processedCommands: new Map(),
      commandChain: Promise.resolve()
    };
    this.runs.set(runId, record);
    if (!terminal) {
      const message = "Run interrupted by server restart; upstream process was not resumed";
      summary.status = "failed";
      summary.error = message;
      summary.finishedAt = new Date().toISOString();
      await this.append(record, {
        nodeId: summary.currentNodeId ?? runId,
        type: "run.failed",
        source: "runtime-manager",
        payload: { message, reason: "server_restart" },
        visibility: "redacted"
      });
    }
  }

  private async buildCompletionSummary(record: RunRecord): Promise<CompletionSummary> {
    const [events, artifacts] = await Promise.all([
      this.options.eventStore.list(record.summary.runId),
      this.options.artifactStore.listByRun(record.summary.runId)
    ]);
    const warnings: string[] = [];
    for (const event of events) {
      const promotionWarning = artifactPromotionWarning(event);
      if (promotionWarning) appendUnique(warnings, promotionWarning);
    }
    const latestOutcome = [...events].reverse().find(isAssistantOutcomeEvent);
    const upstreamFailure = latestOutcome ? upstreamTerminalFailure(latestOutcome) : undefined;
    if (upstreamFailure) appendUnique(warnings, upstreamFailure);
    const status: CompletionSummary["status"] = upstreamFailure
      ? artifacts.length > 0 ? "completed_with_warnings" : "failed"
      : warnings.length > 0 ? "completed_with_warnings" : "completed";
    const summary: CompletionSummary = {
      status,
      artifactCount: artifacts.length,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(status === "failed" ? { message: upstreamFailure } : {})
    };
    let bestAnswer = "";
    let bestSource: { sequence: number; type: string } | null = null;
    const preferred = [...events].reverse().find(isFinalAnswerCandidate);
    if (preferred && isRecord(preferred.payload) && typeof preferred.payload.text === "string") {
      bestAnswer = preferred.payload.text.trim();
      bestSource = { sequence: preferred.sequence, type: preferred.type };
    }
    if (bestAnswer) {
      summary.finalAnswer = bestAnswer;
      if (bestSource) summary.finalAnswerSource = bestSource;
    }
    const reversed = [...events].reverse();
    for (const event of reversed) {
      const payload = event.payload;
      if (!isRecord(payload)) continue;
      if (isRecord(payload.usage)) {
        const tokens: Record<string, unknown> = {};
        for (const key of ["inputTokens", "outputTokens", "totalTokens", "input", "output", "total"]) {
          const v = payload.usage[key];
          if (typeof v === "number") tokens[key] = v;
        }
        if (Object.keys(tokens).length > 0) {
          summary.tokens = tokens;
          break;
        }
      }
    }
    summary.eventCount = events.length;
    return summary;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function upstreamTerminalFailure(event: RuntimeEvent): string | undefined {
  if (!isAssistantOutcomeEvent(event) || !isRecord(event.payload)) return undefined;
  const errorMessage = typeof event.payload.errorMessage === "string"
    ? event.payload.errorMessage.trim()
    : "";
  if (errorMessage) return errorMessage;
  return event.payload.stopReason === "error" ? "Upstream runtime stopped with an error." : undefined;
}

function artifactPromotionWarning(event: RuntimeEvent): string | undefined {
  if (event.type !== "artifact.promotion_failed" || !isRecord(event.payload)) return undefined;
  if (isRecord(event.payload.error) && typeof event.payload.error.message === "string") {
    const message = event.payload.error.message.trim();
    if (message) return message;
  }
  if (typeof event.payload.message === "string" && event.payload.message.trim()) {
    return event.payload.message.trim();
  }
  return "An artifact could not be promoted.";
}

function isFinalAnswerCandidate(event: RuntimeEvent): boolean {
  if (!isAssistantOutcomeEvent(event) || !isRecord(event.payload)) return false;
  if (event.payload.stopReason !== undefined && event.payload.stopReason !== "stop") return false;
  if (typeof event.payload.errorMessage === "string" && event.payload.errorMessage.trim()) return false;
  if (event.payload.isError === true) return false;
  return typeof event.payload.text === "string" && event.payload.text.trim().length > 0;
}

function isAssistantOutcomeEvent(event: RuntimeEvent): boolean {
  if (!isRecord(event.payload)) return false;
  if (event.type.endsWith(".agent.finished")) return true;
  return event.type.endsWith(".message.finished") && event.payload.role === "assistant";
}

function appendUnique(values: string[], value: string): void {
  if (!values.includes(value)) values.push(value);
}
