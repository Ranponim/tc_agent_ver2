# Runtime Control E2E Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make pi and OMP observation, human approval controls, artifact delivery, and restart recovery reliable through the generic Dashboard API.

**Architecture:** Extend the generic runtime contract with adapter control capabilities and normalized upstream dialog metadata. RuntimeManager owns gate validation and state transitions; adapters own native RPC translation and ordered event/artifact draining. Persisted JSONL histories reconstruct read-only terminal run records after restart.

**Tech Stack:** TypeScript 5.7, Fastify 5, React 19, Zod, Vitest, JSONL stdio RPC, SSE.

## Global Constraints

- Authentication and authorization remain owned by the existing pi/OMP execution environment.
- The Dashboard must not branch on pi- or OMP-specific protocols.
- No live process or unresolved dialog is silently resumed after server restart.
- Every production behavior is introduced through a failing test first.
- Raw chain-of-thought, credentials, and unredacted document contents must not be emitted.

---

## File structure

- `src/contracts.ts`: normalized control, approval, adapter, and event-store interfaces.
- `src/runtime.ts`: gate validation, command routing, terminal state, and run reconstruction.
- `src/upstream/dialog.ts`: shared normalization of dialog decisions into native response values.
- `src/upstream/omp.ts`: OMP RPC event, dialog, steer, abort, and drain behavior.
- `src/upstream/pi.ts`: pi RPC event, dialog, steer, abort, and drain behavior.
- `src/upstream/ordered-events.ts`: serial async event/artifact processing queue.
- `src/event-store.ts`: persisted run-ID discovery.
- `src/api.ts`: binary artifact response and structured errors.
- `dashboard/src/api.ts`: typed API errors for stale-state handling.
- `dashboard/src/App.tsx`: editable-field UI and refresh-after-conflict behavior.
- `tests/runtime-control.test.ts`: RuntimeManager control and validation behavior.
- `tests/upstream-omp.test.ts`: OMP protocol round trips and ordering.
- `tests/upstream-pi.test.ts`: pi protocol round trips and ordering.
- `tests/recovery.test.ts`: persisted run reconstruction.
- `tests/api.test.ts`: binary artifact response.
- `dashboard/src/App.test.tsx`: browser-side approval controls and refresh behavior.

---

### Task 1: Generic runtime control contract

**Files:**
- Modify: `src/contracts.ts`
- Create: `tests/runtime-control.test.ts`

**Interfaces:**
- Produces: `RuntimeControl`, `ApprovalResponseContext`, `PipelineRuntime.control?`, `EventStore.listRunIds()`.
- Consumes: existing `ApprovalDecision`, `RuntimeCommand`, and `UpstreamTransport`.

- [ ] **Step 1: Write the failing contract test**

Add a compile/runtime test that creates a `PipelineRuntime` with:

```ts
const runtime: PipelineRuntime = {
  execute: async () => undefined,
  control: {
    steer: async message => { steered.push(message); }
  }
};
await runtime.control?.steer("focus on coverage");
expect(steered).toEqual(["focus on coverage"]);
```

Also define a fake `EventStore` implementing `listRunIds()` and assert it returns persisted IDs.

- [ ] **Step 2: Run the focused test and confirm RED**

Run: `npx vitest run tests/runtime-control.test.ts`

Expected: TypeScript transform/type failure because `control` and `listRunIds` do not exist.

- [ ] **Step 3: Add the minimal interfaces**

Add:

```ts
export interface RuntimeControl {
  steer?(message: string): Promise<void>;
}

export interface PipelineRuntime {
  execute(context: RuntimeContext): Promise<void>;
  control?: RuntimeControl;
}

export interface EventStore {
  // existing methods
  listRunIds(): Promise<string[]>;
}
```

Keep approval responses inside the blocked `requestApproval()` call; do not add a second competing response path.

- [ ] **Step 4: Run focused test and typecheck**

Run: `npx vitest run tests/runtime-control.test.ts && npm run typecheck`

Expected: PASS.

---

### Task 2: Runtime gate semantics and adapter steering

