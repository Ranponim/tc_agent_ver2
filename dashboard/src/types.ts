export type RunStatus = "queued" | "running" | "waiting_approval" | "completed" | "failed" | "rejected" | "cancelled";
export type RunMode = "test" | "omp-rpc" | "pi-rpc" | "cline-cli";

export type OracleQuestion = "approve" | "reject" | "modify" | "review";
export type OracleRecommendation = "approve" | "reject" | "modify" | "review";

export interface OracleAdvice {
  recommendation: OracleRecommendation;
  rationale: string;
  confidence: number;
  evidence: string[];
  provider: string;
  model: string;
  question: OracleQuestion;
  rawText: string;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; costUsd?: number };
}

export interface RuntimeModeInfo {
  mode: RunMode;
  source: string;
  enabled: boolean;
}

export interface RuntimeInfo {
  modes: RuntimeModeInfo[];
  defaultMode: RunMode;
  llm: { id: string; displayName: string; model: string } | null;
}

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

export interface RuntimeEvent {
  schemaVersion: 1;
  eventId: string;
  runId: string;
  sequence: number;
  nodeId: string;
  parentNodeId?: string;
  type: string;
  source: string;
  payload?: unknown;
  visibility: "summary" | "evidence" | "redacted";
  causationId?: string;
  occurredAt: string;
}

export type LiveContentStatus = "streaming" | "completed";

export interface LiveContentRecord {
  id: string;
  adapter: string;
  nodeId: string;
  upstreamId?: string;
  sequence: number;
  content: string;
  status: LiveContentStatus;
}

export type LiveToolStatus = "running" | "completed" | "error";

export interface LiveToolRecord {
  id: string;
  adapter: string;
  nodeId: string;
  sequence: number;
  toolCallId?: string;
  name?: string;
  input?: unknown;
  output?: unknown;
  durationMs?: number;
  status: LiveToolStatus;
}

export interface LiveOutputDiagnostic {
  type: "stream.content_mismatch";
  adapter: string;
  contentKind: "thinking" | "message";
  streamedLength: number;
  authoritativeLength: number;
  streamedHash: string;
  authoritativeHash: string;
  matched: false;
}

export interface LiveOutputState {
  thinking: LiveContentRecord[];
  messages: LiveContentRecord[];
  tools: LiveToolRecord[];
  items: LiveOutputItem[];
  finalResult?: string;
  usage?: Record<string, unknown>;
  diagnostics: LiveOutputDiagnostic[];
  processedEventIds: ReadonlySet<string>;
}

export type LiveOutputItem =
  | ({ kind: "thinking" | "message" } & LiveContentRecord)
  | ({ kind: "tool" } & LiveToolRecord)
  | {
    kind: "final";
    id: string;
    sequence: number;
    content: string;
    status: "completed";
  }
  | {
    kind: "usage";
    id: string;
    sequence: number;
    usage: Record<string, unknown>;
  };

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
}

export type CommandName = "approve" | "reject" | "modify" | "resume" | "cancel" | "take-control";

export interface CommandRequest {
  expectedSequence: number;
  commandId?: string;
  actor?: { id: string; role: string };
  payload?: Record<string, unknown>;
}

export interface TreeNode {
  nodeId: string;
  parentNodeId?: string;
  label: string;
  status: "running" | "completed" | "waiting" | "failed" | "cancelled";
  lastEvent: RuntimeEvent;
  eventCount: number;
}
