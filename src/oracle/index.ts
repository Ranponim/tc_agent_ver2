import type { ApprovalState, RuntimeEvent, RunSummary } from "../contracts.js";
import { type LLMProvider } from "../llm/types.js";
import { type OracleQuestion, buildOraclePrompt } from "./prompt.js";

export type { OracleQuestion } from "./prompt.js";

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

export interface OracleAdvisorDeps {
  provider: LLMProvider;
  fetchRun(runId: string): Promise<RunSummary | undefined>;
  fetchEvents(runId: string, limit?: number): Promise<RuntimeEvent[]>;
  now?: () => Date;
}

export class OracleAdvisor {
  private readonly provider: LLMProvider;
  private readonly fetchRun: OracleAdvisorDeps["fetchRun"];
  private readonly fetchEvents: OracleAdvisorDeps["fetchEvents"];

  public constructor(deps: OracleAdvisorDeps) {
    this.provider = deps.provider;
    this.fetchRun = deps.fetchRun;
    this.fetchEvents = deps.fetchEvents;
  }

  public async advise(runId: string, question: OracleQuestion = "review"): Promise<OracleAdvice> {
    const run = await this.fetchRun(runId);
    if (!run) throw new Error(`Run ${runId} was not found`);
    const events = await this.fetchEvents(runId);
    const messages = buildOraclePrompt({
      run,
      events,
      approval: run.approval,
      question
    });
    const response = await this.provider.chat({ messages, temperature: 0.2, maxTokens: 240 });
    return parseOracleAdvice(response.text, this.provider, question, response.model, response.usage);
  }
}

const RECOMMENDATION_VALUES: ReadonlySet<OracleRecommendation> = new Set<OracleRecommendation>([
  "approve",
  "reject",
  "modify",
  "review"
]);

export function parseOracleAdvice(
  text: string,
  provider: LLMProvider,
  question: OracleQuestion,
  model: string,
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; costUsd?: number }
): OracleAdvice {
  const lines = text.split(/\r?\n/);
  const lookup = new Map<string, string>();
  for (const line of lines) {
    const match = line.match(/^([A-Z]+):\s*(.+)$/);
    if (match) lookup.set(match[1], match[2].trim());
  }
  const rec = lookup.get("RECOMMENDATION")?.toLowerCase() ?? "review";
  const recommendation: OracleRecommendation = RECOMMENDATION_VALUES.has(rec as OracleRecommendation) ? (rec as OracleRecommendation) : "review";
  const confidenceRaw = Number.parseFloat(lookup.get("CONFIDENCE") ?? "0");
  const confidence = Number.isFinite(confidenceRaw) ? Math.min(1, Math.max(0, confidenceRaw)) : 0.3;
  const evidence = (lookup.get("EVIDENCE") ?? "")
    .split(/[,\s]+/)
    .map(item => item.trim())
    .filter(Boolean);
  return {
    recommendation,
    rationale: lookup.get("RATIONALE") ?? "(no rationale returned)",
    confidence,
    evidence,
    provider: provider.id,
    model,
    question,
    rawText: text,
    usage
  };
}

export function buildApprovalDecisionFromAdvice(advice: OracleAdvice): ApprovalState | undefined {
  return undefined; // Approval state lives in the runtime; oracle returns advice only.
}
