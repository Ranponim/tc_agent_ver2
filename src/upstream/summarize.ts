/**
 * Shared summarizer for upstream (OMP / PI) JSONL events.
 *
 * Why this exists:
 *   The raw RPC events contain deeply nested objects (e.g. `message.content[]`,
 *   `toolCall`, `toolResult`, `usage`). The default JSON.stringify produces
 *   payload envelopes that are huge AND lose human-readable fields once the
 *   runtime inspector truncates them. The previous per-adapter summarize
 *   functions only kept primitives, so payloads were effectively empty
 *   (`{}`) and the dashboard could not show what the agent actually said.
 *
 *   This helper extracts the fields an operator wants to see in the dashboard:
 *     - `text`        — concatenated text content blocks
 *     - `thinking`    — concatenated ︎ reasoning blocks (from ``)
 *     - `toolName`    — name of the tool being called
 *     - `args`        — JSON-stringified tool arguments (truncated)
 *     - `resultText`  — concatenated text from tool result
 *     - `isError`     — flag from tool result
 *     - `artifacts`   — ArtifactMetadata[] auto-promoted from deliverable fields
 *     - `role`, `model`, `provider`, `stopReason`, `errorMessage`
 *     - `usage`       — token counters (numbers only)
 *     - everything else is shallow-flattened with safe string truncation.
 *
 *   summarizeAndPromote() additionally inspects the tool result JSON and
 *   recognises "deliverable" fields (matrix, markdown, report, output,
 *   document) as run artifacts. Skill authors do not need to call the
 *   artifact store directly; the runtime detects structured markdown
 *   and promotes it transparently. The returned `artifacts` array is
 *   surfaced on the run summary view.
 */

import type { ArtifactMetadata, ArtifactStore } from "../contracts.js";
import { redactCredentialString } from "./redact.js";

const MAX_FIELD = 500;
const MAX_TEXT = 20000;

const EXCLUDED_KEYS = new Set(["entries", "toolCalls"]);

const DELIVERABLE_FIELDS = ["matrix", "markdown", "report", "output", "document"] as const;
const MIN_DELIVERABLE_LENGTH = 200;

export function summarizeUpstreamPayload(event: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    if (key === "type") continue;
    if (EXCLUDED_KEYS.has(key)) continue;
    if (key.toLowerCase().includes("secret")) {
      out[key] = "[redacted]";
      continue;
    }
    if ((key.toLowerCase().includes("thinking") || key.toLowerCase().includes("reasoning")) && typeof value === "string") {
      out[key] = sanitizeReasoning(value, MAX_TEXT);
      continue;
    }
    extract(key, value, out);
  }
  preserveExactStreamContent(event, out);
  return out;
}

function preserveExactStreamContent(
  event: Record<string, unknown>,
  out: Record<string, unknown>
): void {
  const nested = isPlainObject(event.assistantMessageEvent)
    ? event.assistantMessageEvent
    : event;
  const type = nested.type;
  if (
    type !== "text_delta"
    && type !== "text_end"
    && type !== "thinking_delta"
    && type !== "thinking_end"
    && type !== "reasoning_delta"
    && type !== "reasoning_end"
  ) return;
  const field = type.endsWith("_delta") ? "delta" : "content";
  const value = nested[field];
  if (typeof value !== "string") return;
  out.type = type;
  if (type.startsWith("thinking_") || type.startsWith("reasoning_")) {
    out[field] = sanitizeReasoning(value, MAX_TEXT);
    if (typeof nested.accumulated === "string") {
      out.accumulated = sanitizeReasoning(nested.accumulated, MAX_TEXT);
    }
    if (typeof nested.contentIndex === "number") out.contentIndex = nested.contentIndex;
    return;
  }
  const split = splitThinkBlocks(value);
  out[field] = redactCredentialString(split.text);
  if (split.thinking) out.reasoning = sanitizeReasoning(split.thinking, MAX_TEXT);
}

function extract(key: string, value: unknown, out: Record<string, unknown>): void {
  if (value == null) {
    out[key] = value;
    return;
  }
  if (typeof value === "string") {
    out[key] = cap(value, MAX_FIELD);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    out[key] = value;
    return;
  }
  if (Array.isArray(value)) {
    if (key === "toolResults") {
      if (value.length > 0) out.toolResultCount = value.length;
      return;
    }
    extractArray(key, value, out);
    return;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (key === "message") {
      extractMessage(obj, out);
      return;
    }
    if (key === "messages") {
      extractMessagesArray(value as unknown[], out);
      return;
    }
    if (key === "toolCall") {
      extractToolCall(obj, out);
      return;
    }
    if (key === "toolResult") {
      extractToolResult(obj, out);
      return;
    }
    if (key === "usage") {
      out.usage = extractUsage(obj);
      return;
    }
    if (key === "sessionInfo" || key === "session") {
      shallowStringOnly(obj, out);
      return;
    }
    // generic nested object: flatten known scalar fields at the top level.
    shallowObject(obj, out);
  }
}

