# Skill Integration Contract

## Purpose

This document is the handoff contract between the local Runtime Observatory skeleton and any private Agent + Skill implementation. The Dashboard never imports or executes a skill. A runtime adapter owns execution, event publication, artifact storage, and human gates.

The local default path is deterministic and uses `TestPipelineRuntime`, which emits a representative TC-style domain taxonomy. Private implementations can replace that runtime while preserving the contracts below. The product is named **Agent + Skill Console**, not TC-specific; the harness taxonomy and event types are generic and adapter-supplied.

## Pipeline Contract

```text
inputRoot/<adapter-defined document>
└── <adapter stage 1>
    ├── harness.plan.started → harness.plan.finished
    ├── harness.build.started → harness.build.finished
    │   (and/or stage.started → stage.finished, plus domain events)
    └── harness.evaluate.started → harness.evaluate.finished
        └── approval.requested
            ├── approval.approved
            ├── approval.rejected
            ├── approval.modified
            └── runtime.steered (take-control)
└── <adapter stage 2>
    ├── harness.plan.started → harness.plan.finished
    ├── harness.build.started → harness.build.finished
    │   (and/or stage.started → stage.finished, plus domain events)
    └── harness.evaluate.started → harness.evaluate.finished
        └── approval.requested
            ├── approval.approved
            ├── approval.rejected
            ├── approval.modified
            └── runtime.steered (take-control)
```

Every stage is an execution node. `plan`, `build`, and `evaluate` are not just UI labels: each has a start/finish event, an input/output summary, and a quality decision. The Dashboard renders this DAG without knowing what each adapter calls the stages.

A worked example with the **TC adapter** (the local demo):

```text
inputRoot/sample-design.md
└── document_preprocessing
    ├── plan
    ├── build (artifact.created, requirements.extracted, design_gap.detected)
    └── evaluate → approval.requested
└── testcase_generation
    ├── plan
    ├── build (testcase.generated)
    └── evaluate → approval.requested
```

The same scaffold works for any adapter: a `document_intake` stage, an `analysis` stage, a `report` stage, etc. The only contract the Dashboard requires is that adapters emit `harness.*` and `run.*` events with DAG-compatible `nodeId`/`parentNodeId`.

## Skill Context

The adapter should inject a context object. The skill must not know the Dashboard URL, database, queue, or browser protocol.

```ts
interface SkillContext {
  runId: string;
  nodeId: string;
  parentNodeId?: string;
  inputPath: string;
  eventSink: EventSink;
  artifactStore: ArtifactStore;
  approvalGate: ApprovalGate;
  signal: AbortSignal;
  attempt: number;
  inputHash: string;
}
```

Required behavior:

- Check `signal.aborted` before and during expensive work.
- Emit events through `eventSink`, never by writing directly to Dashboard storage.
- Store large outputs through `artifactStore`; put only metadata and references in events.
- Await `approvalGate.request()` at every review boundary the adapter defines.
- Return a typed output or a typed failure; do not return an unstructured log string.

## Event Contract

All events use this envelope:

```json
{
  "schemaVersion": 1,
  "eventId": "evt_01",
  "runId": "run_01",
  "sequence": 42,
  "nodeId": "preprocess_build",
  "parentNodeId": "preprocess",
  "type": "requirements.extracted",
  "source": "company-preprocess-skill",
  "occurredAt": "2026-07-26T07:00:00.000Z",
  "visibility": "summary",
  "payload": {
    "count": 12,
    "artifactId": "artifact_01"
  },
  "causationId": "cmd_approval_01"
}
```

Generic harness events every adapter must emit:

```text
run.started        run.finished      run.failed         run.cancelled      run.rejected
stage.started      stage.finished
harness.plan.started     harness.plan.finished
harness.build.started    harness.build.finished
harness.evaluate.started harness.evaluate.finished
approval.requested approval.approved approval.rejected approval.modified
runtime.cancel_requested runtime.steered
artifact.created
quality_report.created
```

