# pi Artifact Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make pi return valid tool results and make the dashboard preserve artifacts, terminal warnings, and truthful final answers.

**Architecture:** Fix the pi extension at its ToolResult boundary, then normalize vendor result envelopes inside the upstream summarizer. Correlate successful file writes in the ordered event adapter, and let RuntimeManager derive a generic completion disposition from terminal upstream events and persisted artifacts.

**Tech Stack:** TypeScript, Node.js, Fastify, React, Vitest, pi RPC JSONL

## Global Constraints

- Do not infer skill execution from `/skill:` prompt text.
- Preserve original generated files; artifact promotion copies bytes into `LocalArtifactStore`.
- Redact reasoning and never use `toolUse` assistant text as the final answer.
- `completed_with_warnings` is terminal and recoverable after restart.
- Write a failing behavioral test and observe the expected failure before each production change.
- The current `.git` directory is not a valid repository, so commit steps are recorded but cannot run until repository metadata is restored.

---

### Task 1: Fix the pi extension ToolResult contract

**Files:**
- Modify: `C:\Users\aruca\.pi\agent\extensions\pict-test-designer.ts`
- Create: `tests/fixtures/pict-extension-contract.test.ts`

**Interfaces:**
- Consumes: pi `registerTool({ execute })` contract.
- Produces: `{ content: Array<{type: "text"; text: string}>; details: PairwiseDetails }`.

- [ ] **Step 1: Write a failing contract test**

Load the extension into a small fake `ExtensionAPI`, capture the registered tool, execute it with two parameters, and assert:

```ts
expect(result.content).toEqual([
  expect.objectContaining({ type: "text", text: expect.stringContaining("pairwise") })
]);
expect(result.details).toMatchObject({
  ok: true,
  totalPairs: 4,
  caseCount: expect.any(Number)
});
expect(result.details.matrix).toContain("A | B");
```

The production change this catches is returning a plain details object without iterable `content`.

- [ ] **Step 2: Verify RED**

Run:

```powershell
npx vitest run tests/fixtures/pict-extension-contract.test.ts
```

Expected: FAIL because `result.content` is undefined.

- [ ] **Step 3: Return a valid ToolResult**

Change success results to:

```ts
return {
  content: [{
    type: "text",
    text: `Generated ${cases.length} pairwise cases covering ${totalPairs} value pairs.\n\n${matrix}`
  }],
  details: {
    ok: true,
    preset: params.preset ?? null,
    constraints,
    parameters: parameters.map(p => ({ name: p.name, values: p.values })),
    totalPairs,
    caseCount: cases.length,
    cases,
    matrix,
    notes: constraints
  }
};
```

Return validation errors with a text content block and `details: { ok: false, error }`.

- [ ] **Step 4: Verify GREEN**

Run the Task 1 test and expect PASS.

- [ ] **Step 5: Commit when Git metadata is restored**

```powershell
git add tests/fixtures/pict-extension-contract.test.ts
git commit -m "fix: return valid pi pairwise tool results"
```

The extension file is outside this repository and must be noted separately in the commit handoff.

### Task 2: Promote actual pi `result.details` deliverables

**Files:**
- Modify: `src/upstream/summarize.ts`
- Modify: `tests/upstream-summarize.test.ts`

**Interfaces:**
- Consumes: `summarizeAndPromote(event, { runId, artifactStore, toolName })`.
- Produces: payload with `artifacts: ArtifactMetadata[]`.

- [ ] **Step 1: Write a failing real-shape test**

Add a test using the observed pi envelope:

```ts
const event = {
  type: "tool_execution_end",
  toolName: "design_pairwise_tests",
  result: {
    content: [{ type: "text", text: "Generated 4 cases" }],
    details: {
      ok: true,
      matrix: "# | A | B\n--- | --- | ---\n1 | a1 | b1\n".padEnd(400, "row\n")
    },
    isError: false
  }
};
const out = await summarizeAndPromote(event, {
  runId: "run_pi",
  artifactStore,
  toolName: "design_pairwise_tests"
});
expect(out.artifacts).toHaveLength(1);
```

