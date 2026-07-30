# Cline CLI Stream Monitoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the company `cline --json` runtime, unified real-time output aggregation, an operational Activity Log, OMP hub approvals, shared working-directory handling, and direct OpenAI-compatible Oracle configuration.

**Architecture:** Persist normalized delta and terminal events exactly once, then derive Live Output, Activity Log, and Raw Events as pure dashboard projections. OMP and Pi retain bidirectional RPC transports; Cline is a one-shot stdout JSONL process whose authoritative terminal event is `run_result`.

**Tech Stack:** Node.js 22, TypeScript, Fastify, React 19, Vite, Vitest, SSE, JSONL, Zod

## Global Constraints

- Company Cline supports `--json`, not ACP; do not add ACP code.
- Cline is one-shot: no steering or interactive approval response.
- Cline uses automatic approval and is cancelled with `SIGTERM`.
- Persist delta events for replay, but render one logical row per thinking/message/tool record.
- End content is authoritative; delta/end mismatch is diagnostic and non-fatal.
- Preserve fragment whitespace, newlines, Unicode, and Korean text without trimming.
- Do not expose raw reasoning, API keys, or secret-bearing environment values.
- Do not commit `.env`; examples use empty placeholders only.
- Preserve OMP/Pi RPC behavior other than the explicitly designed cwd and hub changes.
- Run refreshes replace existing entries in place; only newly created runs are prepended.
- Reference design: `docs/superpowers/specs/2026-07-31-cline-cli-stream-monitoring-design.md`.

---

## File structure

### New files

- `src/upstream/cline.ts` — Cline JSON normalization and one-shot runtime adapter.
- `dashboard/src/live-output.ts` — pure event reducer and Activity Log filtering.
- `tests/upstream-cline.test.ts` — Cline normalization, execution, completion, failure, and cancellation tests.
- `dashboard/src/live-output.test.ts` — reducer, reconciliation, filtering, and replay tests.

### Modified files

- `src/upstream/transport.ts` — cwd-aware spawn and process kill contract.
- `src/upstream/dialog.ts` — extension UI vs hub dialog sources and steering responses.
- `src/upstream/omp.ts` — hub wait recognition, noise filtering, and cwd.
- `src/upstream/pi.ts` — cwd propagation.
- `src/upstream/index.ts` — Cline export, factory option, and registration.
- `src/contracts.ts` — `cline-cli` run mode.
- `src/server.ts` — environment-driven executor wiring and cwd.
- `src/llm/index.ts` — direct OpenAI-compatible provider construction.
- `src/llm/minimax.ts` — delete obsolete MiniMax wrapper.
- `package.json` — `.env` loading in `dev:api`.
- `dashboard/src/types.ts` — `cline-cli` mode and Live Output types if shared outside the reducer.
- `dashboard/src/App.tsx` — stable run refresh, Live Output, Activity Log, Raw Events.
- `dashboard/src/styles.css` — new output/log layout and states.
- `tests/upstream-transport.test.ts` — cwd and kill contract.
- `tests/upstream-omp.test.ts` — hub approval and filters.
- `tests/upstream-pi.test.ts` — cwd option coverage.
- `tests/upstream-factory.test.ts` — Cline factory registration.
- `tests/contracts.test.ts` — run-mode acceptance.
- `tests/llm-providers.test.ts` — provider migration and fallback.
- `tests/api.test.ts` — Cline mode API acceptance where required.
- `dashboard/src/App.test.tsx` — new projections and stable list behavior.
- `docs/skill-integration.md` — runtime, event mapping, environment, and limitations.

---

### Task 1: Make the shared JSONL transport cwd-aware and cancellable

**Files:**
- Modify: `src/upstream/transport.ts`
- Test: `tests/upstream-transport.test.ts`

**Interfaces:**
- Produces: `UpstreamTransport.kill(signal?: NodeJS.Signals): void`
- Produces: `UpstreamTransportOptions.cwd?: string`
- Produces: `InMemoryTransport.kills: NodeJS.Signals[]`
- Consumes: existing `spawn(command, args, options)` and JSONL framing

- [ ] **Step 1: Write failing transport contract tests**