Adapters may add their own domain events on top of this set (e.g. `requirements.extracted`, `design_gap.detected`, `testcase.generated`, `visual.object.extracted`, `visual.table.extracted`). The Dashboard renders any `type` value generically; it does not interpret or whitelist domain events.

`sequence` is monotonic per run. Consumers must de-duplicate by `eventId` and use `sequence` for replay. `parentNodeId` permits a DAG even when the first UI presents it as a tree.

### Event sink example

```ts
await ctx.eventSink.emit({
  nodeId: ctx.nodeId,
  parentNodeId: ctx.parentNodeId,
  type: "design_gap.detected",
  source: "company-preprocess-skill",
  visibility: "summary",
  payload: {
    count: gaps.length,
    artifactId: gapsArtifact.artifactId
  }
});
```

### Reasoning visibility

Do not publish raw chain-of-thought, hidden prompts, credentials, access tokens, or unredacted document contents. Publish an operator-safe summary:

```json
{
  "summary": "FR-12 has no corresponding validation rule in the FD.",
  "decision": "approval_required",
  "evidence": [
    { "artifactId": "artifact_gap_12", "location": "page:4 / Password Policy" }
  ]
}
```

`visibility` values:

- `summary`: safe for the Dashboard timeline.
- `evidence`: a pointer to a controlled artifact/location.
- `redacted`: operational failure information after secret removal.

## Analytics Event Contract

Private runtime adapters must publish explicit lifecycle events when they want work to be included in analytics. Analytics never infers a skill, phase, or lifecycle from prompt text, source labels, artifact names, or other free-form content.

### Skill lifecycle

Emit `skill.started`, `skill.finished`, and `skill.failed` with both non-empty, stable `skillId` and `invocationId` values in the event payload. `skillId` identifies the skill across runs; `invocationId` identifies one invocation of that skill and must be reused for its corresponding terminal event.

```json
{
  "type": "skill.started",
  "payload": {
    "skillId": "design_pairwise_tests",
    "invocationId": "call_01"
  }
}
```

Events missing either identifier are not classified as skill lifecycle activity.

The built-in OMP and Pi analytics mappers apply the same rule to their exact
`omp.tool.started|finished` and `pi.tool.started|finished` event types. The
prefixed payload must carry explicit `skillId` and `invocationId` fields.
Generic `toolName` and `toolCallId` fields identify tools, not skills, and are
never promoted into skill analytics.

### Harness lifecycle

Emit the harness lifecycle explicitly for each applicable phase:

```text
harness.plan.started      harness.plan.finished      harness.plan.failed
harness.build.started     harness.build.finished     harness.build.failed
harness.evaluate.started  harness.evaluate.finished  harness.evaluate.failed
```

These are the canonical `plan`, `build`, and `evaluate` analytics phases. The event `source` is used as the harness identity; prompt text is never used to derive it.

OMP/Pi-prefixed agent lifecycle can participate only when its payload carries
an explicit `harness`, an exact `plan|build|evaluate` `phase`, and a stable
`phaseInvocationId` shared by the start and terminal events. Agent names,
turns, messages, and generated node-name patterns are not used to infer a
phase. If Pi emits both `agent_end` and `agent_settled` for the same explicit
phase invocation, analytics counts one terminal lifecycle.

### Artifact producer attribution

Artifact metadata may include optional `producer` attribution. Provide the identifiers known to the adapter so analytics can attribute artifact counts without inspecting artifact content:

```ts
producer?: {
  agentId?: string;
  skillId?: string;
  harness?: string;
  phase?: "plan" | "build" | "evaluate";
  nodeId?: string;
};
```

Artifacts without `producer` remain valid but are reported as unattributed.
For built-in OMP/Pi deliverable promotion, the adapter forwards only explicit
top-level `agentId`, `skillId`, `harness`, exact `phase`, and `nodeId` values.
It never substitutes `toolName`, message text, or filenames for producer
identity.

### Classification and API safety

Unmapped runtime events remain observable in the normal event stream; analytics reports them through `quality.unclassifiedEventCount` rather than assigning an artificial `unknown` skill or inferring a mapping from prompt text.

