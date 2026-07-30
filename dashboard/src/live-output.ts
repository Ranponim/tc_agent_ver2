import type {
  LiveContentRecord,
  LiveOutputDiagnostic,
  LiveOutputState,
  LiveToolRecord,
  RuntimeEvent
} from "./types";

const EMPTY_STATE: LiveOutputState = {
  thinking: [],
  messages: [],
  tools: [],
  diagnostics: [],
  processedEventIds: []
};

export function reduceRuntimeEvents(events: RuntimeEvent[]): LiveOutputState {
  return events.reduce(appendRuntimeEvent, EMPTY_STATE);
}

export function appendRuntimeEvent(
  state: LiveOutputState,
  event: RuntimeEvent
): LiveOutputState {
  if (state.processedEventIds.includes(event.eventId)) return state;

  const adapter = adapterFor(event);
  const payload = recordValue(event.payload);
  let next: LiveOutputState = {
    ...state,
    processedEventIds: [...state.processedEventIds, event.eventId]
  };

  const contentEvent = contentEventFor(event, payload);
  if (contentEvent) {
    next = reduceContent(next, event, adapter, contentEvent);
  }

  const toolBoundary = toolBoundaryFor(event);
  if (toolBoundary) {
    next = reduceTool(next, event, adapter, payload, toolBoundary);
  }

  const usage = recordValue(payload?.usage);
  if (usage) next = { ...next, usage: { ...usage } };

  const finalResult = finalResultFor(event, payload);
  if (finalResult !== undefined) next = { ...next, finalResult };

  return next;
}

export function activityEvents(events: RuntimeEvent[]): RuntimeEvent[] {
  return events.filter(event => isActivityType(event.type));
}

type ContentKind = "thinking" | "message";
type ContentAction =
  | { kind: ContentKind; action: "start"; upstreamId?: string }
  | { kind: ContentKind; action: "delta"; content: string; upstreamId?: string }
  | { kind: ContentKind; action: "end"; content: string; upstreamId?: string };

function contentEventFor(
  event: RuntimeEvent,
  payload: Record<string, unknown> | undefined
): ContentAction | undefined {
  const nested = recordValue(payload?.assistantMessageEvent);
  const upstreamPayload = nested ?? payload;
  const upstreamType = stringValue(upstreamPayload?.type);
  const upstreamId = identifierValue(
    upstreamPayload?.messageId
    ?? payload?.messageId
    ?? upstreamPayload?.contentIndex
  );
  if (upstreamType === "thinking_start") return { kind: "thinking", action: "start", upstreamId };
  if (upstreamType === "text_start") return { kind: "message", action: "start", upstreamId };
  if (upstreamType === "thinking_delta") {
    return stringAction("thinking", "delta", upstreamPayload?.delta, upstreamId);
  }
  if (upstreamType === "text_delta") {
    return stringAction("message", "delta", upstreamPayload?.delta, upstreamId);
  }
  if (upstreamType === "thinking_end") {
    return stringAction("thinking", "end", upstreamPayload?.content, upstreamId);
  }
  if (upstreamType === "text_end") {
    return stringAction("message", "end", upstreamPayload?.content, upstreamId);
  }

  if (event.type === "cline.thinking.delta") {
    return stringAction("thinking", "delta", payload?.reasoning ?? payload?.delta);
  }
  if (event.type === "cline.thinking.finished") {
    return stringAction("thinking", "end", payload?.reasoning ?? payload?.content);
  }
  if (event.type === "cline.message.delta") {
    return stringAction("message", "delta", payload?.delta ?? payload?.text);
  }
  if (event.type === "cline.message.finished") {
    return stringAction("message", "end", payload?.content ?? payload?.text);
  }
  return undefined;
}

function stringAction(
  kind: ContentKind,
  action: "delta" | "end",
  value: unknown,
  upstreamId?: string
): ContentAction | undefined {
  return typeof value === "string" ? { kind, action, content: value, upstreamId } : undefined;
}

function reduceContent(
  state: LiveOutputState,
  event: RuntimeEvent,
  adapter: string,
  contentEvent: ContentAction
): LiveOutputState {
  const key = contentEvent.kind === "thinking" ? "thinking" : "messages";
  const records = state[key];
  if (contentEvent.action === "start") {
    return {
      ...state,
      [key]: [...records, newContentRecord(
        records,
        adapter,
        event.nodeId,
        contentEvent.kind,
        contentEvent.upstreamId
      )]
    };
  }

  const openIndex = findOpenContent(
    records,
    adapter,
    event.nodeId,
    contentEvent.kind,
    contentEvent.upstreamId
  );
  const index = openIndex >= 0 ? openIndex : records.length;
  const current = openIndex >= 0
    ? records[openIndex]
    : newContentRecord(records, adapter, event.nodeId, contentEvent.kind, contentEvent.upstreamId);

  if (contentEvent.action === "delta") {
    const updated = { ...current, content: current.content + contentEvent.content };
    return { ...state, [key]: replaceOrAppend(records, index, updated) };
  }

  const diagnostics = openIndex >= 0 && current.content !== contentEvent.content
    ? [...state.diagnostics, mismatchDiagnostic(
      adapter,
      contentEvent.kind,
      current.content,
      contentEvent.content
    )]
    : state.diagnostics;
  const updated: LiveContentRecord = {
    ...current,
    content: contentEvent.content,
    status: "completed"
  };
  return {
    ...state,
    [key]: replaceOrAppend(records, index, updated),
    diagnostics
  };
}