**Files:**
- Modify: `src/runtime.ts`
- Modify: `tests/runtime-control.test.ts`
- Modify: `tests/test-runtime.test.ts`

**Interfaces:**
- Consumes: `PipelineRuntime.control?.steer`, `ApprovalState.editableFields`.
- Produces: validated `ApprovalDecision` delivery and typed 400/409 failures.

- [ ] **Step 1: Add failing behavioral tests**

Create a blocking fake runtime that stores the `requestApproval()` result and exposes a `steer` spy. Test independently:

```ts
expect(rejectedDecision).toEqual({ kind: "rejected", reason: "unsafe" });
expect(run.status).toBe("rejected");
```

```ts
await expect(command({ type: "approval.modify", patch: { forbidden: true } }))
  .rejects.toMatchObject({ statusCode: 400 });
```

```ts
await command({ type: "runtime.take_control", message: "re-plan" });
expect(steered).toEqual(["re-plan"]);
expect((await manager.getRun(runId))?.status).toBe("waiting_approval");
```

Also test commands against terminal runs return 409.

- [ ] **Step 2: Run focused tests and confirm RED**

Run: `npx vitest run tests/runtime-control.test.ts tests/test-runtime.test.ts`

Expected: reject throws before reaching the fake adapter, invalid fields pass, and steering is not invoked.

- [ ] **Step 3: Implement minimal runtime behavior**

- Return rejected decisions from `requestApproval()` instead of throwing there.
- After `executor.execute()` returns, inspect a recorded rejected decision and terminate as `run.rejected`.
- Validate `Object.keys(patch)` against `summary.approval.editableFields`.
- Require nonempty modify patches.
- Invoke `record.executor.control?.steer(message)` before appending `runtime.steered`.
- Return 409 when steering is unsupported or the run is terminal.
- Do not resolve an approval gate during Take Control.

- [ ] **Step 4: Run focused tests**

Run: `npx vitest run tests/runtime-control.test.ts tests/test-runtime.test.ts`

Expected: PASS.

---

### Task 3: Ordered upstream events and artifact promotion

**Files:**
- Create: `src/upstream/ordered-events.ts`
- Modify: `src/upstream/omp.ts`
- Modify: `src/upstream/pi.ts`
- Modify: `tests/upstream-omp.test.ts`
- Modify: `tests/upstream-pi.test.ts`

**Interfaces:**
- Produces:

```ts
class OrderedUpstreamEvents {
  enqueue(event: UpstreamEvent, normalized: NormalizedEvent | undefined): void;
  drain(): Promise<void>;
}
```

- Consumes: `summarizeAndPromote`, `RuntimeContext.emit`.

- [ ] **Step 1: Add failing ordering tests**

Use a delayed artifact store. Emit a tool result containing markdown, then terminal upstream event. Assert:

```ts
expect(types.at(-1)).toBe("run.finished");
expect(types).toContain("artifact.created");
expect(types.indexOf("artifact.created")).toBeLessThan(types.indexOf("run.finished"));
```

Assert the normalized tool event payload includes the promoted artifact metadata.

- [ ] **Step 2: Run adapter tests and confirm RED**

Run: `npx vitest run tests/upstream-omp.test.ts tests/upstream-pi.test.ts`

Expected: completion races ahead of promotion and no `artifact.created` event exists.

- [ ] **Step 3: Implement the serial queue**

The queue chains promises:

```ts
this.pending = this.pending.then(async () => {
  const payload = await summarizeAndPromote(event, options);
  await context.emit({ ...normalized, payload, source, visibility: "summary" });
  for (const artifact of artifactList(payload)) {
    await context.emit({
      nodeId: normalized.nodeId,
      type: "artifact.created",
      source,
      visibility: "summary",
      payload: artifact
    });
  }
});
```

Both adapters must call `await queue.drain()` before resolving `execute()`.

- [ ] **Step 4: Run adapter tests**

Run: `npx vitest run tests/upstream-omp.test.ts tests/upstream-pi.test.ts`

Expected: PASS.

---

### Task 4: pi and OMP approval protocol round trips