This catches inspecting only `event.toolResult`.

- [ ] **Step 2: Verify RED**

Run:

```powershell
npx vitest run tests/upstream-summarize.test.ts
```

Expected: the new test fails with no artifacts.

- [ ] **Step 3: Normalize result candidates**

Replace the single-source resolver with a function that checks `toolResult`, `result`, and their `details` objects before parsing `content`. Pass the normalized tool name from `OrderedUpstreamEvents`.

- [ ] **Step 4: Verify GREEN**

Run the Task 2 test file and expect all tests to pass.

- [ ] **Step 5: Commit when available**

```powershell
git add src/upstream/summarize.ts tests/upstream-summarize.test.ts
git commit -m "fix: promote deliverables from pi result envelopes"
```

### Task 3: Promote successful written files

**Files:**
- Create: `src/upstream/file-artifacts.ts`
- Modify: `src/upstream/ordered-events.ts`
- Create: `tests/upstream-file-artifacts.test.ts`

**Interfaces:**
- Produces: `FileArtifactTracker.observe(event: UpstreamEvent): Promise<ArtifactMetadata | undefined>`.
- Consumes: `RuntimeContext.artifactStore`, run ID, and matching tool call IDs.

- [ ] **Step 1: Write failing behavioral tests**

Use a temporary directory and real `LocalArtifactStore`. Emit a write start containing a path, create the file, then emit a successful matching end. Assert that `listByRun()` returns one artifact with the original basename and exact bytes. Add cases proving failed writes, missing files, and unrelated tools produce none.

- [ ] **Step 2: Verify RED**

Run:

```powershell
npx vitest run tests/upstream-file-artifacts.test.ts
```

Expected: FAIL because `FileArtifactTracker` does not exist.

- [ ] **Step 3: Implement the tracker**

Track only explicit `write`/`write_file` starts by `toolCallId`. On a non-error matching end, use `stat` and `readFile`, infer a conservative content type from the extension, and call:

```ts
artifactStore.put(runId, basename(path), bytes, contentType, "agent-output")
```

Return structured promotion failures so `OrderedUpstreamEvents` can emit `artifact.promotion_failed` without failing the run.

- [ ] **Step 4: Integrate with ordered events**

After each normalized upstream event is persisted, observe the raw event. Emit `artifact.created` for a promoted file before accepting a terminal event.

- [ ] **Step 5: Verify GREEN**

Run Task 3 tests and `tests/upstream-pi.test.ts`; expect PASS.

- [ ] **Step 6: Commit when available**

```powershell
git add src/upstream/file-artifacts.ts src/upstream/ordered-events.ts tests/upstream-file-artifacts.test.ts
git commit -m "feat: attach generated files to upstream runs"
```

### Task 4: Classify warning completions and select truthful final answers

**Files:**
- Modify: `src/contracts.ts`
- Modify: `src/runtime.ts`
- Modify: `tests/runtime-control.test.ts`
- Modify: `tests/recovery.test.ts`
- Modify: `tests/upstream-pi.test.ts`

**Interfaces:**
- Adds `completed_with_warnings` to `RunStatus`.
- `run.finished.payload` may include `warnings: string[]` and `artifactCount: number`.

- [ ] **Step 1: Write failing completion tests**

Create three small fake runtimes:

1. artifact followed by `pi.agent.finished { stopReason: "error", errorMessage: "boom" }` must become `completed_with_warnings`;
2. the same error without artifacts must become `failed`;
3. a `pi.message.finished { stopReason: "toolUse", text: "I will create it" }` must not become `finalAnswer`.

Add recovery coverage for persisted `run.finished.payload.status = "completed_with_warnings"`.

- [ ] **Step 2: Verify RED**

Run:

```powershell
npx vitest run tests/runtime-control.test.ts tests/recovery.test.ts tests/upstream-pi.test.ts
```

Expected: failures for unknown status, incorrect completed classification, and intermediate final answer selection.

