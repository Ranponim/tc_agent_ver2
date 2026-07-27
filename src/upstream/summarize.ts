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

import { createHash } from "node:crypto";
import type { ArtifactMetadata, ArtifactStore } from "../contracts.js";

const MAX_FIELD = 500;
const MAX_TEXT = 20000;

const EXCLUDED_KEYS = new Set(["entries", "toolCalls"]);

const DELIVERABLE_FIELDS = ["matrix", "markdown", "report", "output", "document"] as const;
const PROMOTABLE_FIELDS = [...DELIVERABLE_FIELDS, "content"] as const;
const MIN_DELIVERABLE_LENGTH = 200;
const REJECTED_DELIVERABLE_SUMMARY_FIELDS = new Set<string>(["resultText", ...PROMOTABLE_FIELDS]);

export function summarizeUpstreamPayload(event: Record<string, unknown>): Record<string, unknown> {
  if (containsReasoningSignal(event)) return { reasoning: "[redacted]" };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    if (key === "type") continue;
    if (EXCLUDED_KEYS.has(key)) continue;
    if (key.toLowerCase().includes("thinking") || key.toLowerCase().includes("secret")) {
      out[key] = "[redacted]";
      continue;
    }
    extract(key, value, out);
  }
  return out;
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
    if (joined.thinking) out.reasoning = "[redacted]";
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
        if (joined.thinking) out.reasoning = "[redacted]";
      } else if (typeof value === "string") {
        const split = splitThinkBlocks(value);
        if (split.text) out.text = trimEnds(cap(split.text, MAX_TEXT));
        if (split.thinking) out.reasoning = "[redacted]";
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
        if (joined.thinking) out.reasoning = "[redacted]";
      } else if (typeof value === "string") {
        const split = splitThinkBlocks(value);
        if (split.text) out.resultText = cap(split.text, MAX_TEXT);
        if (split.thinking) out.reasoning = "[redacted]";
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

function trimEnds(value: string): string {
  return value.replace(/^\s+|\s+$/g, "");
}

function isPrimitive(value: unknown): boolean {
  return value == null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function containsReasoningSignal(value: unknown, depth = 0): boolean {
  if (depth > 5 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(item => containsReasoningSignal(item, depth + 1));
  const record = value as Record<string, unknown>;
  if (typeof record.type === "string" && (record.type.startsWith("thinking_") || record.type.startsWith("reasoning_"))) {
    return true;
  }
  return Object.values(record).some(item => containsReasoningSignal(item, depth + 1));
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
  const toolName = options.toolName ?? (typeof out.toolName === "string" ? out.toolName : undefined);
  if (toolName && ["read", "todo", "glob"].includes(toolName.toLowerCase())) return out;
  const source = resolveDeliverableSource(event);
  if (!source) return out;
  if (isRejectedDeliverable(event, source)) {
    redactRejectedDeliverable(out);
    return out;
  }
  if (!options.artifactStore) return out;
  const promoted = await promoteDeliverables(event, source, options, out);
  if (promoted.length > 0) {
    out.artifacts = promoted;
  }
  return out;
}

async function promoteDeliverables(
  event: Record<string, unknown>,
  source: Record<string, unknown>,
  options: SummarizeAndPromoteOptions,
  summary: Record<string, unknown>
): Promise<ArtifactMetadata[]> {
  const artifactStore = options.artifactStore;
  if (!artifactStore) return [];
  const toolName = sanitizeName(
    options.toolName ?? (typeof summary.toolName === "string" ? summary.toolName : "skill")
  );
  const toolCallId = resolveToolCallId(event, summary);
  const artifacts: ArtifactMetadata[] = [];
  for (const field of PROMOTABLE_FIELDS) {
    const value = source[field];
    if (typeof value !== "string") continue;
    if (value.length < MIN_DELIVERABLE_LENGTH) continue;
    try {
      const artifactName = `${toolName}-${field}.md`;
      const promotionKey = deliverablePromotionKey(toolCallId ?? value, field);
      const artifact = await artifactStore.putIfAbsent(
        options.runId,
        promotionKey,
        artifactName,
        value,
        "text/markdown;charset=utf-8",
        "skill-output"
      );
      artifacts.push(artifact);
    } catch {
      console.warn(
        `[summarize] artifact promotion failed for field "${field}" and tool "${toolName}" (artifact_store_error)`
      );
    }
  }
  return artifacts;
}

function resolveDeliverableSource(event: Record<string, unknown>): Record<string, unknown> | undefined {
  const results = [event.toolResult, event.result].filter(isPlainObject);
  for (const result of results) {
    if (hasDeliverableField(result)) return result;
    if (isPlainObject(result.details) && hasDeliverableField(result.details)) return result.details;
  }
  for (const result of results) {
    const contentText = extractRawPromotionContent(result.content);
    if (!contentText) continue;
    try {
      const parsed = JSON.parse(contentText);
      if (isPlainObject(parsed) && hasDeliverableField(parsed)) return parsed;
    } catch {
      if (contentText.length >= MIN_DELIVERABLE_LENGTH) return { content: contentText };
    }
  }
  return undefined;
}

function hasDeliverableField(obj: Record<string, unknown>): boolean {
  for (const field of DELIVERABLE_FIELDS) {
    const value = obj[field];
    if (typeof value === "string" && value.length >= MIN_DELIVERABLE_LENGTH) return true;
  }
  return false;
}

function extractRawPromotionContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(item => {
      if (typeof item === "string") return item;
      if (!isPlainObject(item)) return "";
      if (typeof item.text === "string") return item.text;
      if (typeof item.content === "string") return item.content;
      return "";
    }).join("");
  }
  if (isPlainObject(content) && typeof content.text === "string") return content.text;
  return "";
}

function isRejectedDeliverable(
  event: Record<string, unknown>,
  source: Record<string, unknown>
): boolean {
  if (
    hasErrorMarker(event)
    || containsPromotionReasoningSignal(event)
    || containsPromotionReasoningSignal(source)
  ) return true;
  for (const result of [event.toolResult, event.result]) {
    if (!isPlainObject(result)) continue;
    if (hasErrorMarker(result)) return true;
    if (isPlainObject(result.details) && hasErrorMarker(result.details)) return true;
  }
  if (hasErrorMarker(source)) return true;

  for (const field of PROMOTABLE_FIELDS) {
    const value = source[field];
    if (typeof value !== "string" || value.length < MIN_DELIVERABLE_LENGTH) continue;
    if (!isSafeStructuredMarkdown(value)) return true;
  }
  return false;
}

function hasErrorMarker(value: Record<string, unknown>): boolean {
  if (value.isError === true || value.ok === false || value.success === false) return true;
  if (value.error !== undefined && value.error !== null && value.error !== false && value.error !== "") return true;
  if (typeof value.errorMessage === "string" && value.errorMessage.trim() !== "") return true;
  for (const key of ["status", "stopReason", "type"]) {
    const marker = value[key];
    if (typeof marker === "string" && /(?:^|[_.-])(error|failed|failure)(?:$|[_.-])/i.test(marker)) return true;
  }
  return false;
}

function containsPromotionReasoningSignal(value: unknown, depth = 0): boolean {
  if (depth > 5 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(item => containsPromotionReasoningSignal(item, depth + 1));
  const record = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(record)) {
    if (/^(thinking|reasoning)(?:_|$)/i.test(key) && item !== undefined && item !== null && item !== false && item !== "") {
      return true;
    }
    if (key === "type" && typeof item === "string" && /^(thinking|reasoning)(?:_|$)/i.test(item)) {
      return true;
    }
    if (containsPromotionReasoningSignal(item, depth + 1)) return true;
  }
  return false;
}

function isSafeStructuredMarkdown(value: string): boolean {
  if (/<\s*\/?\s*think\b/i.test(value)) return false;
  if (containsLikelyCredential(value)) return false;
  if (containsAbsoluteFilesystemPath(value)) return false;
  return hasMarkdownStructure(value);
}

function containsLikelyCredential(value: string): boolean {
  const patterns = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret(?:[_-]?key)?|password|passwd|client[_-]?secret)\s*(?:=|:)\s*["']?[^\s"'`]{8,}/i,
    /\bAuthorization\s*:\s*(?:Bearer|Basic)\s+\S{8,}/i,
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
    /\bsk-[A-Za-z0-9_-]{16,}\b/,
    /\bgh(?:p|o|u|s|r)_[A-Za-z0-9]{20,}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
    /\bAIza[0-9A-Za-z_-]{20,}\b/
  ];
  return patterns.some(pattern => pattern.test(value));
}