function extractArray(key: string, value: unknown[], out: Record<string, unknown>): void {
  if (key === "content" || key === "text") {
    const joined = joinExtracted(value.map(extractText));
    if (joined.text) out.text = trimEnds(cap(joined.text, MAX_TEXT));
    if (joined.thinking) out.reasoning = sanitizeReasoning(joined.thinking, MAX_TEXT);
    return;
  }
  if (key === "messages") {
    extractMessagesArray(value, out);
    return;
  }
  if (value.length === 0) return;
  if (value.length <= 8 && value.every(isPrimitive)) {
    out[key] = value.map(item => typeof item === "string" ? cap(item, MAX_FIELD) : item);
  }
}

function extractMessagesArray(value: unknown[], out: Record<string, unknown>): void {
  if (value.length === 0) return;
  const lastAssistant = [...value].reverse().find(item => {
    if (!item || typeof item !== "object") return false;
    const obj = item as Record<string, unknown>;
    return obj.role === "assistant";
  });
  if (lastAssistant) {
    extractMessage(lastAssistant as Record<string, unknown>, out);
    out.messageCount = value.length;
  } else {
    const first = value[0];
    if (first && typeof first === "object") {
      out.messageCount = value.length;
    }
  }
}

function extractMessage(message: Record<string, unknown>, out: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(message)) {
    if (key === "content") {
      if (Array.isArray(value)) {
        const joined = joinExtracted(value.map(extractText));
        if (joined.text) out.text = trimEnds(cap(joined.text, MAX_TEXT));
        if (joined.thinking) out.reasoning = sanitizeReasoning(joined.thinking, MAX_TEXT);
      } else if (typeof value === "string") {
        const split = splitThinkBlocks(value);
        if (split.text) out.text = trimEnds(cap(split.text, MAX_TEXT));
        if (split.thinking) out.reasoning = sanitizeReasoning(split.thinking, MAX_TEXT);
      }
      continue;
    }
    if (key === "usage" && isPlainObject(value)) {
      out.usage = extractUsage(value);
      continue;
    }
    if (key === "timestamp") continue;
    if (value == null) {
      out[key] = value;
    } else if (typeof value === "string") {
      out[key] = cap(value, MAX_FIELD);
    } else if (typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
    } else if (Array.isArray(value) && value.length <= 4 && value.every(isPrimitive)) {
      out[key] = value.map(item => typeof item === "string" ? cap(item, MAX_FIELD) : item);
    }
  }
}

function extractToolCall(call: Record<string, unknown>, out: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(call)) {
    if (key === "name" && typeof value === "string") {
      out.toolName = value;
      continue;
    }
    if (key === "id" && typeof value === "string") {
      out.toolCallId = value;
      continue;
    }
    if (key === "args") {
      out.args = JSON.stringify(value).slice(0, MAX_FIELD);
      continue;
    }
    if (value == null) out[key] = value;
    else if (typeof value === "string") out[key] = cap(value, MAX_FIELD);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
}

function extractToolResult(result: Record<string, unknown>, out: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(result)) {
    if (key === "toolCallId" && typeof value === "string") {
      out.toolCallId = value;
      continue;
    }
    if (key === "isError") {
      out.isError = value;
      continue;
    }
    if (key === "content") {
      if (Array.isArray(value)) {
        const joined = joinExtracted(value.map(extractText));
        if (joined.text) out.resultText = cap(joined.text, MAX_TEXT);
        if (joined.thinking) out.reasoning = sanitizeReasoning(joined.thinking, MAX_TEXT);
      } else if (typeof value === "string") {
        const split = splitThinkBlocks(value);
        if (split.text) out.resultText = cap(split.text, MAX_TEXT);
        if (split.thinking) out.reasoning = sanitizeReasoning(split.thinking, MAX_TEXT);
      }
      continue;
    }
    if (value == null) out[key] = value;
    else if (typeof value === "string") out[key] = cap(value, MAX_FIELD);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
}

function extractUsage(usage: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === "number") out[key] = value;
    else if (typeof value === "string") out[key] = cap(value, 32);
  }
  return out;
}

function shallowStringOnly(obj: Record<string, unknown>, out: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === "string") out[key] = cap(value, MAX_FIELD);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
}

function shallowObject(obj: Record<string, unknown>, out: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(obj)) {
    if (value == null) out[key] = value;
    else if (typeof value === "string") out[key] = cap(value, MAX_FIELD);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
}