Add a spawn stub that records options and returns the smallest EventEmitter-based
child-process fake required by `StdioJsonlTransport`. Assert:

```ts
expect(spawnOptions.cwd).toBe("/workspace");
transport.kill();
expect(fakeChild.kill).toHaveBeenCalledWith("SIGTERM");
```

Also assert the in-memory test transport captures explicit signals:

```ts
const transport = new InMemoryTransport();
transport.kill("SIGKILL");
expect(transport.kills).toEqual(["SIGKILL"]);
```

- [ ] **Step 2: Run the focused tests and verify red**

Run: `npx vitest run tests/upstream-transport.test.ts`

Expected: FAIL because `cwd`, `kill()`, and `kills` do not exist.

- [ ] **Step 3: Extend the transport interfaces and implementations**

Implement the contract:

```ts
export interface UpstreamTransport {
  // existing callbacks and methods
  kill(signal?: NodeJS.Signals): void;
}

export interface UpstreamTransportOptions {
  // existing fields
  cwd?: string;
}
```

Add `cwd: options.cwd` only when defined in `SpawnOptions`. Implement
`StdioJsonlTransport.kill(signal = "SIGTERM")` by calling `child.kill(signal)`
without marking the transport closed; the actual exit callback owns closure.
Implement `InMemoryTransport.kills` and `kill()` for deterministic tests.

- [ ] **Step 4: Run transport tests and type checking**

Run: `npx vitest run tests/upstream-transport.test.ts`

Expected: PASS.

Run: `npm run typecheck`

Expected: PASS after any test doubles implementing `UpstreamTransport` are
updated with `kill()`.

- [ ] **Step 5: Commit the transport boundary**

```powershell
git add src/upstream/transport.ts tests/upstream-transport.test.ts
git commit -m "feat: add cwd and kill to upstream transport"
```

---

### Task 2: Add OMP hub approvals, noise filtering, and runtime cwd

**Files:**
- Modify: `src/upstream/dialog.ts`
- Modify: `src/upstream/omp.ts`
- Modify: `src/upstream/pi.ts`
- Test: `tests/upstream-omp.test.ts`
- Test: `tests/upstream-pi.test.ts`

**Interfaces:**
- Consumes: `UpstreamTransportOptions.cwd` from Task 1
- Produces: `DialogSource = "extension_ui" | "hub"`
- Produces: `isHubWaitEvent(event: UpstreamEvent): boolean`
- Produces: `dialogFromHubEvent(event: UpstreamEvent): UpstreamDialog | undefined`
- Produces: `OmpRpcAdapterOptions.cwd?: string`
- Produces: `PiRpcAdapterOptions.cwd?: string`

- [ ] **Step 1: Write failing hub dialog and filtering tests**

Cover the exact hub shape:

```ts
const event = {
  type: "tool_execution_start",
  toolName: "hub",
  op: "wait",
  toolCallId: "hub-call-1"
};
expect(dialogFromHubEvent(event)).toMatchObject({
  dialogId: "hub-call-1",
  method: "confirm",
  source: "hub"
});
```

Assert `responseForDecision()` produces `steer` commands for approved,
modified, rejected, and cancelled hub decisions. Assert
`normalizeOmpEvent()` returns `undefined` for `hub/wait`
`tool_execution_update` and for a summarized payload containing only redacted
reasoning.

- [ ] **Step 2: Run the focused OMP tests and verify red**

Run: `npx vitest run tests/upstream-omp.test.ts`

Expected: FAIL because hub dialog parsing and steering responses do not exist.

- [ ] **Step 3: Implement dialog source and OMP hub behavior**

Add `source?: DialogSource` to `UpstreamDialog`. Mark existing dialogs as
`extension_ui`. Recognize only `tool_execution_start + hub + wait` as the
approval gate. Use the tool call ID, falling back to `hub_${Date.now()}`.

For hub responses, return:

```ts
{ id: `steer_${Date.now()}`, type: "steer", message: "Approved" }
```

Use the exact decision messages from the design for the other cases. In the OMP
event handler, prefer `dialogFromEvent()` for `extension_ui_request`; otherwise
try `dialogFromHubEvent()`. Keep the existing ordered approval callback.

