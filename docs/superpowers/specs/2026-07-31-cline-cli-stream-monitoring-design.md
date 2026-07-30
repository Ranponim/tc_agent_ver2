# Cline CLI Integration and Stream Monitoring Design

**Date:** 2026-07-31
**Status:** Approved

## Goal

Reproduce the company-local dashboard changes in this repository and extend them
with unified real-time output monitoring.

The change adds the company Cline CLI as a third upstream runtime, standardizes
the Oracle on an OpenAI-compatible provider, propagates the configured agent
working directory to every runtime, supports OMP hub-based approval gates, and
replaces the existing Event Timeline with a useful split between live content
and operational activity.

## Scope

The implementation includes:

- A `cline-cli` run mode backed by the company-supported `cline --json` command.
- One-shot Cline execution with stdout JSONL, automatic approval, process
  cancellation, terminal result handling, and no steering or interactive HITL.
- Real-time thinking and message accumulation for OMP, Pi, and Cline.
- Completion-event reconciliation for all accumulated content.
- A `Live Output` view and filtered `Activity Log` replacing Event Timeline.
- A diagnostic Raw Events view over the persisted event stream.
- OMP hub wait-event conversion into dashboard approval gates.
- `cwd` and process termination support in the shared transport.
- `AGENT_CWD` propagation to Cline, OMP, and Pi.
- Replacement of the MiniMax-specific Oracle wrapper with direct
  OpenAI-compatible configuration.
- `.env` loading for local API development.
- In-place run-list refreshes that preserve item order.
- Automated tests and integration documentation updates.

The implementation does not add ACP support, multi-turn Cline sessions, Cline
steering, or Cline HITL. The company Cline executable supports `--json` only.

## Architecture

### Runtime adapters

OMP and Pi remain bidirectional RPC adapters. They keep a child process alive,
send prompt, steering, abort, and approval response commands over stdin JSONL,
and receive events over stdout JSONL.

Cline is a one-shot adapter:

```text
cline --json --yolo --timeout 600 --cwd <AGENT_CWD> "<prompt>"
```

The prompt is passed as the final command-line argument. The dashboard reads
stdout JSONL until the Cline terminal result arrives. Runtime cancellation sends
`SIGTERM` to the child process. The adapter exposes neither steering nor
approval-response controls.

`StdioJsonlTransport` remains the shared process and JSONL boundary. It gains:

- an optional `cwd` spawn option;
- `kill(signal?)` on the transport contract and implementations;
- preservation of the existing stdin `send()` behavior for OMP and Pi.

### Event persistence and presentation

All normalized upstream events, including stream deltas, remain append-only in
the event store. This preserves replay, SSE reconnection, and diagnostics.

Presentation is split into two projections over the same stored stream:

- `Live Output` combines deltas into logical thinking, message, tool, final
  result, and usage records.
- `Activity Log` shows operationally meaningful events and hides content noise.
- `Raw Events`, behind a diagnostic toggle, shows all persisted events and
  payloads without the Activity Log filter.

The existing Event Timeline component is removed rather than maintained as a
fourth overlapping view.

## Runtime modes and configuration

`RunMode` and dashboard `RunMode` add `cline-cli`. `UpstreamAdapterId` also adds
`cline-cli`, and the upstream factory registers `ClineCliAdapter`.

Runtime registration uses:

| Variable | Meaning |
| --- | --- |
| `CLINE_CLI_ENABLED` | Enables the Cline executor when true-like |
| `AGENT_CWD` | Working directory passed to all configured adapters |
| `OMP_RPC_ENABLED` | Enables the OMP RPC executor |
| `PI_RPC_ENABLED` | Enables the Pi RPC executor |

The server constructs the Cline command with fixed JSON, automatic-approval,
and timeout arguments. A prompt supplied by `POST /runs` is appended at
execution time, not baked into the executor instance.

OMP and Pi preserve their current command overrides. They receive `cwd` through
the transport spawn option and also receive their CLI `--cwd` argument when
supported by the configured company binaries.

## Cline event normalization

Cline stdout uses outer `agent_event`, `hook_event`, and `run_result` records.
For `agent_event`, normalization dispatches on `event.type` and
`event.contentType`.

### Content streaming