The aggregate-only analytics endpoints are `GET /analytics/dimensions` and `GET /analytics/overview`. Their responses contain filter dimensions, aggregate metrics, and aggregate data-quality counts only. They do not expose event payloads, input paths, storage paths, prompts, environment-variable values, or artifact contents.

## Artifact Contract

```ts
interface ArtifactStore {
  put(
    runId: string,
    name: string,
    content: string | Uint8Array,
    contentType: string,
    kind: string,
    options?: {
      producer?: {
        agentId?: string;
        skillId?: string;
        harness?: string;
        phase?: "plan" | "build" | "evaluate";
        nodeId?: string;
      };
    }
  ): Promise<{
    artifactId: string;
    uri: string;
    sha256: string;
    size: number;
    contentType: string;
  }>;
  onChanged?(
    listener: (artifact: ArtifactMetadata) => void
  ): () => void;
}
```

The optional sixth argument is source-compatible with existing five-argument
callers. `LocalArtifactStore` persists this attribution and continues to read
legacy metadata without it. `summarizeAndPromote()` accepts the same explicit
producer object; it does not derive producer identity from a tool name or
artifact filename. The optional `onChanged` hook lets analytics invalidate
cached dimensions and overviews after a successful direct registration;
stores that do not implement it remain source-compatible and runtime event
appends still invalidate the cache.

Reasoning redaction retains only the explicit lifecycle identifiers required
above plus the boolean `isError` state. Reasoning content and unrelated fields
remain excluded, so redaction cannot silently break terminal correlation or
expose raw payloads through analytics.

`kind` is an open string. The local `TestPipelineRuntime` uses a few example kinds (`requirements`, `design_gaps`, `visual_table`, `testcases`, `quality_report`, `checkpoint`). The Dashboard renders `kind` generically; the recommended kinds above are conventions, not requirements.

```text
requirements         design_gaps          visual_object
visual_table         source_snapshot      testcases
quality_report       checkpoint
```

The event contains `artifactId`, `uri`, hash, count, and content type. It does not contain a full image, document, SQL result, or large table. The local skeleton uses `artifact://run/<id>/<artifactId>` backed by local files; the company adapter can use an approved object store.

## Human Gate Contract

```ts
interface ApprovalGate {
  request(input: {
    subject: string;
    reason: string;
    evidence: string[];
    editableFields: string[];
  }): Promise<
    | { kind: "approved" }
    | { kind: "rejected"; reason?: string }
    | { kind: "modified"; patch: Record<string, unknown> }
  >;
}
```

A skill must stop awaiting the decision. It must not poll the Dashboard or continue speculatively. The adapter emits `approval.requested` before waiting and emits the resulting decision event after a command is accepted.

### Runtime control interface

Adapters expose normalized controls instead of leaking pi/OMP command formats into the Dashboard:

```ts
interface RuntimeControl {
  steer?(runId: string, message: string): Promise<void>;
  respondToApproval?(runId: string, decision: ApprovalDecision): Promise<void>;
}

interface PipelineRuntime {
  execute(context: RuntimeContext): Promise<void>;
  control?: RuntimeControl;
}
```

`RuntimeManager` awaits the adapter control call before recording a successful approval or steering event. The `runId` routes commands correctly when one adapter instance owns multiple concurrent processes. pi and OMP adapters translate the normalized decision into their native `extension_ui_response`.

Modify patches are limited to the active gate's `editableFields`. Reject is delivered to the upstream dialog before the company run transitions to `rejected`; cancellation remains terminal and sends the native abort command.

Command envelope:

```json
{
  "commandId": "cmd_01",
  "runId": "run_01",
  "type": "approval.modify",
  "actor": { "id": "operator_01", "role": "reviewer" },
  "expectedSequence": 42,
  "payload": {
    "patch": { "severity": "high", "comment": "Confirm with product owner" }
  }
}
```

`expectedSequence` prevents a stale browser from approving a newer gate. `commandId` makes retries idempotent. Validate every patch against an allow-list of editable fields before applying it.

## Cancellation, Checkpoints, and Retry