- [ ] **Step 4: Add cwd to OMP and Pi with tests**

Add `cwd?: string` to both adapter option interfaces and pass it into
`new StdioJsonlTransport({ ... })`. Extend each adapter test's spawn stub to
assert the selected cwd reaches the transport. Do not change stdin prompt,
steer, abort, or extension UI response formats.

- [ ] **Step 5: Run adapter tests and type checking**

Run:

```powershell
npx vitest run tests/upstream-omp.test.ts tests/upstream-pi.test.ts
npm run typecheck
```

Expected: all commands PASS.

- [ ] **Step 6: Commit the OMP/Pi runtime changes**

```powershell
git add src/upstream/dialog.ts src/upstream/omp.ts src/upstream/pi.ts tests/upstream-omp.test.ts tests/upstream-pi.test.ts
git commit -m "feat: support OMP hub approvals and runtime cwd"
```

---

### Task 3: Implement the one-shot Cline JSON adapter

**Files:**
- Create: `src/upstream/cline.ts`
- Modify: `src/upstream/index.ts`
- Modify: `src/contracts.ts`
- Test: `tests/upstream-cline.test.ts`
- Test: `tests/upstream-factory.test.ts`
- Test: `tests/contracts.test.ts`

**Interfaces:**
- Consumes: `UpstreamTransport.kill()` and `cwd` from Task 1
- Produces: `normalizeClineEvent(event, nodeIdPrefix)`
- Produces: `ClineCliAdapterOptions`
- Produces: `ClineCliAdapter implements PipelineRuntime`
- Produces: `RunMode` and `UpstreamAdapterId` value `"cline-cli"`

- [ ] **Step 1: Write failing normalization tests from the captured schema**

Use fixtures shaped like the company output:

```ts
{
  type: "agent_event",
  event: {
    type: "content_start",
    contentType: "text",
    text: "안녕",
    accumulated: "안녕"
  }
}
```

Assert distinct normalized types for thinking delta/end, message delta/end,
tool start/end, usage, lifecycle, done, and run result. Assert an unknown outer
or inner type returns `undefined`, and reasoning is subject to the existing
summarizer/redaction policy.

- [ ] **Step 2: Write failing execution tests**

With `InMemoryTransport`, assert:

- execution does not resolve on `done`;
- execution resolves after a completed `run_result`;
- non-completed `finishReason` rejects;
- exit before `run_result` rejects even with exit code `0`;
- abort records `SIGTERM` and rejects with `RunCancelledError`;
- queued normalized events drain before resolution.

- [ ] **Step 3: Run Cline tests and verify red**

Run: `npx vitest run tests/upstream-cline.test.ts`

Expected: FAIL because `src/upstream/cline.ts` does not exist.

- [ ] **Step 4: Implement Cline normalization**

Implement a narrow discriminator over `type`, nested `event.type`, and
`event.contentType`. Emit payload fields required by the Live Output reducer:

```ts
{ delta: nested.text, accumulated: nested.accumulated }
{ content: nested.text }
{ delta: nested.reasoning, accumulated: nested.accumulated }
{ content: nested.reasoning }
{ toolName: nested.toolName, input: nested.input }
{ output: nested.output, durationMs: nested.durationMs }
```

Map `run_result` to `cline.run.finished` with `text`, `finishReason`, and
summarized usage. Do not copy unknown raw objects wholesale.

- [ ] **Step 5: Implement one-shot execution and cancellation**

The adapter creates a fresh `StdioJsonlTransport` per run with arguments:

```ts
["--json", "--yolo", "--timeout", "600", prompt]
```

and passes `cwd` separately to spawn. If the company binary requires `--cwd` in
argv as well, insert `["--cwd", cwd]` before the prompt while retaining the
spawn cwd. Enqueue every recognized event with `OrderedUpstreamEvents`.
Treat `run_result.finishReason === "completed"` as terminal, drain, then return.
On abort call `transport.kill("SIGTERM")`; do not call `send()`.

- [ ] **Step 6: Register Cline in contracts and factory**

Extend:

```ts
z.enum(["test", "omp-rpc", "pi-rpc", "cline-cli"])
type UpstreamAdapterId = "omp-rpc" | "pi-rpc" | "cline-cli";
```