**Files:**
- Create: `src/upstream/dialog.ts`
- Modify: `src/upstream/pi.ts`
- Modify: `src/upstream/omp.ts`
- Modify: `tests/upstream-pi.test.ts`
- Modify: `tests/upstream-omp.test.ts`

**Interfaces:**
- Produces:

```ts
interface UpstreamDialog {
  dialogId: string;
  method: "confirm" | "select" | "input" | "editor";
  title?: string;
  message?: string;
  options?: string[];
  prefill?: string;
}

function approvalRequestForDialog(dialog: UpstreamDialog): ApprovalRequest;
function responseForDecision(dialog: UpstreamDialog, decision: ApprovalDecision): UpstreamCommand;
```

- [ ] **Step 1: Add failing pi round-trip tests**

For confirm, input, select, and editor requests, assert `approval.requested` and the exact `extension_ui_response`. For example:

```ts
expect(transport.sends).toContainEqual({
  id: "dialog-1",
  type: "extension_ui_response",
  value: "revised query"
});
```

Reject must send `{ cancelled: true }` before the run becomes rejected.

- [ ] **Step 2: Add failing OMP round-trip tests**

Emit OMP `extension_ui_request`; assert the run waits for approval and approve/modify/reject each send a native response with the original dialog ID.

- [ ] **Step 3: Run adapter tests and confirm RED**

Run: `npx vitest run tests/upstream-pi.test.ts tests/upstream-omp.test.ts`

Expected: pi loses modified values/rejection and OMP never opens a gate.

- [ ] **Step 4: Implement shared dialog conversion**

- Normalize dialog methods and editable fields.
- Await `context.requestApproval()` inside the ordered adapter lifecycle.
- Translate approve/modify/reject into `extension_ui_response`.
- After sending rejection, throw `RunRejectedError`.
- Reset dialog state so sequential dialogs are supported.
- Reject malformed input/select/editor modifications before sending.

- [ ] **Step 5: Connect adapter steering**

Expose:

```ts
public readonly control = {
  steer: async (message: string) => this.activeTransport().send({
    id: `steer_${Date.now()}`,
    type: "steer",
    message
  })
};
```

Track only the transport active for the current run and clear it in `finally`.

- [ ] **Step 6: Run adapter and runtime tests**

Run: `npx vitest run tests/upstream-pi.test.ts tests/upstream-omp.test.ts tests/runtime-control.test.ts`

Expected: PASS.

---

### Task 5: Historical run reconstruction

**Files:**
- Modify: `src/event-store.ts`
- Modify: `src/runtime.ts`
- Create: `tests/recovery.test.ts`

**Interfaces:**
- Produces: `EventStore.listRunIds()` and read-only reconstructed `RunRecord`s.
- Consumes: persisted `run.started`, terminal events, and artifact metadata.

- [ ] **Step 1: Write failing recovery tests**

Persist a completed history, create a new manager on the same directories, and assert it appears in `listRuns()` with events/artifacts accessible.

Persist only `run.started`, restart, and assert:

```ts
expect(run.status).toBe("failed");
expect(types.at(-1)).toBe("run.failed");
expect(run.error).toMatch(/server restart/i);
```

- [ ] **Step 2: Run recovery tests and confirm RED**

Run: `npx vitest run tests/recovery.test.ts`

Expected: restarted manager returns no runs.

- [ ] **Step 3: Implement run-ID discovery**

`JsonlEventStore.listRunIds()` returns sorted keys from the initialized event map.

- [ ] **Step 4: Implement reconstruction**

During `RuntimeManager.initialize()`:

- Read each history.
- Parse `run.started.payload.mode` and `inputPath`.
- Rebuild status from the last terminal event.
- Use a non-executable recovered runtime for terminal records.
- For interrupted records, append one `run.failed` recovery event.
- Refuse all commands on reconstructed records with 409.

- [ ] **Step 5: Run recovery and existing store tests**

Run: `npx vitest run tests/recovery.test.ts tests/event-store.test.ts`

Expected: PASS.

---

### Task 6: Binary-safe artifact endpoint