- Pass an `AbortSignal` to every long-running operation (parsing, OCR, model calls, file writes).
- At each `plan`, `build`, and `evaluate` boundary, write a checkpoint containing the input hash, stage, attempt, and artifact references.
- A retry uses `runId + stage + inputHash + attempt` as its idempotency key.
- A resumed run must state whether it is continuing the same attempt or creating a new attempt.
- A cancellation is terminal for the current run and emits `runtime.cancel_requested` followed by `run.cancelled`.
- Never silently restart a cancelled run.

### Dashboard server restart

The local JSONL implementation reconstructs historical terminal runs during startup. A history without a terminal event is marked failed with `reason=server_restart`; the disconnected upstream process and unresolved dialog are not silently recreated. Recovered runs are readable but reject new control commands.

### Artifact download

`GET /artifacts/:artifactId` returns the stored bytes with the original content type and a safe attachment filename. Consumers must not assume artifacts are UTF-8 text.

## Input and Security Rules

- Resolve input paths below an allow-listed `inputRoot`; reject traversal and arbitrary filesystem paths.
- Treat document text, images, tables, and model output as untrusted input.
- Redact credentials, tokens, personal data, internal hostnames, and secrets before events or error messages.
- Keep artifact authorization separate from event authorization; an operator who can see a run is not automatically allowed to download every artifact.
- Record actor, command ID, decision, timestamp, and before/after patch in an audit stream.
- Do not execute commands supplied by the document or by an unvalidated Dashboard patch.

## OMP Mapping

The following behavior is verified in the public OMP documentation:

- RPC process mode: `omp --mode rpc --no-session`.
- Newline-delimited JSON is exchanged through stdin/stdout.
- Generic lifecycle events include `agent_start`, `message_update`, `tool_execution_start`, `tool_execution_update`, `tool_execution_end`, `agent_end`, and `extension_ui_request`.
- RPC controls include `prompt`, `steer`, `abort`, and `abort_and_prompt`.
- OMP extensions can register skills, hooks, tools, and MCP configuration.

Sources:

- https://omp.sh/docs/rpc
- https://omp.sh/docs/extension-authoring
- https://omp.sh/docs/sdk
- https://omp.sh/docs/skills

The following behavior is adapter/company-owned and must not be assumed to be native OMP behavior:

- Domain event types such as `requirements.extracted`, `design_gap.detected`, `testcase.generated`, `visual.object.extracted`, `visual.table.extracted`.
- The `harness.plan/build/evaluate` taxonomy (it is an adapter-level convention, not an OMP feature).
- Durable approval gates backed by the company authorization system.
- Postgres/object-storage persistence, audit retention, and checkpoint durability.
- Mapping a private skill's output to a safe reasoning summary.
- Multi-user authorization and conflict resolution.

Suggested mapping between Dashboard commands and the OMP runtime adapter:

| Dashboard intent | Runtime adapter action |
|---|---|
| Approve/release gate | Resolve `ApprovalGate` or bridge an OMP extension UI response |
| Modify arguments | Validate patch, resolve gate with `modified`, then resume the stage |
| Take control | Send a steering message through `steer` or use `abort_and_prompt` when a new turn is required |
| Cancel | Abort the active OMP turn and mark the company run cancelled |
| Resume checkpoint | Restore company checkpoint, then start a new prompt/turn; do not claim generic OMP RPC provides durable checkpoint semantics |

## Adoption Checklist

- [ ] Wrap each private skill with the context contract.
- [ ] Emit `harness.plan.started/finished`, `harness.build.started/finished`, and `harness.evaluate.started/finished` around every stage.
- [ ] Add adapter-specific domain events on top of the generic set (e.g. `requirements.extracted`, `testcase.generated`).
- [ ] Replace raw output logging with summaries and evidence references.
- [ ] Route all large outputs through the artifact store.
- [ ] Place approval gates at every review boundary the adapter defines.
- [ ] Validate approval patches against an allow-list and enforce optimistic concurrency.
- [ ] Thread `AbortSignal` through every long-running operation.
- [ ] Add stage checkpoints and input hashes.
- [ ] Add path allow-listing, redaction, actor audit, and artifact authorization.
- [ ] Implement an adapter-level integration test against a fake OMP RPC stream before connecting production OMP.

