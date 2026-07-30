import type {
  LiveContentRecord,
  LiveOutputDiagnostic,
  LiveOutputItem,
  LiveOutputState,
  LiveToolRecord,
  RuntimeEvent
} from "./types.js";

type ContentKind = "thinking" | "message";
type ContentAction =
  | { kind: ContentKind; action: "start"; upstreamId?: string }
  | { kind: ContentKind; action: "delta"; content: string; upstreamId?: string }
  | { kind: ContentKind; action: "end"; content: string; upstreamId?: string };
type OrderedItem = { kind: LiveOutputItem["kind"]; id: string };

export class LiveOutputProjection {
  private runId: string | undefined;
  private accumulator = new LiveOutputAccumulator();
  private inputLength = 0;
  private lastInputEventId: string | undefined;

  public project(runId: string | undefined, events: RuntimeEvent[]): LiveOutputState {
    if (this.runId !== runId) {
      this.runId = runId;
      this.accumulator = new LiveOutputAccumulator();
      this.inputLength = 0;
      this.lastInputEventId = undefined;
    }
    if (runId !== undefined) {
      const hasStablePrefix = this.inputLength === 0
        || (
          events.length >= this.inputLength
          && events[this.inputLength - 1]?.eventId === this.lastInputEventId
        );
      const startIndex = hasStablePrefix ? this.inputLength : 0;
      for (let index = startIndex; index < events.length; index += 1) {
        const event = events[index]!;
        if (event.runId === runId) this.accumulator.append(event);
      }
      this.inputLength = events.length;
      this.lastInputEventId = events.at(-1)?.eventId;
    }
    return this.accumulator.snapshot(true);
  }
}

export function createLiveOutputProjection(): LiveOutputProjection {
  return new LiveOutputProjection();
}

export function projectRuntimeEvents(
  projection: LiveOutputProjection,
  runId: string | undefined,
  events: RuntimeEvent[]
): LiveOutputState {
  return projection.project(runId, events);
}

export function reduceRuntimeEvents(events: RuntimeEvent[]): LiveOutputState {
  const accumulator = new LiveOutputAccumulator();
  for (const event of events) accumulator.append(event);
  return accumulator.snapshot(false);
}

export function appendRuntimeEvent(
  state: LiveOutputState,
  event: RuntimeEvent
): LiveOutputState {
  if (state.processedEventIds.has(event.eventId)) return state;
  const accumulator = LiveOutputAccumulator.fromState(state);
  accumulator.append(event);
  return accumulator.snapshot(false);
}

export function isMeaningfulLiveItem(item: LiveOutputItem): boolean {
  if (item.kind === "thinking" || item.kind === "message" || item.kind === "final") {
    return item.content.trim().length > 0;
  }
  if (item.kind === "tool") {
    return item.status === "running"
      || hasMeaningfulValue(item.input)
      || hasMeaningfulValue(item.output)
      || item.durationMs !== undefined;
  }
  return true;
}

function hasMeaningfulValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some(hasMeaningfulValue);
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(hasMeaningfulValue);
  }
  return true;
}

export function activityEvents(events: RuntimeEvent[]): RuntimeEvent[] {
  return events.filter(event => isActivityType(event.type));
}

class LiveOutputAccumulator {
  private readonly processedEventIds = new Set<string>();
  private readonly contentById = new Map<string, LiveContentRecord>();
  private readonly toolById = new Map<string, LiveToolRecord>();
  private readonly openContentByKey = new Map<string, string>();
  private readonly openToolByKey = new Map<string, string>();
  private readonly contentOrdinals = new Map<string, number>();
  private readonly toolOrdinals = new Map<string, number>();
  private readonly thinkingIds: string[] = [];
  private readonly messageIds: string[] = [];
  private readonly toolIds: string[] = [];
  private readonly orderedItems: OrderedItem[] = [];
  private diagnostics: LiveOutputDiagnostic[] = [];
  private finalResult: string | undefined;
  private finalItem: Extract<LiveOutputItem, { kind: "final" }> | undefined;
  private usage: Record<string, unknown> | undefined;
  private usageItem: Extract<LiveOutputItem, { kind: "usage" }> | undefined;