| Cline event | Normalized purpose |
| --- | --- |
| `content_start` + `reasoning` | Thinking delta |
| `content_end` + `reasoning` | Completed thinking content |
| `content_start` + `text` | Message delta |
| `content_end` + `text` | Completed message content |
| `content_start` + `tool` | Tool execution start |
| `content_end` + `tool` | Tool execution completion |
| `usage` | Token and cost usage |
| `done` | Agent-loop completion observation |
| `run_result` | Authoritative run result and terminal signal |

Despite its name, the company Cline `content_start` event is emitted repeatedly
for streamed word fragments. The adapter emits normalized delta events for
real-time monitoring. It does not emit each delta as a separate completed
message.

`content_end` is the authoritative completed content event. The Live Output
projection replaces its accumulated buffer with the complete value carried by
the end event.

`run_result.text` is the authoritative final result. Usage is read from the
latest `agent_event` usage record and/or `run_result.usage`.

### Lifecycle and completion

Hook events such as agent start and end are normalized into Cline lifecycle
events where they provide useful operational state.

`run_result` is the Cline terminal event. A result with
`finishReason === "completed"` completes the runtime after the ordered event
queue drains. A non-completed finish reason fails the run. A child-process exit
before a terminal result fails the run even when its exit code is zero, because
the execution result cannot be proven complete.

If the runtime is cancelled, the adapter sends `SIGTERM`, drains already queued
events, and surfaces `RunCancelledError`.

## Unified stream parsing

The Live Output projection uses a pure event reducer so that initial replay and
live SSE updates produce identical state.

### OMP and Pi

OMP and Pi share the same assistant message structure under `message_update`.

| Assistant event | Reducer action |
| --- | --- |
| `thinking_start` | Open a thinking record |
| `thinking_delta.delta` | Append to the current thinking buffer |
| `thinking_end.content` | Replace the buffer with authoritative content |
| `text_start` | Open a message record |
| `text_delta.delta` | Append to the current message buffer |
| `text_end.content` | Replace the buffer with authoritative content |

Tool calls are derived from tool lifecycle events and, where required for the
authoritative final state, from `agent_end.messages[].content` entries whose
type is `toolCall`.

The final result is the last assistant message carried by `agent_end`. Usage is
read from the terminal assistant message usage data.

### Cline

| Cline content event | Reducer action |
| --- | --- |
| `content_start` reasoning | Append `.reasoning` to thinking |
| `content_end` reasoning | Replace thinking with `.reasoning` |
| `content_start` text | Append `.text` to message |
| `content_end` text | Replace message with `.text` |
| `content_start` tool | Open/update a tool record from tool name and input |
| `content_end` tool | Complete the tool record with output and duration |

The reducer de-duplicates events by `eventId`. This is required because SSE
reconnection can replay events already present in the initial event list.

Delta concatenation must preserve whitespace, newlines, Unicode, and Korean
text exactly. It must not trim individual fragments.

### End-event reconciliation

For each thinking or message record, the reducer compares the concatenated
delta value to the corresponding authoritative end content before replacement.

- A match confirms a valid stream.
- A mismatch records a `stream.content_mismatch` diagnostic with content type,
  adapter, and length/hash evidence.
- A mismatch does not fail the run; the authoritative end content wins.

Diagnostics must not include raw reasoning content or secret-bearing payloads.

## OMP hub approval handling

OMP introduces a second dialog source in addition to `extension_ui`:

```ts
type DialogSource = "extension_ui" | "hub";
```

A hub approval gate is recognized only when:

```text
event.type == "tool_execution_start"
event.toolName == "hub"
event.op == "wait"
```

It becomes a confirm dialog with the tool call ID as its stable dialog ID and a
generic human-approval title and message.

Repeated `tool_execution_update` records for `hub/wait` are excluded from the
timeline projections. Normalized OMP payloads containing only
`{ reasoning: "[redacted]" }` are also discarded.

Dashboard decisions are translated to OMP steering commands:

| Decision | Steering message |
| --- | --- |
| Approved | `Approved` |
| Modified with string | The supplied string |
| Modified without string | `Approved with modifications` |
| Rejected | `REJECTED: <reason>` |
| Cancelled | `REJECTED: cancelled by operator` |

Regular extension UI dialogs continue to use `extension_ui_response`.

## Dashboard design

### Live Output

Live Output presents:

- current and completed thinking;
- current and completed assistant messages;
- tool calls with running/completed status, inputs, outputs, and duration;
- final result;
- latest usage totals.

Each logical record updates in place as deltas arrive. An end event marks the
record complete and replaces the accumulated value with authoritative content.
Reasoning remains subject to the existing redaction policy.