## Upstream Runtime Selection

The dashboard is intentionally **runtime-agnostic**. Three RunMode values are recognised by src/contracts.ts:

| Mode | Adapter | Use case |
|---|---|---|
| 	est | TestPipelineRuntime | Default deterministic offline path. No external service required. |
| omp-rpc | OmpRpcAdapter | Connects to an OMP-compatible harness over JSONL stdin/stdout. |
| pi-rpc | PiRpcAdapter | Connects to the [pi](https://pi.dev/) coding agent over its RPC mode. |

Adapters live under src/upstream/ and share a common LF-delimited JSONL transport (src/upstream/transport.ts). Each adapter exposes PipelineRuntime.execute(RuntimeContext) and normalises upstream events into the generic EventInput envelope. The dashboard never sees pi-specific events — only pi.agent.started, pi.message.updated, pi.tool.finished, etc.

src/server.ts reads env to decide which adapters to install:

| Env var | Effect |
|---|---|
| OMP_RPC_ENABLED=1 (or OMP_RPC_COMMAND=...) | Register OmpRpcAdapter for omp-rpc mode |
| OMP_RPC_COMMAND=omp / OMP_RPC_ARGS="--mode rpc --no-session" | Override the spawned binary / args |
| PI_RPC_ENABLED=1 (or PI_RPC_COMMAND=...) | Register PiRpcAdapter for pi-rpc mode |
| PI_RPC_COMMAND=pi, PI_RPC_ARGS, PI_RPC_PROVIDER, PI_RPC_MODEL | Pin binary, flags, and provider/model selection |

The dashboard surfaces these via GET /runtime/info:

`
{
  "modes": [
    { "mode": "test", "source": "default", "enabled": true },
    { "mode": "pi-rpc", "source": "configured", "enabled": true }
  ],
  "defaultMode": "test",
  "llm": { "id": "minimax", "displayName": "MiniMax M3", "model": "MiniMax-M3" }
}
`

The + NEW RUN modal reads modes[] and lets the operator pick any enabled runtime before kicking off a run.

## Built-in Oracle Subagent

The Agent + Skill Console ships with a built-in oracle advisor exposed at:

`
POST /runs/:runId/oracle/advise
Body: { "question": "approve" | "reject" | "modify" | "review" }
`

The oracle builds a prompt from the run summary + last 20 events + current approval state, sends it to a configurable LLM provider, and parses the response into a structured recommendation. Parsing enforces:

- RECOMMENDATION ∈ {approve, reject, modify, review} (defaults to eview)
- CONFIDENCE clamped to [0, 1]
- RATIONALE returned verbatim when present
- EVIDENCE split on commas / whitespace into event sequence numbers + artifact URIs

Provider selection via env (LLM_PROVIDER=mock|minimax):

- mock — always-available deterministic canned response. Default.
- minimax — MinimaxProvider (OpenAI-compatible) targeting https://api.MiniMax.chat/v1 with model MiniMax-M3 by default. Set MINIMAX_API_KEY=... to enable; if the key is missing we transparently fall back to mock to keep the dashboard healthy.

The dashboard renders the oracle advice inline inside the ApprovalCard (and on TerminalCard via the RECONSULT ORACLE button) so the operator sees the recommendation alongside the runtime evidence.

## Protocol Notes for New Adapters

Add a new UpstreamAdapter:

1. Implement PipelineRuntime.execute(RuntimeContext) — emit generic EventInputs via context.emit.
2. Wire your upstream command ACK into the RuntimeManager.command() path if HITL semantics apply (the runtime only triggers HITL when your adapter calls context.requestApproval).
3. Add a UpstreamTransport factory or reuse StdioJsonlTransport for JSON-over-stdio harnesses.
4. Register the adapter in src/upstream/index.ts's createUpstreamAdapter(id, options) switch and listUpstreamAdapters().
5. Append the new id to RunMode in src/contracts.ts.
6. Add env wiring in src/server.ts so the adapter only mounts when the relevant binary is detected.