  public static fromState(state: LiveOutputState): LiveOutputAccumulator {
    const accumulator = new LiveOutputAccumulator();
    for (const eventId of state.processedEventIds) accumulator.processedEventIds.add(eventId);
    for (const record of state.thinking) accumulator.restoreContent("thinking", record);
    for (const record of state.messages) accumulator.restoreContent("message", record);
    for (const tool of state.tools) accumulator.restoreTool(tool);
    accumulator.orderedItems.push(...state.items.map(item => ({ kind: item.kind, id: item.id })));
    accumulator.diagnostics = state.diagnostics.map(diagnostic => ({ ...diagnostic }));
    accumulator.finalResult = state.finalResult;
    accumulator.usage = state.usage ? { ...state.usage } : undefined;
    const final = state.items.find((item): item is Extract<LiveOutputItem, { kind: "final" }> =>
      item.kind === "final"
    );
    accumulator.finalItem = final ? { ...final } : undefined;
    const usage = state.items.find((item): item is Extract<LiveOutputItem, { kind: "usage" }> =>
      item.kind === "usage"
    );
    accumulator.usageItem = usage ? { ...usage, usage: { ...usage.usage } } : undefined;
    return accumulator;
  }

  public append(event: RuntimeEvent): void {
    if (this.processedEventIds.has(event.eventId)) return;
    this.processedEventIds.add(event.eventId);
    const adapter = adapterFor(event);
    const payload = recordValue(event.payload);

    const contentEvent = contentEventFor(event, payload);
    if (contentEvent) this.reduceContent(event, adapter, contentEvent);

    const toolBoundary = toolBoundaryFor(event);
    if (toolBoundary) this.reduceTool(event, adapter, payload, toolBoundary);

    const usage = recordValue(payload?.usage) ?? recordValue(payload?.tokens);
    if (usage) this.reduceUsage(event, usage);

    const finalResult = finalResultFor(event, payload);
    if (finalResult !== undefined) this.reduceFinal(event, finalResult);
  }

  public snapshot(shareProcessedIds: boolean): LiveOutputState {
    const thinking = this.thinkingIds.map(id => ({ ...this.contentById.get(id)! }));
    const messages = this.messageIds.map(id => ({ ...this.contentById.get(id)! }));
    const tools = this.toolIds.map(id => ({ ...this.toolById.get(id)! }));
    const itemById = new Map<string, LiveOutputItem>();
    for (const record of thinking) itemById.set(record.id, { kind: "thinking", ...record });
    for (const record of messages) itemById.set(record.id, { kind: "message", ...record });
    for (const tool of tools) itemById.set(tool.id, { kind: "tool", ...tool });
    if (this.finalItem) itemById.set(this.finalItem.id, { ...this.finalItem });
    if (this.usageItem) {
      itemById.set(this.usageItem.id, {
        ...this.usageItem,
        usage: { ...this.usageItem.usage }
      });
    }
    const items = this.orderedItems
      .map(item => itemById.get(item.id))
      .filter((item): item is LiveOutputItem => item !== undefined);
    return {
      thinking,
      messages,
      tools,
      items,
      ...(this.finalResult !== undefined ? { finalResult: this.finalResult } : {}),
      ...(this.usage ? { usage: { ...this.usage } } : {}),
      diagnostics: this.diagnostics.map(diagnostic => ({ ...diagnostic })),
      processedEventIds: shareProcessedIds
        ? this.processedEventIds
        : new Set(this.processedEventIds)
    };
  }

  private restoreContent(kind: ContentKind, source: LiveContentRecord): void {
    const record = { ...source };
    this.contentById.set(record.id, record);
    const ids = kind === "thinking" ? this.thinkingIds : this.messageIds;
    ids.push(record.id);
    const baseKey = contentKey(record.adapter, record.nodeId, kind, record.upstreamId);
    this.contentOrdinals.set(baseKey, (this.contentOrdinals.get(baseKey) ?? 0) + 1);
    if (record.status === "streaming") this.openContentByKey.set(baseKey, record.id);
  }

  private restoreTool(source: LiveToolRecord): void {
    const tool = { ...source };
    this.toolById.set(tool.id, tool);
    this.toolIds.push(tool.id);
    const baseKey = toolKey(tool.adapter, tool.nodeId, tool.toolCallId);
    this.toolOrdinals.set(baseKey, (this.toolOrdinals.get(baseKey) ?? 0) + 1);
    if (tool.status === "running") this.openToolByKey.set(baseKey, tool.id);
  }

  private reduceContent(
    event: RuntimeEvent,
    adapter: string,
    contentEvent: ContentAction
  ): void {
    const baseKey = contentKey(
      adapter,
      event.nodeId,
      contentEvent.kind,
      contentEvent.upstreamId
    );
    if (contentEvent.action === "start") {
      this.createContentRecord(event, adapter, contentEvent.kind, baseKey, contentEvent.upstreamId);
      return;
    }

    const existingId = this.openContentByKey.get(baseKey);
    const existed = existingId !== undefined;
    const id = existingId
      ?? this.createContentRecord(event, adapter, contentEvent.kind, baseKey, contentEvent.upstreamId);
    const current = this.contentById.get(id)!;
    if (contentEvent.action === "delta") {
      this.contentById.set(id, {
        ...current,
        content: current.content + contentEvent.content
      });
      return;
    }

    if (existed && current.content !== contentEvent.content) {
      this.diagnostics.push(mismatchDiagnostic(
        adapter,
        contentEvent.kind,
        current.content,
        contentEvent.content
      ));
    }
    this.contentById.set(id, {
      ...current,
      content: contentEvent.content,
      status: "completed"
    });
    this.openContentByKey.delete(baseKey);
  }