Export the adapter, add factory options, list adapter info, and implement the
factory switch. Update contract and factory tests to expect the new mode.

- [ ] **Step 7: Run Cline, factory, contract, and type tests**

Run:

```powershell
npx vitest run tests/upstream-cline.test.ts tests/upstream-factory.test.ts tests/contracts.test.ts
npm run typecheck
```

Expected: all commands PASS.

- [ ] **Step 8: Commit the Cline runtime**

```powershell
git add src/upstream/cline.ts src/upstream/index.ts src/contracts.ts tests/upstream-cline.test.ts tests/upstream-factory.test.ts tests/contracts.test.ts
git commit -m "feat: add one-shot Cline CLI runtime"
```

---

### Task 4: Wire runtime environment and migrate the Oracle provider

**Files:**
- Modify: `src/server.ts`
- Modify: `src/llm/index.ts`
- Delete: `src/llm/minimax.ts`
- Modify: `package.json`
- Modify: `tests/llm-providers.test.ts`
- Modify: `tests/api.test.ts`

**Interfaces:**
- Consumes: `ClineCliAdapter`, OMP/Pi `cwd`, and `"cline-cli"` from Tasks 2–3
- Produces: `buildProviderFromEnv()` support for `"mock" | "openai-compatible"`
- Consumes env: `CLINE_CLI_ENABLED`, `AGENT_CWD`, `OPENAI_API_KEY`,
  `OPENAI_BASE_URL`, `OPENAI_MODEL`

- [ ] **Step 1: Replace MiniMax tests with failing OpenAI-compatible tests**

Assert:

```ts
const provider = buildProviderFromEnv({
  LLM_PROVIDER: "openai-compatible",
  OPENAI_API_KEY: "test-key",
  OPENAI_BASE_URL: "http://localhost:4000/v1",
  OPENAI_MODEL: "company-model"
});
expect(provider).toMatchObject({
  id: "openai-compatible",
  model: "company-model"
});
```

Also assert missing `OPENAI_API_KEY` returns the mock fallback and an unknown
provider throws a supported-values error mentioning only `mock` and
`openai-compatible`.

- [ ] **Step 2: Run provider tests and verify red**

Run: `npx vitest run tests/llm-providers.test.ts`

Expected: FAIL because the registry still builds MiniMax.

- [ ] **Step 3: Implement direct OpenAI-compatible construction**

Remove MiniMax imports, exports, registry entries, and the wrapper file.
Construct `OpenAICompatibleProvider` with:

```ts
{
  id: "openai-compatible",
  displayName: "OpenAI-compatible",
  apiKey: env.OPENAI_API_KEY,
  baseUrl: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
  model: env.OPENAI_MODEL ?? "gpt-4o-mini"
}
```

When the provider is requested without a key, return
`new MockProvider({ model: "mock-oracle-openai-compatible-fallback" })`.

- [ ] **Step 4: Add server executor wiring**

Read `AGENT_CWD` once. Pass it to OMP/Pi options. Register a
`ClineCliAdapter` when `CLINE_CLI_ENABLED` is true-like, using `cline` as the
default command. Extend `shouldEnable()` for `cline-cli` and keep explicit
false-like values authoritative.

Update API tests to verify runtime metadata advertises `cline-cli` when the
executor is supplied.

- [ ] **Step 5: Load `.env` in local API development**

Change only the script:

```json
"dev:api": "node --env-file=.env --import tsx src/server.ts"
```

Verify the command with `npm run dev:api -- --help` or a bounded server
startup using a non-conflicting `PORT`.

- [ ] **Step 6: Run provider/API tests and type checking**

Run:

```powershell
npx vitest run tests/llm-providers.test.ts tests/api.test.ts
npm run typecheck
```

Expected: all commands PASS.

- [ ] **Step 7: Commit configuration and provider migration**

```powershell
git add src/server.ts src/llm/index.ts src/llm/minimax.ts package.json tests/llm-providers.test.ts tests/api.test.ts
git commit -m "feat: wire Cline and OpenAI-compatible configuration"
```

---

### Task 5: Build the replay-safe Live Output reducer

