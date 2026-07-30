import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import {
  askOracle,
  ApiError,
  createRun,
  getArtifacts,
  getEvents,
  getRuntimeInfo,
  getRun,
  listRuns,
  openRunStream,
  sendCommand
} from "./api";
import {
  activityEvents,
  createLiveOutputProjection,
  isMeaningfulLiveItem,
  projectRuntimeEvents
} from "./live-output";
import type {
  ArtifactMetadata,
  CommandName,
  LiveOutputState,
  OracleAdvice,
  OracleQuestion,
  RunMode,
  RunSummary,
  RuntimeEvent,
  RuntimeInfo,
  TreeNode
} from "./types";
import "./styles.css";

const terminalRunStatuses = new Set<RunSummary["status"]>([
  "completed",
  "failed",
  "rejected",
  "cancelled"
]);

const terminalEventTypes = new Set<string>([
  "run.rejected",
  "run.cancelled",
  "run.failed",
  "run.finished"
]);

const ORACLE_QUESTION_LABELS: Record<OracleQuestion, string> = {
  approve: "Should I approve?",
  reject: "Should I reject?",
  modify: "What should I modify?",
  review: "Provide a second opinion"
};

function isTerminalRun(status: RunSummary["status"]): boolean {
  return terminalRunStatuses.has(status);
}

function isTerminalEvent(event: RuntimeEvent): boolean {
  return terminalEventTypes.has(event.type);
}

function pickInitialFocus(events: RuntimeEvent[], run: RunSummary): RuntimeEvent | undefined {
  if (isTerminalRun(run.status)) {
    const lastTerminal = [...events].reverse().find(isTerminalEvent);
    if (lastTerminal) return lastTerminal;
  }
  return events.at(-1);
}

function pickStatusFromEvent(event: RuntimeEvent): RunSummary["status"] | undefined {
  switch (event.type) {
    case "run.finished":
      return "completed";
    case "run.rejected":
      return "rejected";
    case "run.cancelled":
      return "cancelled";
    case "run.failed":
      return "failed";
    default:
      return undefined;
  }
}

function extractActor(payload: unknown): { id: string; reason?: string } | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const value = payload as Record<string, unknown>;
  const actor = value.actor;
  const actorId = actor && typeof actor === "object" && typeof (actor as Record<string, unknown>).id === "string"
    ? (actor as Record<string, unknown>).id as string
    : "runtime";
  const reason = typeof value.reason === "string" ? value.reason : undefined;
  return { id: actorId, reason };
}

function labelForEvent(event: RuntimeEvent): string {
  return event.type.replaceAll(".", " / ").replaceAll("_", " ").toUpperCase();
}