function containsAbsoluteFilesystemPath(value: string): boolean {
  const windowsPath = /(?:^|[\s"'`(=:\[])(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._-]+[\\/][A-Za-z0-9.$_-]+[\\/])/m;
  const posixPath = /(?:^|[\s"'`(=:\[])\/(?!\/)[^\s"'`)\]]+/m;
  return windowsPath.test(value) || posixPath.test(value);
}

function hasMarkdownStructure(value: string): boolean {
  const lines = value.split(/\r?\n/);
  if (lines.some(line => /^\s{0,3}#{1,6}\s+\S/.test(line))) return true;

  const fenceIndexes = lines
    .map((line, index) => ({ index, marker: line.match(/^\s*(```|~~~)/)?.[1] }))
    .filter((item): item is { index: number; marker: string } => Boolean(item.marker));
  if (fenceIndexes.some(opening => fenceIndexes.some(closing =>
    closing.index > opening.index && closing.marker === opening.marker
  ))) return true;

  for (let index = 1; index < lines.length; index += 1) {
    const isSeparator = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[index]);
    if (isSeparator && lines[index - 1].includes("|")) return true;
  }

  const meaningfulListItems = lines.filter(line =>
    /^\s*(?:[-+*]|\d+[.)])\s+\S.{2,}$/.test(line)
  );
  return meaningfulListItems.length >= 2;
}

function redactRejectedDeliverable(summary: Record<string, unknown>): void {
  for (const field of REJECTED_DELIVERABLE_SUMMARY_FIELDS) {
    if (typeof summary[field] === "string") summary[field] = "[redacted]";
  }
}

function sanitizeName(name: string): string {
  const normalized = name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40);
  return normalized || "skill";
}

function resolveToolCallId(
  event: Record<string, unknown>,
  summary: Record<string, unknown>
): string | undefined {
  if (typeof summary.toolCallId === "string") return summary.toolCallId;
  if (typeof event.toolCallId === "string") return event.toolCallId;
  const toolCall = isPlainObject(event.toolCall) ? event.toolCall : undefined;
  if (typeof toolCall?.id === "string") return toolCall.id;
  for (const result of [event.toolResult, event.result]) {
    if (isPlainObject(result) && typeof result.toolCallId === "string") return result.toolCallId;
  }
  return undefined;
}

function deliverablePromotionKey(
  toolCallIdentity: string,
  field: string
): string {
  return createHash("sha256")
    .update(JSON.stringify([toolCallIdentity, field]))
    .digest("hex");
}
