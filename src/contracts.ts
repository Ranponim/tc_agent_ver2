import { z } from "zod";

export const runModeSchema = z.enum(["test", "omp-rpc", "pi-rpc"]);
export type RunMode = z.infer<typeof runModeSchema>;

export const runStatusSchema = z.enum([
  "queued",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "rejected",
  "cancelled"
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const visibilitySchema = z.enum(["summary", "evidence", "redacted"]);
export type EventVisibility = z.infer<typeof visibilitySchema>;

export const eventInputSchema = z.object({
  nodeId: z.string().min(1),
  parentNodeId: z.string().min(1).optional(),
  type: z.string().min(1),
  source: z.string().min(1),
  payload: z.unknown(),
  visibility: visibilitySchema,
  causationId: z.string().min(1).optional()
});
export type EventInput = z.infer<typeof eventInputSchema>;

export const runtimeEventSchema = eventInputSchema.extend({
  schemaVersion: z.literal(1),
  eventId: z.string().min(1),
  runId: z.string().min(1),
  sequence: z.number().int().positive(),
  occurredAt: z.string().datetime()
});
export type RuntimeEvent = z.infer<typeof runtimeEventSchema>;

export const actorSchema = z.object({
  id: z.string().min(1),
  role: z.string().min(1)
});
export type Actor = z.infer<typeof actorSchema>;

export const commandTypeSchema = z.enum([
  "approval.approve",
  "approval.reject",
  "approval.modify",
  "run.resume",
  "run.cancel",
  "runtime.take_control"
]);
export type CommandType = z.infer<typeof commandTypeSchema>;

export const commandSchema = z.object({
  commandId: z.string().min(1),
  runId: z.string().min(1),
  type: commandTypeSchema,
  actor: actorSchema,
  expectedSequence: z.number().int().nonnegative(),
  payload: z.record(z.string(), z.unknown()).optional()
});
export type RuntimeCommand = z.infer<typeof commandSchema>;

export const createRunSchema = z.object({
  mode: runModeSchema.default("test"),
  inputPath: z.string().min(1).optional(),
  prompt: z.string().min(1).optional()
});
export type CreateRunRequest = z.infer<typeof createRunSchema>;

export interface ApprovalState {
  approvalId: string;
  subject: string;
  reason: string;
  evidence: string[];
  editableFields: string[];
  requestedAt: string;
}

export interface RunSummary {
  runId: string;
  mode: RunMode;
  status: RunStatus;
  inputPath: string;
  startedAt: string;
  finishedAt?: string;
  currentNodeId?: string;
  approval?: ApprovalState;
  error?: string;
  artifacts?: ArtifactMetadata[];
}

export interface ArtifactProducer {
  agentId?: string;
  skillId?: string;
  harness?: string;
  phase?: "plan" | "build" | "evaluate";
  nodeId?: string;
}

export interface ArtifactPutOptions {
  producer?: ArtifactProducer;
}

export interface ArtifactMetadata {
  artifactId: string;
  runId: string;
  name: string;
  kind: string;
  uri: string;
  contentType: string;
  size: number;
  sha256: string;
  createdAt: string;
  producer?: ArtifactProducer;
}

export interface ApprovalRequest {
  subject: string;
  reason: string;
  evidence: string[];
  editableFields: string[];
}

export type ApprovalDecision =
  | { kind: "approved" }
  | { kind: "rejected"; reason?: string }
  | { kind: "modified"; patch: Record<string, unknown> }
  | { kind: "cancelled" };

export interface RuntimeContext {
  runId: string;
  inputPath: string;
  signal: AbortSignal;
  prompt?: string;
  artifactStore?: ArtifactStore;
  emit(input: EventInput): Promise<RuntimeEvent>;
  requestApproval(request: ApprovalRequest): Promise<ApprovalDecision>;
}

export interface PipelineRuntime {
  execute(context: RuntimeContext): Promise<void>;
  control?: RuntimeControl;
}

export interface RuntimeControl {
  steer?(runId: string, message: string): Promise<void>;
  respondToApproval?(runId: string, decision: ApprovalDecision): Promise<void>;
}

export interface EventStore {
  initialize(): Promise<void>;
  listRunIds(): Promise<string[]>;
  append(runId: string, input: EventInput): Promise<RuntimeEvent>;
  list(runId: string, after?: number): Promise<RuntimeEvent[]>;
  latestSequence(runId: string): Promise<number>;
  subscribe(runId: string, listener: (event: RuntimeEvent) => void): () => void;
}

export interface ArtifactStore {
  initialize(): Promise<void>;
  put(
    runId: string,
    name: string,
    content: string | Uint8Array,
    contentType: string,
    kind: string,
    options?: ArtifactPutOptions
  ): Promise<ArtifactMetadata>;
  get(artifactId: string): Promise<ArtifactMetadata | undefined>;
  read(artifactId: string): Promise<Uint8Array | undefined>;
  listByRun(runId: string): Promise<ArtifactMetadata[]>;
  onChanged?(listener: (artifact: ArtifactMetadata) => void): () => void;
}