function extractText(block: unknown): { text: string; thinking: string } {
  const empty = { text: "", thinking: "" };
  if (!block || typeof block !== "object") return empty;
  const obj = block as Record<string, unknown>;
  let raw = "";
  if (typeof obj.text === "string") raw = obj.text;
  else if (typeof obj.content === "string") raw = obj.content;
  if (!raw) return empty;
  if (
    typeof obj.type === "string"
    && (obj.type.startsWith("thinking") || obj.type.startsWith("reasoning"))
  ) {
    return { text: "", thinking: raw };
  }
  return splitThinkBlocks(raw);
}

function splitThinkBlocks(raw: string): { text: string; thinking: string } {
  const thinking: string[] = [];
  const text: string[] = [];
  const re = /<think>([\s\S]*?)<\/think>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    if (match.index > lastIndex) text.push(raw.slice(lastIndex, match.index));
    thinking.push(match[1]);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < raw.length) text.push(raw.slice(lastIndex));
  return { text: text.join(""), thinking: thinking.join("\n\n") };
}

function joinExtracted(parts: { text: string; thinking: string }[]): { text: string; thinking: string } {
  const textPieces: string[] = [];
  const thinkPieces: string[] = [];
  for (const p of parts) {
    if (p.text) textPieces.push(p.text);
    if (p.thinking) thinkPieces.push(p.thinking);
  }
  return { text: textPieces.join(""), thinking: thinkPieces.join("\n\n") };
}

function cap(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function sanitizeReasoning(value: string, max: number): string {
  return cap(redactCredentialString(value), max);
}

function trimEnds(value: string): string {
  return value.replace(/^\s+|\s+$/g, "");
}

function isPrimitive(value: unknown): boolean {
  return value == null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface SummarizeAndPromoteOptions {
  runId: string;
  artifactStore?: ArtifactStore;
  toolName?: string;
}

/**
 * Like summarizeUpstreamPayload but also auto-promotes structured deliverables
 * found in tool results to the artifact store. Skill authors do not need to
 * call the artifact store directly; any tool result that contains a recognised
 * deliverable field (matrix, markdown, report, output, document) with a
 * sufficiently long string value is persisted as a markdown artifact and the
 * resulting ArtifactMetadata is attached to the payload under `artifacts`.
 *
 * When no artifactStore is supplied this is a thin async wrapper around the
 * synchronous summarizeUpstreamPayload (kept async so callers can use a
 * uniform `await`).
 */
export async function summarizeAndPromote(
  event: Record<string, unknown>,
  options: SummarizeAndPromoteOptions
): Promise<Record<string, unknown>> {
  const out = summarizeUpstreamPayload(event);
  if (!options.artifactStore) return out;
  const promoted = await promoteDeliverables(event, options, out);
  if (promoted.length > 0) {
    out.artifacts = promoted;
  }
  return out;
}

async function promoteDeliverables(
  event: Record<string, unknown>,
  options: SummarizeAndPromoteOptions,
  summary: Record<string, unknown>
): Promise<ArtifactMetadata[]> {
  const artifactStore = options.artifactStore;
  if (!artifactStore) return [];
  const toolResult = event.toolResult;
  if (!isPlainObject(toolResult)) return [];
  const source = resolveDeliverableSource(toolResult);
  if (!source) return [];
  const toolName = sanitizeName(
    options.toolName ?? (typeof summary.toolName === "string" ? summary.toolName : "skill")
  );
  const artifacts: ArtifactMetadata[] = [];
  for (const field of DELIVERABLE_FIELDS) {
    const value = source[field];
    if (typeof value !== "string") continue;
    if (value.length < MIN_DELIVERABLE_LENGTH) continue;
    try {
      const artifact = await artifactStore.put(
        options.runId,
        `${toolName}-${field}-${Date.now()}.md`,
        value,
        "text/markdown;charset=utf-8",
        "skill-output"
      );
      artifacts.push(artifact);
    } catch (error) {
      console.warn(`[summarize] failed to promote deliverable "${field}" for tool "${toolName}":`, error);
    }
  }
  return artifacts;
}

function resolveDeliverableSource(toolResult: Record<string, unknown>): Record<string, unknown> | undefined {
  const contentText = extractRawContent(toolResult.content);
  if (contentText) {
    try {
      const parsed = JSON.parse(contentText);
      if (isPlainObject(parsed) && hasDeliverableField(parsed)) return parsed;
    } catch {
      /* not JSON */
    }
  }
  if (hasDeliverableField(toolResult)) return toolResult;
  return undefined;
}

function hasDeliverableField(obj: Record<string, unknown>): boolean {
  for (const field of DELIVERABLE_FIELDS) {
    const value = obj[field];
    if (typeof value === "string" && value.length >= MIN_DELIVERABLE_LENGTH) return true;
  }
  return false;
}

function extractRawContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractText).map(parts => parts.text).join("");
  }
  if (isPlainObject(content) && typeof content.text === "string") return content.text;
  return "";
}

function sanitizeName(name: string): string {
  const normalized = name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40);
  return normalized || "skill";
}