**Files:**
- Modify: `src/api.ts`
- Modify: `tests/api.test.ts`

**Interfaces:**
- Consumes: `RuntimeManager.getArtifact()`.
- Produces: raw HTTP byte response with stored metadata headers.

- [ ] **Step 1: Write failing binary test**

Store `Uint8Array.from([0, 255, 1, 254])` as `application/octet-stream`, request the endpoint, and assert:

```ts
expect(response.headers["content-type"]).toContain("application/octet-stream");
expect(response.rawPayload).toEqual(Buffer.from([0, 255, 1, 254]));
```

- [ ] **Step 2: Run API test and confirm RED**

Run: `npx vitest run tests/api.test.ts`

Expected: endpoint returns JSON/UTF-8 transformed content.

- [ ] **Step 3: Send raw bytes**

Set `Content-Type`, `Content-Length`, safe attachment filename, artifact kind, and SHA-256 headers. Send `Buffer.from(artifact.content)` directly.

- [ ] **Step 4: Run API tests**

Run: `npx vitest run tests/api.test.ts`

Expected: PASS.

---

### Task 7: Dashboard approval controls and conflict refresh

**Files:**
- Modify: `dashboard/src/api.ts`
- Modify: `dashboard/src/App.tsx`
- Modify: `dashboard/src/App.test.tsx`
- Modify: `dashboard/src/types.ts`

**Interfaces:**
- Produces: `ApiError { status: number }`, editable-field patch controls.
- Consumes: `ApprovalState.editableFields`, existing command API.

- [ ] **Step 1: Add failing Dashboard tests**

Test that an approval with `editableFields: ["query"]` renders a query input and Modify sends:

```ts
expect(api.sendCommand).toHaveBeenCalledWith(
  "run_demo",
  "modify",
  expect.objectContaining({ payload: { patch: { query: "SELECT id" } } })
);
```

Test Take Control sends a message but leaves the approval card visible.

Mock a 409 `ApiError`; assert `getRun` and `getEvents` are called again.

- [ ] **Step 2: Run UI tests and confirm RED**

Run: `npx vitest run dashboard/src/App.test.tsx`

Expected: generic editable fields are absent and conflict does not refresh.

- [ ] **Step 3: Implement typed API errors**

`requestJson()` throws an `ApiError` carrying `response.status` and the server message.

- [ ] **Step 4: Implement generic modify fields**

Maintain a `Record<string, string>` keyed by current `editableFields`. Render one input per field and send only those keys. Keep the steering note independent.

- [ ] **Step 5: Implement stale refresh**

On status 409, refetch run, events, and artifacts; replace local state and show a state-changed message.

- [ ] **Step 6: Run UI tests**

Run: `npx vitest run dashboard/src/App.test.tsx`

Expected: PASS.

---

### Task 8: Full verification and documentation alignment

**Files:**
- Modify: `docs/skill-integration.md`
- Modify: `docs/superpowers/specs/2026-07-27-runtime-control-e2e-design.md` only if implementation reveals an explicit contract correction.

**Interfaces:**
- Documents the final generic control and recovery behavior.

- [ ] **Step 1: Update the integration contract**

Document:

- `PipelineRuntime.control`.
- Adapter dialog normalization.
- Rejected decision delivery before run rejection.
- Restart recovery limitations.
- Raw artifact download behavior.

- [ ] **Step 2: Run focused protocol tests**

Run:

```powershell
npx vitest run tests/runtime-control.test.ts tests/upstream-pi.test.ts tests/upstream-omp.test.ts tests/recovery.test.ts tests/api.test.ts dashboard/src/App.test.tsx
```

Expected: all focused tests pass with no unhandled rejection warnings.

- [ ] **Step 3: Run the complete verification suite**

Run:

```powershell
npm test
npm run typecheck
npm run build:dashboard
```

Expected: all tests pass, both TypeScript projects compile, and Vite produces `dist/dashboard`.

- [ ] **Step 4: Review changed files**

Run:

```powershell
git diff --check
git status --short
```

If the folder still is not a Git repository, report that limitation and inspect the edited file list directly instead.
