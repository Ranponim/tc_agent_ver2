# Skill Integration Contract

## Purpose

This document is the integration contract between the Agent + Skill Console and an upstream runtime. The Dashboard never imports or executes a skill. A runtime adapter owns process execution, event publication, artifact storage, and any supported human gates.

The default `test` runtime is deterministic and offline. The production-facing adapters normalize their own protocol events into the Console event contract, so the Dashboard remains independent of OMP, Pi, and Cline implementation details.

## Core Runtime Contract

Every adapter implements `PipelineRuntime.execute(RuntimeContext)`. It receives the run ID, prompt, input path, event emitter, artifact store, approval callback, and an `AbortSignal`.

- Emit events through the supplied emitter; never write directly to Dashboard storage.
- Use the artifact store for large outputs and reference the artifact from events.
- Check the abort signal throughout long work and make cancellation terminal.
- Emit operator-safe summaries only. Do not publish hidden reasoning, prompts, credentials, tokens, or unredacted document contents.
- `sequence` is monotonic per run. Consumers de-duplicate by `eventId` and use `sequence` for replay.

Generic lifecycle events are `run.started`, `run.finished`, `run.failed`, `run.cancelled`, `run.rejected`, `stage.started`, `stage.finished`, `approval.*`, `runtime.cancel_requested`, `runtime.steered`, and `artifact.created`. Adapters may additionally emit domain-specific and runtime-specific event types.

## Upstream Runtime Selection

The supported `RunMode` values are:

| Mode | Adapter | Use case |
|---|---|---|
| `test` | `TestPipelineRuntime` | Default deterministic offline path. |
| `omp-rpc` | `OmpRpcAdapter` | OMP-compatible JSONL RPC process. |
| `pi-rpc` | `PiRpcAdapter` | Pi coding-agent JSONL RPC process. |
| `cline-cli` | `ClineCliAdapter` | One non-interactive Cline CLI run using JSONL output. |

Adapters live under `src/upstream/` and share the newline-delimited JSONL transport in `src/upstream/transport.ts`. `GET /runtime/info` reports the configured runtime modes. The New Run modal consumes that response rather than assuming a fixed list; `test` remains the default when no external mode is selected.

`src/server.ts` reads configuration at startup. For each enable flag, `1`, `true`, and `yes` enable it; `0`, `false`, and `no` explicitly disable it. Supplying a custom command auto-enables that adapter unless an explicit false-like flag overrides it.

| Variables | Effect |
|---|---|
| `OMP_RPC_ENABLED`, `OMP_RPC_COMMAND`, `OMP_RPC_ARGS` | Enable/configure OMP. Its default invocation is `omp --mode rpc --no-session`. |
| `PI_RPC_ENABLED`, `PI_RPC_COMMAND`, `PI_RPC_ARGS`, `PI_RPC_PROVIDER`, `PI_RPC_MODEL` | Enable/configure Pi. Its default invocation is `pi --mode rpc --no-session`. |
| `CLINE_CLI_ENABLED`, `CLINE_CLI_COMMAND`, `CLINE_CLI_ARGS` | Enable/configure Cline. Its default command is `cline`. |
| `AGENT_CWD` | Optional working directory supplied to OMP, Pi, and Cline child processes. Cline also receives it as a CLI argument. |

## Cline CLI Contract

`cline-cli` is a deliberately one-shot, non-interactive runtime. When `CLINE_CLI_ARGS` is unset and `AGENT_CWD` is set, its default launch is:

```text
cline --json --yolo --timeout 600 --cwd <AGENT_CWD> <prompt>
```

Without `AGENT_CWD`, the `--cwd <AGENT_CWD>` pair is omitted. Setting `CLINE_CLI_ARGS` replaces the complete default argument list; the adapter still appends `--cwd <AGENT_CWD>` when configured, followed by the prompt. The prompt is always the final argument and is passed as one argument, never through a shell. On Windows, a standard npm command shim is resolved to its Node entry point and remains shell-free.

Cline exposes no Dashboard steering or approval/HITL controls. Cancellation kills the process with `SIGTERM`; the adapter does not write an interactive abort command to Cline stdin. The adapter succeeds only after a `run_result` with `finishReason: "completed"`. A non-completed result, JSONL parse failure, launch failure, or process exit before `run_result` fails the run. In every case, already queued normalized events are drained before execution returns.

## Stream Event Mapping and Persistence

All adapters use the ordered-emission boundary, preserving upstream arrival order before events are stored. OMP and Pi payloads are summarized and may be promoted to artifacts. Cline preserves its supported normalized payloads exactly, except for required redaction.

### OMP and Pi RPC mappings

| Upstream event family | OMP event | Pi event |
|---|---|---|
| Agent lifecycle | `agent_start` -> `omp.agent.started`; `agent_end` -> `omp.agent.finished` | `agent_start`/`agent_end`/`agent_settled` -> `pi.agent.started`/`pi.agent.finished`/`pi.agent.settled` |
| Messages | `message_update` -> `omp.message.updated` | `message_start`/`message_update`/`message_end` -> `pi.message.started`/`pi.message.updated`/`pi.message.finished` |
| Tools | `tool_execution_start`/`update`/`end` -> `omp.tool.started`/`omp.tool.updated`/`omp.tool.finished` | `tool_execution_start`/`update`/`end` -> `pi.tool.started`/`pi.tool.updated`/`pi.tool.finished` |
| Extension UI | Valid `extension_ui_request` -> `omp.extension_ui.requested`; unsupported UI -> `omp.extension_ui.notice` | Valid `extension_ui_request` -> `pi.extension_ui.requested`; unsupported UI -> `pi.extension_ui.notice` |
| Other supported events | -- | Turns, bash output, queue updates, compaction, retries, and extension errors retain their corresponding `pi.*` type. |