export default function App() {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>();
  const [events, setEvents] = useState<RuntimeEvent[]>([]);
  const [artifacts, setArtifacts] = useState<ArtifactMetadata[]>([]);
  const [selectedEventId, setSelectedEventId] = useState<string>();
  const [selectedNodeId, setSelectedNodeId] = useState<string>();
  const hasManualSelection = useRef(false);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [commandBusy, setCommandBusy] = useState(false);
  const [oracleBusy, setOracleBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string>();
  const [operatorNote, setOperatorNote] = useState("");
  const [editableValues, setEditableValues] = useState<Record<string, string>>({});
  const [runtimeInfo, setRuntimeInfo] = useState<RuntimeInfo>();
  const [showNewRunPicker, setShowNewRunPicker] = useState(false);
  const [showRawEvents, setShowRawEvents] = useState(false);
  const [activityExpanded, setActivityExpanded] = useState(false);
  const [expandedActivityEventId, setExpandedActivityEventId] = useState<string>();
  const [pickerMode, setPickerMode] = useState<RunMode>("test");
  const [pickerPrompt, setPickerPrompt] = useState("");
  const [oracleAdvice, setOracleAdvice] = useState<OracleAdvice>();
  const [oracleQuestion, setOracleQuestion] = useState<OracleQuestion>("review");
  const liveOutputProjection = useRef(createLiveOutputProjection());

  const selectedRun = runs.find(run => run.runId === selectedRunId);
  const liveOutput = useMemo(
    () => projectRuntimeEvents(liveOutputProjection.current, selectedRunId, events),
    [events, selectedRunId]
  );
  const visibleActivityEvents = useMemo(
    () => showRawEvents ? events : activityEvents(events),
    [events, showRawEvents]
  );
  useEffect(() => {
    const fields = selectedRun?.approval?.editableFields ?? [];
    setEditableValues(Object.fromEntries(fields.map(field => [field, ""])));
  }, [selectedRun?.approval?.approvalId]);
  const selectedEvent = useMemo(() => {
    if (selectedEventId) {
      const exact = events.find(event => event.eventId === selectedEventId);
      if (exact) return exact;
    }
    if (selectedNodeId) {
      const reverse = [...events].reverse().find(event => event.nodeId === selectedNodeId);
      if (reverse) return reverse;
    }
    return events.at(-1);
  }, [events, selectedEventId, selectedNodeId]);
  const treeNodes = useMemo(() => buildTree(events), [events]);
  const selectedNode = useMemo(() => {
    if (selectedEvent?.nodeId) {
      return treeNodes.find(node => node.nodeId === selectedEvent.nodeId);
    }
    if (selectedNodeId) {
      return treeNodes.find(node => node.nodeId === selectedNodeId);
    }
    return undefined;
  }, [treeNodes, selectedEvent, selectedNodeId]);

  const refreshRuns = useCallback(async () => {
    const nextRuns = await listRuns();
    setRuns(nextRuns);
    setSelectedRunId(current => current ?? nextRuns[0]?.runId);
  }, []);

  useEffect(() => {
    void refreshRuns()
      .catch(reason => setError(toMessage(reason)))
      .finally(() => setLoading(false));
  }, [refreshRuns]);

  useEffect(() => {
    void getRuntimeInfo()
      .then(info => {
        setRuntimeInfo(info);
        const firstEnabled = info.modes.find(mode => mode.enabled) ?? info.modes[0];
        if (firstEnabled) setPickerMode(firstEnabled.mode);
      })
      .catch(reason => setError(toMessage(reason)));
  }, []);

  useEffect(() => {
    if (!selectedRunId) {
      setEvents([]);
      setArtifacts([]);
      setConnected(false);
      setOracleAdvice(undefined);
      return undefined;
    }
    let cancelled = false;
    let source: EventSource | undefined;
    setConnected(false);
    setError(undefined);
    setOracleAdvice(undefined);
    setSelectedEventId(undefined);
    setSelectedNodeId(undefined);
    setActivityExpanded(false);
    setExpandedActivityEventId(undefined);
    setShowRawEvents(false);
    hasManualSelection.current = false;
    void Promise.all([getRun(selectedRunId), getEvents(selectedRunId), getArtifacts(selectedRunId)])
      .then(([run, initialEvents, initialArtifacts]) => {
        if (cancelled) return;
        setRuns(current => current.some(item => item.runId === run.runId)
          ? current.map(item => item.runId === run.runId ? run : item)
          : [...current, run]);
        setEvents(initialEvents);
        setArtifacts(initialArtifacts);
        const focusEvent = pickInitialFocus(initialEvents, run);
        if (focusEvent) {
          setSelectedEventId(focusEvent.eventId);
          setSelectedNodeId(focusEvent.nodeId);
        }
        source = openRunStream(selectedRunId, initialEvents.at(-1)?.sequence ?? 0, event => {
          if (cancelled) return;
          setConnected(true);
          setEvents(current => current.some(item => item.eventId === event.eventId) ? current : [...current, event]);
          const status = pickStatusFromEvent(event);
          setRuns(current => current.map(item => {
            if (item.runId !== selectedRunId) return item;
            if (!status) return { ...item, currentNodeId: event.nodeId };
            return {
              ...item,
              status,
              currentNodeId: event.nodeId,
              finishedAt: !isTerminalRun(item.status) || status === item.status ? item.finishedAt : event.occurredAt
            };
          }));
          if (event.type.endsWith(".created")) {
            void getArtifacts(selectedRunId).then(setArtifacts).catch(() => undefined);
          }
          if (isTerminalEvent(event)) {
            void getRun(selectedRunId).then(nextRun => setRuns(current => current.map(item => item.runId === nextRun.runId ? nextRun : item))).catch(() => undefined);
            void getArtifacts(selectedRunId).then(setArtifacts).catch(() => undefined);
            if (!hasManualSelection.current) {
              setSelectedEventId(event.eventId);
              setSelectedNodeId(event.nodeId);
            }
          }
        }, () => setConnected(false));
        setConnected(true);
      })
      .catch(reason => {
        if (!cancelled) setError(toMessage(reason));
      });
    return () => {
      cancelled = true;
      source?.close();
    };
  }, [selectedRunId]);

  const handleStart = async (mode: RunMode) => {
    setStarting(true);
    setError(undefined);
    setShowNewRunPicker(false);
    try {
      const run = await createRun(undefined, mode, pickerPrompt.trim() || undefined);
      setRuns(current => [run, ...current.filter(item => item.runId !== run.runId)]);
      setSelectedRunId(run.runId);
      setPickerPrompt("");
    } catch (reason) {
      setError(toMessage(reason));
    } finally {
      setStarting(false);
    }
  };

  const handleCommand = async (command: CommandName) => {
    if (!selectedRunId || commandBusy) return;
    const expectedSequence = events.at(-1)?.sequence ?? 0;
    setCommandBusy(true);
    setError(undefined);
    try {
      const payload = command === "modify"
        ? { patch: editableValues }
        : command === "take-control"
          ? { message: operatorNote || "Operator requests a fresh review" }
          : undefined;
      const nextRun = await sendCommand(selectedRunId, command, { expectedSequence, payload });
      setRuns(current => current.map(item => item.runId === nextRun.runId ? nextRun : item));
      setOperatorNote("");
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        try {
          const [run, nextEvents, nextArtifacts] = await Promise.all([
            getRun(selectedRunId),
            getEvents(selectedRunId),
            getArtifacts(selectedRunId)
          ]);
          setRuns(current => current.map(item => item.runId === run.runId ? run : item));
          setEvents(nextEvents);
          setArtifacts(nextArtifacts);
          setError(`Runtime state changed: ${reason.message}`);
        } catch (refreshReason) {
          setError(toMessage(refreshReason));
        }
      } else {
        setError(toMessage(reason));
      }
    } finally {
      setCommandBusy(false);
    }
  };

  const handleAskOracle = async () => {
    if (!selectedRunId || oracleBusy) return;
    setOracleBusy(true);
    setError(undefined);
    try {
      const advice = await askOracle(selectedRunId, oracleQuestion);
      setOracleAdvice(advice);
    } catch (reason) {
      setError(toMessage(reason));
    } finally {
      setOracleBusy(false);
    }
  };

  const showApprovalCard = Boolean(selectedRun?.approval && selectedEvent && !isTerminalEvent(selectedEvent));
  const terminalDecision = selectedEvent && isTerminalEvent(selectedEvent) ? selectedEvent : undefined;
  const availableModes = runtimeInfo?.modes ?? [];
  const providerBadge = runtimeInfo?.llm
    ? `LLM · ${runtimeInfo.llm.displayName}`
    : "LLM · mock";

  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand-lockup">
          <span className="brand-mark" aria-hidden="true">▴</span>
          <div>
            <p className="eyebrow">Agent + Skill Console</p>
            <h1>Runtime Observatory</h1>
          </div>
        </div>
        <nav className="topbar-nav" aria-label="Primary">
          <a className="topbar-link is-active" href="#">Dashboard</a>
          <a className="topbar-link" href="#">Executions</a>
          <a className="topbar-link" href="#">Settings</a>
        </nav>
        <div className="topbar-actions">
          <span className="provider-pill" data-testid="provider-pill">{providerBadge}</span>
          <span className={`connection-pill ${connected ? "is-live" : ""}`}><span className="signal-dot" />{connected ? "STREAM LIVE" : "STREAM IDLE"}</span>
          <button className="primary-button" onClick={() => setShowNewRunPicker(true)} disabled={starting}>{starting ? "BOOTING…" : "+ NEW RUN"}</button>
        </div>
      </header>

      {error ? <div className="alert" role="alert"><strong>CONTROL ERROR</strong><span>{error}</span><button onClick={() => setError(undefined)} aria-label="Dismiss error">×</button></div> : null}

      {showNewRunPicker ? (
        <div className="modal-overlay" role="dialog" aria-label="Start new run">
          <div className="modal-card">
            <div className="modal-head"><h3>Start a new run</h3><button className="ghost-button" onClick={() => setShowNewRunPicker(false)} aria-label="Close">×</button></div>
            <label className="modal-field"><span className="detail-key">RUNTIME MODE</span>
              <select value={pickerMode} onChange={event => setPickerMode(event.target.value as RunMode)}>
                {availableModes.length === 0 ? <option value="test">test (default)</option> : null}
                {availableModes.map(mode => <option key={mode.mode} value={mode.mode}>{mode.mode.toUpperCase()} · {mode.source}</option>)}
              </select>
            </label>
            <label className="modal-field"><span className="detail-key">INITIAL PROMPT (optional, overrides harness default)</span>
              <textarea
                value={pickerPrompt}
                onChange={event => setPickerPrompt(event.target.value)}
                placeholder="e.g. Use design_pairwise_tests with preset=atm-withdrawal to generate the pairwise matrix, then summarise."
                rows={4}
              />
            </label>
            <p className="modal-hint">{availableModes.length === 0 ? "No runtime modes reported by server. Defaulting to test." : "Pick the upstream harness. test is fully offline; omp-rpc, pi-rpc, and cline-cli require the corresponding CLI on the PATH."}</p>
            <div className="modal-actions">
              <button className="ghost-button" onClick={() => setShowNewRunPicker(false)}>Cancel</button>
              <button className="primary-button" onClick={() => void handleStart(pickerMode)} disabled={starting}>{starting ? "BOOTING…" : `START ${pickerMode.toUpperCase()}`}</button>
            </div>
          </div>
        </div>
      ) : null}

      <section className="workspace">
        <aside className="panel run-panel">
          <div className="panel-heading"><div><p className="eyebrow">Executions</p><h2>Active runs</h2></div><span className="count-badge">{runs.length.toString().padStart(2, "0")}</span></div>
          {loading ? <div className="empty-state">Loading runtime index…</div> : runs.length === 0 ? <div className="empty-state"><span className="empty-icon">◇</span><p>No runs yet.</p><small>Start a run to materialize the execution graph.</small></div> : <div className="run-list">{runs.map(run => <button className={`run-card ${run.runId === selectedRunId ? "is-selected" : ""}`} key={run.runId} onClick={() => setSelectedRunId(run.runId)}><span className={`status-dot status-${run.status}`} /><span className="run-card-main"><strong>{run.runId}</strong><small>{run.mode.toUpperCase()} · {formatTime(run.startedAt)}</small></span><span className={`status-label status-text-${run.status}`}>{statusLabel(run.status)}</span></button>)}</div>}
        </aside>

        <div className="center-column">
          <section className="panel graph-panel">
            <div className="panel-heading"><div><p className="eyebrow">Execution Graph</p><h2>{selectedRun ? selectedRun.runId : "Select a run"}</h2></div>{selectedRun ? <span className={`state-chip state-${selectedRun.status}`}>{statusLabel(selectedRun.status)}</span> : null}</div>
            {selectedRun ? <div className="graph-content"><div className="graph-meta"><span><b>INPUT</b> {selectedRun.inputPath}</span><span><b>MODE</b> {selectedRun.mode}</span><span><b>SEQ</b> {(events.at(-1)?.sequence ?? 0).toString().padStart(3, "0")}</span>{selectedRun.artifacts && selectedRun.artifacts.length > 0 ? <span className="graph-artifact-pill" data-testid="run-artifact-count">↓ {selectedRun.artifacts.length} artifact{selectedRun.artifacts.length === 1 ? "" : "s"}</span> : null}</div>{selectedRun.artifacts && selectedRun.artifacts.length > 0 ? <RunArtifactStrip artifacts={selectedRun.artifacts} /> : null}<div className="tree">{treeNodes.length === 0 ? <div className="empty-state">Waiting for runtime events…</div> : treeNodes.map(node => <button key={node.nodeId} className={`tree-node depth-${nodeDepth(node, treeNodes)} ${node.nodeId === selectedNodeId ? "is-selected" : ""}`} onClick={() => { setSelectedNodeId(node.nodeId); setSelectedEventId(node.lastEvent.eventId); hasManualSelection.current = true; }}><span className={`node-state node-${node.status}`} /> <span className="tree-label">{node.label}</span><span className="tree-count">{node.eventCount.toString().padStart(2, "0")}</span></button>)}</div></div> : <div className="empty-state graph-empty"><span className="empty-icon">⌁</span><p>Select an execution</p><small>The graph and event stream will appear here.</small></div>}
          </section>

          <LiveOutput state={liveOutput} />
          <ActivityLog
            events={visibleActivityEvents}
            raw={showRawEvents}
            expanded={activityExpanded}
            expandedEventId={expandedActivityEventId}
            selectedEventId={selectedEvent?.eventId}
            onExpandedChange={expanded => {
              setActivityExpanded(expanded);
              if (!expanded) setExpandedActivityEventId(undefined);
            }}
            onRawChange={setShowRawEvents}
            onSelectEvent={(event) => {
              setExpandedActivityEventId(current => current === event.eventId ? undefined : event.eventId);
              setSelectedEventId(event.eventId);
              setSelectedNodeId(event.nodeId);
              hasManualSelection.current = true;
            }}
          />
        </div>

        <section className="panel detail-panel">
          <div className="panel-heading"><div><p className="eyebrow">Node Inspector</p><h2 data-testid="inspector-title">{selectedEvent ? labelForEvent(selectedEvent) : "Awaiting signal"}</h2></div>{selectedEvent ? <span className="sequence-badge">#{selectedEvent.sequence.toString().padStart(3, "0")}</span> : null}</div>
          {selectedEvent ? <div className="detail-scroll"><div className="detail-block"><span className="detail-key">EVENT TYPE</span><code data-testid="event-type">{selectedEvent.type}</code></div><div className="detail-block"><span className="detail-key">SOURCE / TIME</span><span>{selectedEvent.source} · {formatTime(selectedEvent.occurredAt)}</span></div><PayloadView payload={selectedEvent.payload} />{selectedNode ? <div className="detail-block"><span className="detail-key">CHILD NODES</span><span>{selectedNode.eventCount} events observed · last type {selectedNode.lastEvent.type}</span></div> : null}{showApprovalCard && selectedRun?.approval && selectedEvent ? (
            <>
              <OracleCard
                advice={oracleAdvice}
                question={oracleQuestion}
                busy={oracleBusy}
                available={Boolean(runtimeInfo?.llm)}
                onQuestionChange={setOracleQuestion}
                onAsk={() => void handleAskOracle()}
              />
              <ApprovalCard run={selectedRun} note={operatorNote} onNoteChange={setOperatorNote} editableValues={editableValues} onEditableValueChange={(field, value) => setEditableValues(current => ({ ...current, [field]: value }))} onCommand={handleCommand} busy={commandBusy} />
            </>
          ) : null}{terminalDecision ? <TerminalCard event={terminalDecision} advice={oracleAdvice} onAsk={(question) => { setOracleQuestion(question); void handleAskOracle(); }} busy={oracleBusy} available={Boolean(runtimeInfo?.llm)} /> : null}<ArtifactList artifacts={artifacts} /></div> : <div className="empty-state">Choose a node from the execution graph.</div>}
        </section>
      </section>

    </main>
  );
}

