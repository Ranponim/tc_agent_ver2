import type {
  ArtifactMetadata,
  RunMode,
  RunStatus,
  RunSummary,
  RuntimeEvent
} from "../contracts.js";

export interface AnalyticsFilters {
  from?: string;
  to?: string;
  skills: string[];
  harnesses: string[];
  modes: RunMode[];
  statuses: RunStatus[];
  artifactKinds: string[];
}

export interface AnalyticsSnapshot {
  runs: RunSummary[];
  eventsByRun: ReadonlyMap<string, RuntimeEvent[]>;
  artifactsByRun: ReadonlyMap<string, ArtifactMetadata[]>;
}

export interface MetricCount {
  started: number;
  completed: number;
  failed: number;
  inProgress: number;
  successRate: number | null;
  medianDurationMs: number | null;
}

export interface AnalyticsOverview {
  filters: AnalyticsFilters;
  range: { from?: string; to?: string };
  kpis: {
    runs: number;
    successRate: number | null;
    medianDurationMs: number | null;
    skillCalls: number;
    artifacts: number;
    approvalRate: number | null;
  };
  runTrend: Array<{ bucket: string; completed: number; failed: number; rejected: number; cancelled: number }>;
  harnessFunnel: Array<{ phase: "plan" | "build" | "evaluate" | "artifact"; runs: number }>;
  harnessPhases: Array<MetricCount & { harness: string; phase: "plan" | "build" | "evaluate" }>;
  skills: Array<MetricCount & { skillId: string; retries: number; artifacts: number }>;
  artifacts: Array<{ kind: string; count: number; totalSize: number }>;
  approvals: {
    requested: number;
    approved: number;
    modified: number;
    rejected: number;
    decisionRate: number | null;
    medianDecisionMs: number | null;
  };
  quality: {
    unclassifiedEventCount: number;
    unattributedArtifactCount: number;
    warnings: string[];
  };
}

export interface AnalyticsDimensions {
  skills: string[];
  harnesses: string[];
  modes: RunMode[];
  statuses: RunStatus[];
  artifactKinds: string[];
  range: { earliest?: string; latest?: string };
}