OMP suppresses protocol `response` records, the `hub`/`wait` tool-update noise, and events whose payload is only redacted reasoning. Pi and OMP complete on their documented terminal events or a clean process exit: OMP on `agent_end`; Pi on `agent_settled` or `agent_end`. Parse errors and non-zero exits fail either run.

### Cline JSONL mappings

| Cline JSONL record | Dashboard event | Stored payload |
|---|---|---|
| `hook_event` / `agent_start` or `agent_end` | `cline.agent.started` or `cline.agent.finished` | Empty lifecycle payload. |
| `agent_event` / `usage` or `done` | `cline.usage` or `cline.agent.done` | Usage summary or empty payload. |
| `agent_event` / `content_start` reasoning | `cline.thinking.delta` | Safe reasoning summary; redacted reasoning stays redacted. |
| `agent_event` / `content_end` reasoning | `cline.thinking.finished` | Safe final reasoning summary. |
| `agent_event` / `content_start` text | `cline.message.delta` | Exact `delta` plus optional `accumulated` text. |
| `agent_event` / `content_end` text | `cline.message.finished` | Exact authoritative `content`. |
| `agent_event` / `content_start` tool | `cline.tool.started` | Tool name and recursively sanitized input. |
| `agent_event` / `content_end` tool | `cline.tool.finished` | Recursively sanitized output and optional duration. |
| `run_result` | `cline.run.finished` | Final text, finish reason, and usage summary. |

Unknown Cline records are not turned into invented events. Structured `env`, secret, API-key, token, password, credential, authorization, and cookie fields are redacted recursively before storage.

## Live Output, Activity Log, and Raw Events

Live Output is a replay-safe projection of persisted events, not a second upstream stream. It maintains logical thinking, message, tool, usage, and final-result records and tracks processed event IDs, so replaying a duplicate event does not duplicate output.

- Text and thinking deltas append exactly as received, including whitespace, newlines, and Unicode.
- An authoritative end event replaces the accumulated content. If it differs, the projection records `stream.content_mismatch` with only the adapter, content kind, lengths, and hashes; it never stores either content value in the diagnostic.
- Tool starts and ends become running, completed, or error tool records. Final results derive from run completion, Cline `run_result`, or a completed/settled upstream agent.
- Redacted reasoning is never rendered in Live Output.

The Dashboard exposes the projection in the accessible **Live Output** region. Its **Activity Log** default-denies high-volume stream noise: message/thinking deltas and updates, tool updates, bash output, and queue updates do not appear there by default. It retains lifecycle, tool boundaries, approvals, errors, retries, compaction, artifacts, usage, and terminal events. Enabling **Raw events** displays every persisted normalized event, including stream noise. Selecting an Activity Log event retains the event and node inspector behavior.

## Approvals, Steering, and Cancellation

OMP and Pi bridge valid upstream extension UI dialogs (`confirm`, `select`, `input`, and `editor`) to the Dashboard approval gate. The runtime waits for an approved, modified, rejected, or cancelled decision before continuing. A rejected decision rejects the run; cancellation is terminal.

OMP has one additional gate: `tool_execution_start` with `toolName: "hub"` and `op: "wait"`. It is presented as a confirm-style Dashboard approval. Its result is sent upstream with a `steer` command: approval sends `Approved`; modification sends the supplied value when present; rejection and cancellation send a rejection message. The associated hub wait update remains suppressed as stream noise.

Dashboard take-control uses `steer` for active OMP and Pi sessions. Cancelling OMP or Pi sends native `abort` and closes the transport. Cline supports neither steering nor approval and cancels only through `SIGTERM`.

## Built-in Oracle Subagent

`POST /runs/:runId/oracle/advise` accepts `{ "question": "approve" | "reject" | "modify" | "review" }`. The oracle builds a prompt from the run summary, the last 20 events, and current approval state, then returns a structured recommendation. Recommendation values are constrained to `approve`, `reject`, `modify`, or `review`; confidence is clamped to `[0, 1]`; evidence is parsed as event sequence numbers and artifact URIs.

| Variable | Effect |
|---|---|
| `LLM_PROVIDER` | Empty or `mock` selects the deterministic offline provider. `openai-compatible` selects the OpenAI-compatible provider. |
| `OPENAI_API_KEY` | Required to activate the OpenAI-compatible provider. If absent, the application safely falls back to the deterministic mock provider. |
| `OPENAI_BASE_URL` | Optional API base URL for the OpenAI-compatible provider. |
| `OPENAI_MODEL` | Optional model override; default: `gpt-4o-mini`. |

Never put credentials, private endpoint values, or unredacted provider responses in source control, events, artifacts, or this document.

## Protocol Notes for New Adapters

1. Implement `PipelineRuntime.execute(RuntimeContext)` and emit generic `EventInput` values through `context.emit`.
2. Add control plumbing only when the upstream protocol supports it; HITL is triggered only if the adapter calls `context.requestApproval`.
3. Reuse `StdioJsonlTransport` for JSON-over-stdio protocols, or provide an equivalent transport implementation.
4. Register the adapter in `src/upstream/index.ts`, append its mode to `RunMode` in `src/contracts.ts`, and add startup configuration in `src/server.ts`.
5. Add fake-stream integration coverage for normalization, ordering, completion, cancellation, and supported controls before connecting a real runtime.