function LiveOutput({ state }: { state: LiveOutputState }) {
  const items = state.items.filter(item =>
    isMeaningfulLiveItem(item)
    && (item.kind !== "thinking" || !isRedactedContent(item.content))
  );
  const hasOutput = items.length > 0;

  return (
    <section className="panel live-output-panel" role="region" aria-label="Live Output" aria-live="polite">
      <div className="stream-heading">
        <div><p className="eyebrow">Transcript</p><h2>Live Output</h2></div>
        <span className="stream-count">{state.processedEventIds.size} events reduced</span>
      </div>
      <div className="live-output-scroll">
        {!hasOutput ? <p className="stream-empty">Waiting for assistant output…</p> : null}
        {state.diagnostics.length > 0 ? (
          <div className="stream-warning" role="status">
            {state.diagnostics.length} stream content mismatch{state.diagnostics.length === 1 ? "" : "es"} detected; authoritative content shown.
          </div>
        ) : null}
        {items.map(item => {
          if (item.kind === "thinking") {
            return (
              <article className="live-record live-thinking" aria-label="Thinking" key={item.id}>
                <LiveRecordHeader label="Thinking" status={item.status} />
                <p className="live-thinking-content">{item.content || "Waiting for reasoning"}</p>
              </article>
            );
          }
          if (item.kind === "message") {
            return (
              <article className="live-record live-message" aria-label="Message" key={item.id}>
                <LiveRecordHeader label="Message" status={item.status} />
                {item.content
                  ? <MarkdownView markdown={item.content} />
                  : <p className="stream-empty">Waiting for message</p>}
              </article>
            );
          }
          if (item.kind === "tool") {
            return (
              <article className={`live-record live-tool tool-${item.status}`} aria-label="Tool" key={item.id}>
                <LiveRecordHeader label={item.name ?? "Tool"} status={item.status} />
                {item.input !== undefined ? <pre className="live-tool-data">{formatLiveValue(item.input)}</pre> : null}
                {item.output !== undefined ? <pre className="live-tool-data live-tool-output">{formatLiveValue(item.output)}</pre> : null}
                {item.durationMs !== undefined ? <span className="live-tool-duration">{item.durationMs} ms</span> : null}
              </article>
            );
          }
          if (item.kind === "usage") {
            return (
              <article className="live-record live-usage" aria-label="Usage" key={item.id}>
                <LiveRecordHeader label="Usage" status="current" />
                <p className="live-usage-summary">{formatUsage(item.usage)}</p>
              </article>
            );
          }
          return (
            <article className="live-record live-final" aria-label="Final message" key={item.id}>
              <LiveRecordHeader label="Final message" status="completed" />
              <MarkdownView markdown={item.content} />
            </article>
          );
        })}
      </div>
    </section>
  );
}