- [ ] **Step 3: Implement completion disposition**

Before appending the terminal runtime event, inspect emitted events and artifacts. Treat an upstream terminal event with `stopReason === "error"` or `errorMessage` as an upstream failure. Append:

- `run.finished` with status `completed_with_warnings` when artifacts exist;
- `run.failed` when none exist;
- ordinary `run.finished` for clean completion.

Set `record.summary.status` to the same value and include warning messages in the terminal payload.

- [ ] **Step 4: Tighten final answer candidates**

In `buildCompletionSummary`, accept assistant text only when `stopReason` is absent or equals `stop`. Exclude tool results, reasoning-only text, error messages, and `toolUse` messages. If no eligible answer exists, omit `finalAnswer`.

- [ ] **Step 5: Update recovery**

Recover `completed_with_warnings` from `run.finished.payload.status`; treat it as terminal in `isTerminal`.

- [ ] **Step 6: Verify GREEN**

Run the three Task 4 test files and expect PASS.

- [ ] **Step 7: Commit when available**

```powershell
git add src/contracts.ts src/runtime.ts tests/runtime-control.test.ts tests/recovery.test.ts tests/upstream-pi.test.ts
git commit -m "fix: preserve partial success without false completion"
```

### Task 5: Render warning completion in the dashboard

**Files:**
- Modify: `dashboard/src/types.ts`
- Modify: `dashboard/src/App.tsx`
- Modify: `dashboard/src/styles.css`
- Modify: `dashboard/src/App.test.tsx`

**Interfaces:**
- Consumes: `RunStatus = "completed_with_warnings"` and `run.finished.payload.warnings`.
- Produces: terminal warning status, warning copy, and existing artifact links.

- [ ] **Step 1: Write failing UI tests**

Render a run with `completed_with_warnings`, one artifact, and a terminal warning. Assert the status label says `COMPLETED WITH WARNINGS`, the warning text is visible, and the artifact link remains downloadable.

- [ ] **Step 2: Verify RED**

Run:

```powershell
npx vitest run dashboard/src/App.test.tsx
```

Expected: FAIL because the status is unknown and warning metadata is not rendered.

- [ ] **Step 3: Add status mapping and terminal presentation**

Add the status to terminal sets and SSE mapping. Use an orange state class and render `warnings` plus `artifactCount` in the terminal card. Reuse the existing artifact components.

- [ ] **Step 4: Verify GREEN**

Run the dashboard test and expect PASS.

- [ ] **Step 5: Commit when available**

```powershell
git add dashboard/src/types.ts dashboard/src/App.tsx dashboard/src/styles.css dashboard/src/App.test.tsx
git commit -m "feat: display completed runs with warnings"
```

### Task 6: Full verification and pi RPC E2E

**Files:**
- No production files unless a failing verification identifies a covered defect.

**Interfaces:**
- Validates the complete user-visible flow.

- [ ] **Step 1: Run static and automated verification**

```powershell
npm test
npm run typecheck
npm run build:dashboard
```

Expected: exit code 0 for all commands.

- [ ] **Step 2: Restart the API**

Restart the API with `OMP_RPC_ENABLED=1` and `PI_RPC_ENABLED=1` so the modified source and extension are loaded.

- [ ] **Step 3: Run the real pi scenario**

Create a `pi-rpc` run asking `pict-test-designer` to build a three-brand popularity pairwise model and save the model file.

- [ ] **Step 4: Verify E2E evidence**

Assert through API/event data:

- the skill file read is visible;
- `design_pairwise_tests` finishes with no `content is not iterable`;
- matrix and written file both appear in `/runs/:runId/artifacts`;
- run status is `completed`;
- final answer is a completed response, not “생성하겠습니다”.

- [ ] **Step 5: Regression scenario**

Use an in-memory fixture to verify an artifact followed by upstream failure appears as `completed_with_warnings`.

- [ ] **Step 6: Final commit when available**

```powershell
git add src tests dashboard docs
git commit -m "feat: make pi artifact completion resilient"
```