  private createContentRecord(
    event: RuntimeEvent,
    adapter: string,
    kind: ContentKind,
    baseKey: string,
    upstreamId?: string
  ): string {
    const ordinal = (this.contentOrdinals.get(baseKey) ?? 0) + 1;
    this.contentOrdinals.set(baseKey, ordinal);
    const candidate = `${adapter}:${event.nodeId}:${kind}:${upstreamId ?? ordinal}`;
    const id = this.contentById.has(candidate) ? `${candidate}:${ordinal}` : candidate;
    const record: LiveContentRecord = {
      id,
      adapter,
      nodeId: event.nodeId,
      upstreamId,
      sequence: event.sequence,
      content: "",
      status: "streaming"
    };
    this.contentById.set(id, record);
    (kind === "thinking" ? this.thinkingIds : this.messageIds).push(id);
    this.openContentByKey.set(baseKey, id);
    this.orderedItems.push({ kind, id });
    return id;
  }

  private reduceTool(
    event: RuntimeEvent,
    adapter: string,
    payload: Record<string, unknown> | undefined,
    boundary: "start" | "end"
  ): void {
    const toolCallId = stringValue(payload?.toolCallId);
    const baseKey = toolKey(adapter, event.nodeId, toolCallId);
    let id = this.openToolByKey.get(baseKey);
    if (boundary === "start" || id === undefined) {
      const ordinal = (this.toolOrdinals.get(baseKey) ?? 0) + 1;
      this.toolOrdinals.set(baseKey, ordinal);
      const candidate = toolCallId
        ? `${adapter}:${event.nodeId}:tool:${toolCallId}`
        : `${adapter}:${event.nodeId}:tool:${ordinal}`;
      id = this.toolById.has(candidate) ? `${candidate}:${ordinal}` : candidate;
      const tool: LiveToolRecord = {
        id,
        adapter,
        nodeId: event.nodeId,
        sequence: event.sequence,
        toolCallId,
        name: stringValue(payload?.toolName),
        input: payload?.input ?? payload?.args,
        status: boundary === "start"
          ? "running"
          : payload?.isError === true ? "error" : "completed",
        ...(boundary === "end" ? toolCompletion(payload) : {})
      };
      this.toolById.set(id, tool);
      this.toolIds.push(id);
      this.orderedItems.push({ kind: "tool", id });
      if (boundary === "start") this.openToolByKey.set(baseKey, id);
      return;
    }

    const current = this.toolById.get(id)!;
    this.toolById.set(id, {
      ...current,
      ...toolCompletion(payload),
      status: payload?.isError === true ? "error" : "completed"
    });
    this.openToolByKey.delete(baseKey);
  }

  private reduceUsage(event: RuntimeEvent, usage: Record<string, unknown>): void {
    this.usage = { ...usage };
    if (!this.usageItem) {
      this.usageItem = {
        kind: "usage",
        id: "usage",
        sequence: event.sequence,
        usage: { ...usage }
      };
      this.orderedItems.push({ kind: "usage", id: this.usageItem.id });
    } else {
      this.usageItem = { ...this.usageItem, usage: { ...usage } };
    }
  }

  private reduceFinal(event: RuntimeEvent, content: string): void {
    this.finalResult = content;
    const lastMessageId = this.messageIds.at(-1);
    const lastMessage = lastMessageId ? this.contentById.get(lastMessageId) : undefined;
    if (lastMessage?.content === content) {
      if (this.finalItem) {
        const itemIndex = this.orderedItems.findIndex(item => item.id === this.finalItem?.id);
        if (itemIndex >= 0) this.orderedItems.splice(itemIndex, 1);
        this.finalItem = undefined;
      }
      return;
    }
    if (!this.finalItem) {
      this.finalItem = {
        kind: "final",
        id: "final-result",
        sequence: event.sequence,
        content,
        status: "completed"
      };
      this.orderedItems.push({ kind: "final", id: this.finalItem.id });
    } else {
      this.finalItem = { ...this.finalItem, content };
    }
  }
}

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

function contentKey(
  adapter: string,
  nodeId: string,
  kind: ContentKind,
  upstreamId?: string
): string {
  return `${adapter}\u0000${nodeId}\u0000${kind}\u0000${upstreamId ?? ""}`;
}

function toolKey(adapter: string, nodeId: string, toolCallId?: string): string {
  return `${adapter}\u0000${toolCallId ?? nodeId}`;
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