function LiveRecordHeader({ label, status }: { label: string; status: string }) {
  return (
    <div className="live-record-heading">
      <strong>{label}</strong>
      <span className={`live-status live-status-${status}`}>{status}</span>
    </div>
  );
}

function ActivityLog({
  events,
  raw,
  expanded,
  expandedEventId,
  selectedEventId,
  onExpandedChange,
  onRawChange,
  onSelectEvent
}: {
  events: RuntimeEvent[];
  raw: boolean;
  expanded: boolean;
  expandedEventId?: string;
  selectedEventId?: string;
  onExpandedChange: (expanded: boolean) => void;
  onRawChange: (raw: boolean) => void;
  onSelectEvent: (event: RuntimeEvent) => void;
}) {
  const panelId = "activity-log-events";
  return (
    <section className="panel activity-panel" role="region" aria-label="Activity Log">
      <div className="stream-heading activity-heading">
        <button type="button" className="activity-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={() => onExpandedChange(!expanded)}>
          <span><span className="eyebrow">{raw ? "Unfiltered stream" : "Operations"}</span><strong>Activity Log</strong></span>
          <span className="activity-toggle-meta">{events.length} events <span aria-hidden="true">{expanded ? "−" : "+"}</span></span>
        </button>
        {expanded ? (
          <button
            type="button"
            className={`raw-events-switch ${raw ? "is-on" : ""}`}
            role="switch"
            aria-label="Raw events"
            aria-checked={raw}
            onClick={() => onRawChange(!raw)}
          >
            <span className="switch-track" aria-hidden="true"><span className="switch-thumb" /></span>
            <span>Raw events</span>
          </button>
        ) : null}
      </div>
      {expanded ? (
        <div className="activity-log" id={panelId}>
          {events.length === 0 ? <p className="stream-empty">No activity captured.</p> : events.map(event => {
            const showDetails = event.eventId === expandedEventId;
            return (
              <article className="activity-entry" key={event.eventId}>
                <button
                  type="button"
                  className={`activity-event ${event.eventId === selectedEventId ? "is-selected" : ""}`}
                  aria-label={`${event.type} at ${formatTime(event.occurredAt)}`}
                  aria-expanded={showDetails}
                  onClick={() => onSelectEvent(event)}
                >
                  <span className={`activity-marker ${activityStateClass(event)}`} />
                  <span className="activity-event-main">
                    <span className="activity-event-type">{event.type}</span>
                    <span className="activity-event-source">{event.source} · {event.nodeId}</span>
                  </span>
                  <time dateTime={event.occurredAt}>{formatTime(event.occurredAt)}</time>
                </button>
                {showDetails ? <ActivityEventDetails event={event} /> : null}
              </article>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

function ActivityEventDetails({ event }: { event: RuntimeEvent }) {
  const redacted = event.visibility === "redacted";
  const metadata = {
    sequence: event.sequence,
    source: event.source,
    nodeId: event.nodeId,
    occurredAt: event.occurredAt,
    visibility: event.visibility,
    ...(event.causationId ? { causationId: event.causationId } : {})
  };
  return (
    <div className="activity-event-details" role="region" aria-label={`${event.type} details`}>
      <div><span className="detail-key">SUMMARY</span><pre>{redacted ? "[redacted]" : summarizePayload(event.payload)}</pre></div>
      <div><span className="detail-key">METADATA</span><pre>{JSON.stringify(metadata, null, 2)}</pre></div>
      <div><span className="detail-key">PAYLOAD</span><pre>{redacted ? "[redacted]" : formatLiveValue(event.payload)}</pre></div>
    </div>
  );
}

function activityStateClass(event: RuntimeEvent): string {
  if (isTerminalEvent(event) || event.type.endsWith(".failed") || event.type.endsWith(".error")) {
    return "is-terminal";
  }
  if (event.type.endsWith(".finished") || event.type.endsWith(".completed")) {
    return "is-completed";
  }
  if (event.type.startsWith("approval.")) return "is-approval";
  return "is-running";
}

function isRedactedContent(content: string): boolean {
  return content.trim() === "[redacted]";
}

function formatLiveValue(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2) ?? String(value);
}

function formatUsage(usage: Record<string, unknown>): string {
  const input = numberFromUsage(usage, "inputTokens", "input");
  const output = numberFromUsage(usage, "outputTokens", "output");
  const total = numberFromUsage(usage, "totalTokens", "total");
  const parts = [
    input !== undefined ? `${input} input` : undefined,
    output !== undefined ? `${output} output` : undefined,
    total !== undefined ? `${total} total` : undefined
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(" / ") : formatLiveValue(usage);
}

function numberFromUsage(
  usage: Record<string, unknown>,
  primary: string,
  fallback: string
): number | undefined {
  const value = usage[primary] ?? usage[fallback];
  return typeof value === "number" ? value : undefined;
}

function OracleCard({
  advice,
  question,
  busy,
  available,
  onQuestionChange,
  onAsk
}: {
  advice?: OracleAdvice;
  question: OracleQuestion;
  busy: boolean;
  available: boolean;
  onQuestionChange: (q: OracleQuestion) => void;
  onAsk: () => void;
}) {
  return (
    <div className="oracle-card" data-testid="oracle-card">
      <div className="approval-title">
        <span className="approval-icon oracle-icon">✦</span>
        <div><span className="eyebrow">Oracle advisor</span><strong>Ask the LLM</strong></div>
      </div>
      <p className="oracle-help">The built-in oracle reads the latest events + approval context and returns a structured recommendation.</p>
      <div className="oracle-controls">
        <label><span className="detail-key">QUESTION</span>
          <select value={question} onChange={event => onQuestionChange(event.target.value as OracleQuestion)}>
            {(Object.keys(ORACLE_QUESTION_LABELS) as OracleQuestion[]).map(q => <option key={q} value={q}>{ORACLE_QUESTION_LABELS[q]}</option>)}
          </select>
        </label>
        <button className="action-button oracle" onClick={onAsk} disabled={busy || !available}>{busy ? "THINKING…" : "ASK ORACLE"}</button>
      </div>
      {!available ? <p className="oracle-warning">LLM provider not reachable — server returned no oracle config.</p> : null}
      {advice ? (
        <div className="oracle-result" data-testid="oracle-result">
          <div className="oracle-headline"><span className={`rec-pill rec-${advice.recommendation}`}>{advice.recommendation.toUpperCase()}</span><span className="oracle-confidence">confidence {Math.round(advice.confidence * 100)}%</span></div>
          <p className="oracle-rationale">{advice.rationale}</p>
          {advice.evidence.length ? <div className="oracle-evidence"><span className="detail-key">EVIDENCE</span><div>{advice.evidence.map((item, index) => <code key={`${item}-${index}`}>{item}</code>)}</div></div> : null}
          <div className="oracle-meta"><span className="detail-key">PROVIDER</span><code>{advice.provider}</code><span className="detail-key">MODEL</span><code>{advice.model}</code></div>
        </div>
      ) : null}
    </div>
  );
}

function ApprovalCard({ run, note, onNoteChange, editableValues, onEditableValueChange, onCommand, busy }: { run: RunSummary; note: string; onNoteChange: (value: string) => void; editableValues: Record<string, string>; onEditableValueChange: (field: string, value: string) => void; onCommand: (command: CommandName) => void; busy: boolean }) {
  return <div className="approval-card"><div className="approval-title"><span className="approval-icon">!</span><div><span className="eyebrow">Human In The Loop</span><strong>Decision required</strong></div></div><p className="approval-subject">{run.approval?.subject}</p><p className="approval-reason">{run.approval?.reason}</p>{run.approval?.evidence.length ? <div className="evidence-list"><span className="detail-key">EVIDENCE</span>{run.approval.evidence.map(item => <code key={item}>{item}</code>)}</div> : null}<div className="approval-editable-fields">{run.approval?.editableFields.map(field => <label className="operator-input" key={field}><span className="detail-key">{field.toUpperCase()}</span>{field === "confirm" ? <select aria-label={field.toUpperCase()} value={editableValues[field] ?? ""} onChange={event => onEditableValueChange(field, event.target.value)}><option value="">Select…</option><option value="true">Confirm</option><option value="false">Decline</option></select> : <input aria-label={field.toUpperCase()} value={editableValues[field] ?? ""} onChange={event => onEditableValueChange(field, event.target.value)} />}</label>)}</div><label className="operator-input"><span className="detail-key">OPERATOR NOTE / STEER</span><textarea value={note} onChange={event => onNoteChange(event.target.value)} placeholder="Add a review note or steering instruction…" rows={3} /></label><div className="approval-actions"><button className="action-button approve" onClick={() => onCommand("approve")} disabled={busy}>APPROVE</button><button className="action-button modify" onClick={() => onCommand("modify")} disabled={busy}>MODIFY</button><button className="action-button reject" onClick={() => onCommand("reject")} disabled={busy}>REJECT</button><button className="action-button steer" onClick={() => onCommand("take-control")} disabled={busy}>TAKE CONTROL</button><button className="action-button cancel" onClick={() => onCommand("cancel")} disabled={busy}>CANCEL RUN</button></div></div>;
}

function TerminalCard({ event, advice, onAsk, busy, available }: { event: RuntimeEvent; advice?: OracleAdvice; onAsk: (question: OracleQuestion) => void; busy: boolean; available: boolean }) {
  const actor = extractActor(event.payload);
  const headline = (() => {
    switch (event.type) {
      case "run.rejected":
        return "Run rejected by operator";
      case "run.cancelled":
        return "Run cancelled";
      case "run.failed":
        return "Run failed";
      case "run.finished":
        return "Run completed";
      default:
        return labelForEvent(event);
    }
  })();
  return (
    <div className="approval-card terminal">
      <div className="approval-title"><span className="approval-icon">✓</span><div><span className="eyebrow">Terminal decision</span><strong>{headline}</strong></div></div>
      {actor?.reason ? <p className="approval-reason">{actor.reason}</p> : null}
      <div className="evidence-list"><span className="detail-key">DECIDED BY</span><code>{actor?.id ?? "runtime"}</code><span className="detail-key">AT</span><code>{formatTime(event.occurredAt)}</code><span className="detail-key">EVENT</span><code>{event.type} · #{event.sequence.toString().padStart(3, "0")}</code></div>
      {advice ? (
        <div className="oracle-result">
          <div className="oracle-headline"><span className={`rec-pill rec-${advice.recommendation}`}>{advice.recommendation.toUpperCase()}</span><span className="oracle-confidence">confidence {Math.round(advice.confidence * 100)}%</span></div>
          <p className="oracle-rationale">{advice.rationale}</p>
          {advice.evidence.length ? <div className="oracle-evidence"><span className="detail-key">EVIDENCE</span><div>{advice.evidence.map((item, index) => <code key={`${item}-${index}`}>{item}</code>)}</div></div> : null}
        </div>
      ) : null}
      {available && event.type !== "run.finished" ? <div className="approval-actions"><button className="action-button oracle" onClick={() => onAsk("review")} disabled={busy}>{busy ? "THINKING…" : "RECONSULT ORACLE"}</button></div> : null}
    </div>
  );
}

function ArtifactList({ artifacts }: { artifacts: ArtifactMetadata[] }) {
  if (artifacts.length === 0) return null;
  return <div className="detail-block artifacts-block"><span className="detail-key">ARTIFACTS</span>{artifacts.map(artifact => <a className="artifact-row" href={`/artifacts/${encodeURIComponent(artifact.artifactId)}`} target="_blank" rel="noreferrer" key={artifact.artifactId}><span><strong>{artifact.name}</strong><small>{artifact.kind} · {formatBytes(artifact.size)}</small></span><span className="artifact-arrow">↗</span></a>)}</div>;
}

function RunArtifactStrip({ artifacts }: { artifacts: ArtifactMetadata[] }) {
  if (artifacts.length === 0) return null;
  return (
    <div className="graph-artifact-strip" data-testid="run-artifact-strip">
      <span className="detail-key">GENERATED ARTIFACTS · {artifacts.length}</span>
      <div className="graph-artifact-list">
        {artifacts.map(artifact => (
          <a
            className="artifact-row"
            href={`/artifacts/${encodeURIComponent(artifact.artifactId)}`}
            target="_blank"
            rel="noreferrer"
            key={artifact.artifactId}
            data-testid="run-artifact-link"
          >
            <span>
              <strong>{artifact.name}</strong>
              <small>{artifact.kind} · {formatBytes(artifact.size)}</small>
            </span>
            <span className="artifact-arrow">⤓</span>
          </a>
        ))}
      </div>
    </div>
  );
}

function buildTree(events: RuntimeEvent[]): TreeNode[] {
  const map = new Map<string, TreeNode>();
  for (const event of events) {
    const existing = map.get(event.nodeId);
    const status: TreeNode["status"] = event.type === "run.rejected" || event.type === "run.cancelled" || event.type === "run.failed"
      ? "cancelled"
      : event.type === "run.finished" || event.type.includes("finished")
        ? "completed"
        : event.type.includes("approval.requested")
          ? "waiting"
          : "running";
    map.set(event.nodeId, {
      nodeId: event.nodeId,
      parentNodeId: event.parentNodeId,
      label: labelForEvent(event),
      status,
      lastEvent: event,
      eventCount: (existing?.eventCount ?? 0) + 1
    });
  }
  return [...map.values()];
}

function nodeDepth(node: TreeNode, nodes: TreeNode[]): number {
  let depth = 0;
  let parent = node.parentNodeId;
  const visited = new Set<string>();
  while (parent && !visited.has(parent)) {
    visited.add(parent);
    const parentNode = nodes.find(item => item.nodeId === parent);
    if (!parentNode) break;
    depth += 1;
    parent = parentNode.parentNodeId;
  }
  return Math.min(depth, 3);
}

function PayloadView({ payload }: { payload: unknown }) {
  if (payload == null || typeof payload !== "object") {
    return (
      <div className="detail-block">
        <span className="detail-key">SUMMARY</span>
        <pre className="payload-box">{String(payload ?? "")}</pre>
      </div>
    );
  }
  const value = payload as Record<string, unknown>;
  const text = typeof value.text === "string"
    ? value.text
    : typeof value.finalAnswer === "string"
      ? value.finalAnswer
      : null;
  const rest = Object.entries(value).filter(([key]) => key !== "text" && key !== "thinking" && key !== "finalAnswer");
  const exportName = `summary-${Date.now()}.md`;
  return (
    <div className="detail-block">
      <div className="detail-key-row">
        <span className="detail-key">SUMMARY</span>
        {text ? <SaveMdButton name={exportName} markdown={text} /> : null}
      </div>
      {text ? <MarkdownView markdown={text} /> : null}
      {rest.length > 0 ? (
        <details className="payload-disclosure">
          <summary><span className="detail-key">METADATA</span> <span className="thinking-hint">{rest.length} fields · click to expand</span></summary>
          <pre className="payload-box">{JSON.stringify(Object.fromEntries(rest), null, 2)}</pre>
        </details>
      ) : null}
    </div>
  );
}

function SaveMdButton({ name, markdown }: { name: string; markdown: string }) {
  return (
    <button
      className="save-md-button"
      data-testid="save-md"
      aria-label="Download as markdown"
      title="Download as markdown"
      onClick={() => {
        const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
      }}
    >
      <span className="save-md-icon" aria-hidden="true">⤓</span>
      <span className="save-md-text">md</span>
    </button>
  );
}

function MarkdownView({ markdown }: { markdown: string }) {
  const html = useMemo(() => {
    const raw = marked.parse(markdown, { async: false, gfm: true, breaks: true }) as string;
    return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } });
  }, [markdown]);
  return <div className="markdown-body" dangerouslySetInnerHTML={{ __html: html }} />;
}

function summarizePayload(payload: unknown): string {
  if (typeof payload === "string") return payload.slice(0, 600);
  if (!payload || typeof payload !== "object") return String(payload);
  const value = payload as Record<string, unknown>;
  const preferred = ["summary", "reason", "message", "count", "score", "artifactId", "decision"].filter(key => key in value).map(key => `${key}: ${formatValue(value[key])}`);
  return (preferred.length ? preferred.join("\n") : JSON.stringify(value, null, 2)).slice(0, 1200);
}

function formatValue(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatBytes(value: number): string {
  return value < 1024 ? `${value} B` : `${(value / 1024).toFixed(1)} KB`;
}

function statusLabel(status: RunSummary["status"]): string {
  return status.replaceAll("_", " ").toUpperCase();
}

function toMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : "Unexpected control-plane error";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