function newContentRecord(
  records: LiveContentRecord[],
  adapter: string,
  nodeId: string,
  kind: ContentKind,
  upstreamId?: string
): LiveContentRecord {
  const ordinal = records.filter(record =>
    record.adapter === adapter && record.nodeId === nodeId
  ).length + 1;
  return {
    id: `${adapter}:${nodeId}:${kind}:${upstreamId ?? ordinal}`,
    adapter,
    nodeId,
    content: "",
    status: "streaming"
  };
}

function findOpenContent(
  records: LiveContentRecord[],
  adapter: string,
  nodeId: string,
  kind: ContentKind,
  upstreamId?: string
): number {
  return findLastIndex(records, record =>
    record.adapter === adapter
    && record.nodeId === nodeId
    && (upstreamId === undefined || record.id === `${adapter}:${nodeId}:${kind}:${upstreamId}`)
    && record.status === "streaming"
  );
}

function findLastIndex<T>(values: T[], predicate: (value: T) => boolean): number {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (predicate(values[index])) return index;
  }
  return -1;
}

function replaceOrAppend<T>(records: T[], index: number, value: T): T[] {
  if (index === records.length) return [...records, value];
  return records.map((record, recordIndex) => recordIndex === index ? value : record);
}

function mismatchDiagnostic(
  adapter: string,
  contentKind: ContentKind,
  streamed: string,
  authoritative: string
): LiveOutputDiagnostic {
  return {
    type: "stream.content_mismatch",
    adapter,
    contentKind,
    streamedLength: streamed.length,
    authoritativeLength: authoritative.length,
    streamedHash: stableHash(streamed),
    authoritativeHash: stableHash(authoritative),
    matched: false
  };
}

function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function toolBoundaryFor(event: RuntimeEvent): "start" | "end" | undefined {
  if (event.type.endsWith(".tool.started")) return "start";
  if (event.type.endsWith(".tool.finished")) return "end";
  return undefined;
}

function reduceTool(
  state: LiveOutputState,
  event: RuntimeEvent,
  adapter: string,
  payload: Record<string, unknown> | undefined,
  boundary: "start" | "end"
): LiveOutputState {
  const toolCallId = stringValue(payload?.toolCallId);
  const matchingIndex = findLastIndex(state.tools, tool =>
    tool.adapter === adapter
    && (toolCallId !== undefined
      ? tool.toolCallId === toolCallId
      : tool.nodeId === event.nodeId && tool.status === "running")
  );

  if (boundary === "start" || matchingIndex < 0) {
    const tool: LiveToolRecord = {
      id: toolCallId
        ? `${adapter}:${event.nodeId}:tool:${toolCallId}`
        : `${adapter}:${event.nodeId}:tool:${state.tools.filter(item =>
          item.adapter === adapter && item.nodeId === event.nodeId
        ).length + 1}`,
      adapter,
      nodeId: event.nodeId,
      toolCallId,
      name: stringValue(payload?.toolName),
      input: payload?.input ?? payload?.args,
      status: boundary === "start"
        ? "running"
        : payload?.isError === true ? "error" : "completed",
      ...(boundary === "end" ? toolCompletion(payload) : {})
    };
    return { ...state, tools: [...state.tools, tool] };
  }

  const current = state.tools[matchingIndex];
  const updated: LiveToolRecord = {
    ...current,
    ...toolCompletion(payload),
    status: payload?.isError === true ? "error" : "completed"
  };
  return {
    ...state,
    tools: state.tools.map((tool, index) => index === matchingIndex ? updated : tool)
  };
}

function toolCompletion(payload: Record<string, unknown> | undefined): Partial<LiveToolRecord> {
  return {
    output: payload?.output ?? payload?.resultText,
    durationMs: numberValue(payload?.durationMs)
  };
}

function finalResultFor(
  event: RuntimeEvent,
  payload: Record<string, unknown> | undefined
): string | undefined {
  const isTerminalResult = event.type === "run.finished"
    || event.type === "cline.run.finished"
    || event.type.endsWith(".agent.finished")
    || event.type.endsWith(".agent.settled");
  if (!isTerminalResult) return undefined;
  return stringValue(payload?.finalAnswer)
    ?? stringValue(payload?.text)
    ?? stringValue(payload?.content);
}

function adapterFor(event: RuntimeEvent): string {
  const prefix = event.type.split(".", 1)[0];
  if (prefix === "omp" || prefix === "pi" || prefix === "cline") return prefix;
  return event.source;
}

function isActivityType(type: string): boolean {
  if (isStreamNoise(type)) return false;
  if (/^run\.(started|finished|failed|rejected|cancelled)$/.test(type)) return true;
  if (/^(stage|harness\.[^.]+)\.(started|finished)$/.test(type)) return true;
  if (/\.(agent|turn|message)\.(started|finished|done|settled)$/.test(type)) return true;
  if (/\.tool\.(started|finished)$/.test(type)) return true;
  if (type.startsWith("approval.")) return true;
  if (/\.extension_ui\.requested$/.test(type)) return true;
  if (/(^|\.)(error|failed)$/.test(type)) return true;
  if (/(^|\.)retry([._]|$)/.test(type)) return true;
  if (/(^|\.)compaction\.(started|finished)$/.test(type)) return true;
  if (type === "artifact.created") return true;
  if (/(^|\.)usage$/.test(type)) return true;
  if (/\.run\.finished$/.test(type)) return true;
  return false;
}

function isStreamNoise(type: string): boolean {
  return /\.(thinking|message)\.(delta|updated)$/.test(type)
    || /\.tool\.updated$/.test(type)
    || /\.bash\.output$/.test(type)
    || /\.queue\.updated$/.test(type);
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function identifierValue(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : undefined;
}
