import type { ApprovalState, RuntimeEvent, RunSummary } from "../contracts.js";
import type { ChatMessage } from "../llm/types.js";

export interface OracleAdviceContext {
  run: RunSummary;
  events: RuntimeEvent[];
  approval?: ApprovalState;
  question: OracleQuestion;
}

export type OracleQuestion = "approve" | "reject" | "modify" | "review";

export function buildOraclePrompt(context: OracleAdviceContext): ChatMessage[] {
  const { run, events, approval, question } = context;
  const system: ChatMessage = {
    role: "system",
    content: [
      "You are the built-in oracle advisor for an Agent + Skill Console.",
      "Your job is to give a single recommendation grounded in the runtime telemetry.",
      "Never invent events or artifacts — only cite items that appear in the context.",
      "Raw chain-of-thought is forbidden; reply with a structured recommendation only."
    ].join(" ")
  };
  const summary = approval
    ? `Approval requested: subject="${approval.subject}", reason="${approval.reason}", evidence=${JSON.stringify(approval.evidence)}`
    : `Run status=${run.status}, inputPath=${run.inputPath}`;
  const recentEvents = events
    .slice(-20)
    .map(event => `[#${event.sequence} ${event.type} source=${event.source}] ${summarizePayload(event)}`)
    .join("\n");
  const user: ChatMessage = {
    role: "user",
    content: [
      `Run id: ${run.runId}`,
      `Mode: ${run.mode}`,
      summary,
      "",
      "Recent events (newest last):",
      recentEvents || "(no events yet)",
      "",
      `Question: ${question}.`,
      "",
      "Reply with this format exactly:",
      "RECOMMENDATION: <approve|reject|modify|review>",
      "RATIONALE: <one sentence>",
      "CONFIDENCE: <number between 0 and 1>",
      "EVIDENCE: <comma-separated event sequence numbers or artifact URIs>"
    ].join("\n")
  };
  return [system, user];
}

function summarizePayload(event: RuntimeEvent): string {
  if (event.payload == null || (typeof event.payload === "object" && Object.keys(event.payload).length === 0)) return "(empty)";
  try {
    const json = JSON.stringify(event.payload);
    return json.length > 240 ? `${json.slice(0, 240)}…` : json;
  } catch {
    return "[unserializable]";
  }
}