**Files:**
- Create: `dashboard/src/live-output.ts`
- Create: `dashboard/src/live-output.test.ts`
- Modify: `dashboard/src/types.ts`

**Interfaces:**
- Produces: `reduceRuntimeEvents(events: RuntimeEvent[]): LiveOutputState`
- Produces: `appendRuntimeEvent(state, event): LiveOutputState`
- Produces: `activityEvents(events): RuntimeEvent[]`
- Produces: `LiveOutputState` with thinking, messages, tools, final result,
  usage, diagnostics, and processed event IDs

- [ ] **Step 1: Define reducer tests for OMP/Pi and Cline**

Create table-driven transcripts for:

- OMP/Pi `thinking_delta → thinking_end`;
- OMP/Pi `text_delta → text_end`;
- Cline reasoning `content_start → content_end`;
- Cline text `content_start → content_end`;
- Cline tool start/end;
- terminal final result and usage.

Assert fragments such as `["안", "녕", "\\n", " world"]` concatenate exactly.
Assert authoritative end content replaces the buffer.

- [ ] **Step 2: Add mismatch, duplicate, and filtering tests**

Assert:

```ts
expect(reduceRuntimeEvents([delta, endMismatch]).diagnostics)
  .toContainEqual(expect.objectContaining({ type: "stream.content_mismatch" }));
```

Assert a duplicate `eventId` is ignored. Assert `activityEvents()` excludes
delta/update noise and includes lifecycle, tool start/end, approval, error,
retry, compaction, artifact, usage, and final-result events.

- [ ] **Step 3: Run reducer tests and verify red**

Run: `npx vitest run dashboard/src/live-output.test.ts`

Expected: FAIL because the reducer module does not exist.

- [ ] **Step 4: Implement immutable reducer types and helpers**

Use logical record IDs derived from adapter/node/content kind plus an increment
or upstream message/tool ID where available. Keep a `Set`-compatible serialized
processed-ID collection or rebuild from the supplied event list; do not mutate
React state in place.

On end reconciliation, compare exact strings. Store only adapter, content kind,
lengths, and hashes/boolean match in diagnostics—never raw reasoning.

- [ ] **Step 5: Implement Activity Log filtering**

Make inclusion explicit with predicates over type families. Default-deny
message/thinking delta types and tool update types. Default-include terminal,
approval, error, retry, compaction, artifact, usage, tool boundary, and
lifecycle types. Unknown events appear only in Raw Events.

- [ ] **Step 6: Run reducer tests and dashboard type checking**

Run:

```powershell
npx vitest run dashboard/src/live-output.test.ts
npx tsc --noEmit -p dashboard/tsconfig.json
```

Expected: all commands PASS.

- [ ] **Step 7: Commit the projection layer**

```powershell
git add dashboard/src/live-output.ts dashboard/src/live-output.test.ts dashboard/src/types.ts
git commit -m "feat: add replay-safe live output projections"
```

---

### Task 6: Replace Event Timeline with Live Output and Activity Log

**Files:**
- Modify: `dashboard/src/App.tsx`
- Modify: `dashboard/src/styles.css`
- Modify: `dashboard/src/App.test.tsx`

**Interfaces:**
- Consumes: reducer and filter functions from Task 5
- Produces: accessible `Live Output`, `Activity Log`, and `Raw Events` UI
- Preserves: current event/node selection for operational log entries

- [ ] **Step 1: Replace the timeline UI test with failing behavior tests**

Seed an initial transcript and then push SSE deltas. Assert:

- one message region updates rather than adding one row per delta;
- end content replaces the accumulated value;
- Activity Log excludes the delta types;
- Raw Events toggle reveals them;
- tool and terminal events remain visible.

Use accessible labels:

```ts
screen.getByRole("region", { name: "Live Output" });
screen.getByRole("region", { name: "Activity Log" });
screen.getByRole("switch", { name: "Raw events" });
```

- [ ] **Step 2: Add a failing stable run-order test**

Initialize runs `[A, B]`, receive a refresh/update for B, and assert rendered
order remains A then B. Separately assert creating C prepends C.

- [ ] **Step 3: Run App tests and verify red**

Run: `npx vitest run dashboard/src/App.test.tsx`

