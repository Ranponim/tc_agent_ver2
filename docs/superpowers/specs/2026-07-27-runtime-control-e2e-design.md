# Runtime Control E2E Design

## Goal

Make the generic Agent + Skill Console reliably observe and control real pi and OMP RPC runs end to end. Authentication and authorization remain owned by the existing pi/OMP execution environment; this change does not add a Dashboard identity system.

## Scope

This change covers:

- A runtime-agnostic control interface shared by pi, OMP, and future adapters.
- Upstream dialog-to-approval mapping for both pi and OMP.
- Approve, reject, modify, take-control, and cancel command delivery.
- Approval patch allow-list validation.
- Ordered event and artifact persistence before run completion.
- Artifact-created notifications for automatically promoted outputs.
- Historical run reconstruction after a server restart.
- Binary-safe artifact downloads.
- Protocol-level integration tests and Dashboard control-flow tests.

This change does not cover:

- New login, user, role, session, or permission storage.
- Resuming a live upstream process after the Dashboard server restarts.
- Durable restoration of an unresolved upstream dialog.
- Vendor-specific UI embedded directly in the Dashboard.

## Architecture

### Runtime control boundary

`PipelineRuntime` remains responsible for execution. A new optional runtime control interface is added so `RuntimeManager` can deliver commands without checking concrete adapter types.

The interface accepts normalized control operations:

- `steer(message)`
- `respondToApproval(request)`

An approval response contains the upstream dialog identity, the normalized decision, and the validated patch. Adapters translate it into the native pi or OMP RPC command.

Adapters that do not expose a control method return a typed unsupported-control error. `RuntimeManager` records a control event only after the adapter accepts the operation, so a displayed success means the command was actually handed to the active adapter.

### Approval lifecycle

When an adapter receives an interactive upstream request:

1. It normalizes the request and captures the upstream dialog ID, method, options, prefill, and editable fields.
2. It calls `RuntimeContext.requestApproval()`.
3. `RuntimeManager` emits `approval.requested`, moves the run to `waiting_approval`, and blocks the adapter.
4. Dashboard commands are validated against the current gate and event sequence.
5. Modify patches are rejected when any field is outside `editableFields`.
6. The decision is returned as data for approve, reject, and modify. Cancellation remains a cancellation exception because it terminates execution.
7. The adapter translates the normalized result into an upstream response and continues waiting for normal agent completion.

Reject is not converted into a run-level exception before the adapter responds. After sending a native rejected/cancelled dialog response, the adapter terminates the company run as `rejected`.

For input/editor/select dialogs, a modified patch must contain the field named by the normalized method. Confirm dialogs use a boolean confirmation. A plain approval uses the upstream prefill or the adapter's method-appropriate default.

### Take control

`runtime.take_control` calls the active adapter's `steer(message)` method. Only after the adapter accepts the command does `RuntimeManager` append `runtime.steered`.

If the run is currently waiting at an approval gate, take-control does not silently resolve that gate. The operator must separately approve, reject, modify, or cancel it. This prevents a steering note from being mistaken for a dialog answer.

### Cancellation

Cancellation continues to abort the shared `AbortSignal`. Each adapter sends its native abort command, closes the transport, waits for termination, and causes the run to emit `run.cancelled`.

Repeated commands remain idempotent within the active server process through `commandId`. Reconstructed historical runs are terminal and do not accept new control commands.

## Event and artifact ordering

Each adapter maintains an internal queue of asynchronous event writes and artifact promotion tasks.

For every upstream event:

1. Build the safe normalized payload.
2. Promote eligible deliverables.
3. Emit the normalized upstream event with promoted artifact metadata attached.
4. Emit one `artifact.created` event per promoted artifact.

Agent completion does not resolve `execute()` until the queue is drained. Therefore `run.finished` is always sequenced after the final normalized event and all artifact-created events.

Promotion failure emits a redacted adapter error event and fails the run when persistence integrity cannot be guaranteed. Raw chain-of-thought and credentials remain excluded by the existing summarizer.

## Run reconstruction

On initialization, `RuntimeManager` reads persisted run IDs and their event histories. The event store gains a run-ID listing operation.

For each history:

- Reconstruct mode, input path, timestamps, current node, artifacts, and the terminal status.
- Preserve completed, failed, rejected, and cancelled runs.
- Convert histories ending in `running` or `waiting_approval` into `failed` with an explicit restart-disconnection reason.
- Append a `run.failed` recovery event once so replay and summary agree.
- Do not recreate an upstream process, approval promise, or command target.

Historical terminal records are readable through run, event, and artifact endpoints. Control commands against them return a conflict response.

## Artifact delivery

`GET /artifacts/:artifactId` returns raw bytes with:

- The stored `Content-Type`.
- `Content-Length`.
- A safe `Content-Disposition` filename.
- Artifact ID, kind, and SHA-256 response headers where practical.

The Dashboard's existing artifact links continue to work for text, JSON, images, PDFs, and other binary formats.

## Dashboard behavior

The Dashboard remains protocol-agnostic.

- It renders the normalized approval state.
- Modify fields are generated from `editableFields` rather than always sending `reviewerNote`.
- Confirm/select/input/editor gates receive method-appropriate controls.
- Take Control remains a separate note field and does not dismiss an approval card.
- A 409 stale-sequence response causes a run/event refresh and shows the operator that state changed.
- Artifact lists refresh on `artifact.created` and terminal events.

No raw pi or OMP command format is exposed to React components.

## Error handling

- Unsupported control: HTTP 409 with a clear adapter capability message.
- Stale `expectedSequence`: HTTP 409; no command is sent.
- Invalid modify field: HTTP 400 listing the allowed fields.
- Missing value for an input/select/editor modification: HTTP 400.
- Transport send failure: no success event is appended; the API returns an error and the run remains inspectable.
- Server restart during an active run: reconstructed as failed, never silently resumed.
- Artifact persistence or event append failure during upstream draining: run fails with a redacted operational message.

## Testing

Tests follow red-green-refactor cycles.

### Runtime tests

- Reject returns a decision to the adapter before the run becomes rejected.
- Modify rejects fields outside the gate allow-list.
- Take Control invokes the generic adapter control interface.
- Take Control does not settle an active gate.
- Commands against terminal or reconstructed runs fail.

### Adapter integration tests

For both pi and OMP fake transports:

- Interactive request produces `approval.requested`.
- Approve sends a method-appropriate native response.
- Reject sends a native rejected/cancelled response and ends as rejected.
- Modify sends the validated operator value.
- Take Control sends native `steer`.
- Cancel sends native abort.
- Final upstream events and promoted artifacts are persisted before `run.finished`.

### Persistence and API tests

- Restart reconstructs terminal histories.
- Interrupted histories become failed with a recovery event.
- Historical artifacts remain listable and downloadable.
- Binary bytes and content type are preserved.

### Dashboard tests

- SSE approval events expose the decision card.
- Editable fields produce the expected patch.
- Take Control does not hide the gate.
- Stale command responses trigger refresh.
- Artifact-created events refresh the artifact list.

## Success criteria

- Test, pi-rpc, and omp-rpc use the same Dashboard command API.
- Every displayed control success corresponds to an accepted adapter operation.
- Approve, reject, modify, steer, and cancel complete their protocol round trip in automated integration tests.
- `run.finished` cannot precede queued upstream events or promoted artifacts.
- Restarted servers expose historical runs and explicitly fail interrupted ones.
- Binary artifacts download without UTF-8 conversion.
- Existing unit tests, TypeScript checks, and Dashboard production build pass.