### Activity Log

Activity Log includes, by default:

- run and agent start, completion, cancellation, and failure;
- tool start and completion;
- approval requests and decisions;
- parse/runtime errors, retries, and compaction;
- artifact creation;
- usage and final-result events.

It excludes thinking deltas, text deltas, repeated tool updates, hub wait
updates, and redacted-only events.

### Raw Events

A Raw Events toggle switches the log to the complete normalized event stream.
It is a diagnostic representation, not a second persisted data source. Existing
payload redaction still applies.

### Run list stability

Run refreshes replace an existing run in place. Selecting or receiving updates
for a run must not move it to the top of the list. Newly created runs may still
be prepended.

## Oracle provider migration

The MiniMax-specific provider module and public exports are removed. Provider
construction directly uses the existing `OpenAICompatibleProvider`.

| Variable | Meaning |
| --- | --- |
| `LLM_PROVIDER` | `mock` or `openai-compatible` |
| `OPENAI_API_KEY` | Endpoint credential |
| `OPENAI_BASE_URL` | OpenAI-compatible `/v1` base URL |
| `OPENAI_MODEL` | Endpoint model identifier |

If `LLM_PROVIDER=openai-compatible` is requested without an API key, the server
falls back to the mock provider so the dashboard remains available.

The `dev:api` script loads `.env`. Secret-bearing `.env` files remain ignored
and are never committed. Documentation and examples contain placeholders only.

## Error handling

- Invalid JSONL fails an active upstream run through the existing parse-error
  callback.
- A missing executable or spawn failure fails the run with a redacted error.
- Cline non-completed results and premature exits fail the run.
- Cline steering and approval-response attempts return explicit unsupported
  control errors and do not append success events.
- OMP/Pi retain their existing RPC exit and abort semantics.
- Content mismatches are diagnostic and non-fatal.
- Artifact promotion and ordered-event drain behavior remain unchanged.
- Errors and diagnostics must not expose API keys, raw chain of thought, or
  internal secret-bearing environment values.

## Testing

### Unit tests

- Normalize representative Cline lifecycle, reasoning, text, tool, usage,
  completion, and result JSON records.
- Ignore or safely summarize unknown Cline records.
- Accumulate OMP/Pi thinking and text deltas and replace them on end.
- Accumulate Cline reasoning and text fragments and replace them on end.
- Preserve whitespace, newlines, Unicode, and Korean fragments.
- Detect duplicate event IDs.
- Detect content mismatch without failing the run.
- Combine tool start/update/end records.
- Filter Activity Log events and switch to Raw Events.
- Parse OMP hub wait dialogs and translate every decision type.
- Filter OMP hub wait updates and redacted-only payloads.
- Construct the OpenAI-compatible provider and mock fallback from environment.

### Adapter tests

- Spawn Cline with JSON, automatic approval, timeout, cwd, and prompt arguments.
- Complete only after a completed `run_result` and ordered drain.
- Fail on non-completed result, malformed JSON, premature exit, and spawn error.
- Cancel Cline with `SIGTERM`.
- Reject unsupported Cline control methods.
- Pass cwd to OMP and Pi while retaining stdin prompt/abort behavior.

### Integration and UI tests

- Register and advertise `cline-cli` when enabled.
- Start a Cline run through the API and replay its stored events.
- Produce identical Live Output from initial replay and incremental SSE.
- Preserve run ordering during refresh and live updates.
- Render completed content once while updating its logical row during streaming.
- Keep delta events out of Activity Log by default.
- Display lifecycle, tools, approvals, errors, artifacts, usage, and final result.
- Reveal all normalized events through Raw Events.

## Acceptance criteria

1. Cline runs from the dashboard using the company `--json` interface.
2. Cline cancellation terminates its process and reports a cancelled run.
3. OMP, Pi, and Cline show real-time thinking and message updates without
   creating one visible timeline row per token.
4. Completed content exactly reflects authoritative end events.
5. Event replay reconstructs the same Live Output as a live session.
6. Activity Log contains operational events and hides stream noise.
7. Raw Events exposes the redacted normalized stream for diagnosis.
8. OMP hub wait events produce a functional approval gate and steering reply.
9. All runtimes use `AGENT_CWD`.
10. The Oracle uses OpenAI-compatible environment variables or mock fallback.
11. Secrets are absent from committed files, runtime events, and diagnostics.
12. Type checks, backend tests, dashboard tests, and dashboard build pass.