Expected: FAIL because the Event Timeline still exists and run refresh prepends.

- [ ] **Step 4: Integrate the reducer and stable updates**

Use `useMemo(() => reduceRuntimeEvents(events), [events])`. Replace refresh code
that filters and prepends an existing run with:

```ts
setRuns(current => current.map(item =>
  item.runId === run.runId ? run : item
));
```

If the fetched run is absent, append it without disturbing current items.
Retain prepend behavior only in `handleStart`.

- [ ] **Step 5: Implement Live Output and Activity Log components in App**

Remove the Event Timeline markup. Render logical thinking/message/tool/final
records with running/completed state. Render Activity Log from
`activityEvents(events)` and switch to `events` when Raw Events is enabled.
Keep event click behavior for detail/node selection.

Do not render raw reasoning when the normalized payload is redacted.

- [ ] **Step 6: Add layout and state styling**

Add focused styles for:

- scrollable Live Output content;
- muted thinking and prominent final message;
- tool running/completed/error state;
- compact Activity Log;
- Raw Events toggle;
- responsive stacking at the existing dashboard breakpoint.

Remove unused timeline-only selectors after confirming they have no consumers.

- [ ] **Step 7: Run UI tests, type checking, and build**

Run:

```powershell
npx vitest run dashboard/src/live-output.test.ts dashboard/src/App.test.tsx
npx tsc --noEmit -p dashboard/tsconfig.json
npm run build:dashboard
```

Expected: all commands PASS.

- [ ] **Step 8: Commit the dashboard experience**

```powershell
git add dashboard/src/App.tsx dashboard/src/styles.css dashboard/src/App.test.tsx
git commit -m "feat: replace event timeline with live activity views"
```

---

### Task 7: Complete integration documentation and full verification

**Files:**
- Modify: `docs/skill-integration.md`

**Interfaces:**
- Documents: runtime mode, command shape, event mappings, completion semantics,
  cwd, control limitations, Oracle variables, Activity Log, and Raw Events
- Verifies: all interfaces produced by Tasks 1–6

- [ ] **Step 1: Update integration documentation with exact contracts**

Document:

- `cline-cli` alongside `omp-rpc` and `pi-rpc`;
- `cline --json --yolo --timeout 600 --cwd <AGENT_CWD> <prompt>`;
- no Cline steering/HITL and `SIGTERM` cancellation;
- OMP/Pi and Cline stream mapping tables;
- delta persistence, end reconciliation, mismatch diagnostics;
- OMP hub wait approval/steer behavior;
- Live Output, Activity Log, and Raw Events;
- `CLINE_CLI_ENABLED`, `AGENT_CWD`, `OPENAI_*`, and mock fallback.

Remove MiniMax-specific instructions and ensure no real credentials or internal
endpoint values appear.

- [ ] **Step 2: Run secret and placeholder scans**

Run:

```powershell
rg -n "MINIMAX_|sk-|165\\.213\\." docs src dashboard tests package.json
```

Expected: no new placeholders, credentials, internal endpoint literals, or
obsolete MiniMax configuration. Existing unrelated markers must be inspected and
reported rather than silently edited.

- [ ] **Step 3: Run the complete automated test suite**

Run: `npm test`

Expected: all Vitest files and tests PASS with zero failures.

- [ ] **Step 4: Run complete type and build verification**

Run:

```powershell
npm run typecheck
npm run build:dashboard
```

Expected: both commands exit `0`.

- [ ] **Step 5: Inspect the final diff and repository state**

Run:

```powershell
git diff --check
git status --short
git diff --stat
```

Expected: no whitespace errors; only intended implementation files plus the
pre-existing untracked `cline_cli.md` remain. Do not add `cline_cli.md` unless
the user explicitly requests it.

- [ ] **Step 6: Commit documentation and final integration adjustments**

```powershell
git add docs/skill-integration.md
git commit -m "docs: document Cline stream monitoring integration"
```

- [ ] **Step 7: Perform post-commit verification**

Run:

```powershell
npm test
npm run typecheck
npm run build:dashboard
git status --short
```

Expected: tests, types, and build pass; repository status contains only
pre-existing user-owned files such as `cline_cli.md`.
