# Reasoning Visibility Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Preserve debuggable upstream thinking/reasoning text while continuing to redact credentials.

**Architecture:** Change the shared upstream summarizer so reasoning fields and
think-block content are sanitized as text instead of replaced wholesale. Keep
adapter normalization and Dashboard projection contracts unchanged.

**Tech Stack:** TypeScript, Vitest, React

## Global Constraints

- Do not disable credential or sensitive-field redaction.
- Do not rewrite existing JSONL event files.
- Keep legacy `[redacted]` thinking hidden in Live Output.
- Preserve exact delta/end streaming reconciliation.

---

### Task 1: Preserve reasoning through the shared summarizer

**Files:**
- Modify: `tests/upstream-summarize.test.ts`
- Modify: `src/upstream/summarize.ts`

**Interfaces:**
- Consumes: `redactCredentialString(value: string): string`
- Produces: `summarizeUpstreamPayload(event): Record<string, unknown>` with visible, credential-sanitized reasoning fields

- [ ] **Step 1: Change focused tests to require visible reasoning**

Replace expectations that thinking/reasoning is exactly `[redacted]` with the
source reasoning text. Add a case containing `sk-debugsecret123` and require
only that credential substring to become `[redacted]`.

- [ ] **Step 2: Run the focused tests and verify RED**

Run: `npm test -- --run tests/upstream-summarize.test.ts`

Expected: failures show actual reasoning was expected but `[redacted]` was
returned.

- [ ] **Step 3: Implement minimal reasoning sanitization**

Remove wholesale `containsReasoningSignal()` replacement. Preserve reasoning,
thinking, delta, accumulated, and content strings through
`redactCredentialString()`. For `<think>` blocks, place sanitized thinking in
the output reasoning field while preserving sanitized visible text separately.

- [ ] **Step 4: Run focused tests and verify GREEN**

Run: `npm test -- --run tests/upstream-summarize.test.ts`

Expected: all summarizer tests pass.

### Task 2: Verify adapter and Dashboard reasoning flow

**Files:**
- Modify: `tests/upstream-cline.test.ts`
- Modify: `dashboard/src/App.test.tsx` only if current coverage does not assert visible thinking

**Interfaces:**
- Consumes: visible reasoning payloads from Task 1
- Produces: regression coverage from Cline JSONL normalization through Live Output

- [ ] **Step 1: Add adapter/UI regression assertions**

Require Cline reasoning delta/end normalization to retain text, and require
Live Output to render a non-redacted Thinking record.

- [ ] **Step 2: Run focused tests**

Run: `npm test -- --run tests/upstream-cline.test.ts dashboard/src/App.test.tsx`

Expected: PASS after Task 1, demonstrating the unchanged adapter and reducer
contracts transport the newly visible reasoning.

- [ ] **Step 3: Commit implementation**

```bash
git add src/upstream/summarize.ts tests/upstream-summarize.test.ts tests/upstream-cline.test.ts dashboard/src/App.test.tsx
git commit -m "feat: expose sanitized agent reasoning"
```

### Task 3: Verify and publish

**Files:**
- Verify all tracked changes

- [ ] **Step 1: Run complete verification**

```bash
npm test
npm run typecheck
npm run build:dashboard
git diff --check
```

- [ ] **Step 2: Confirm no secret-bearing local files are tracked**

Run: `git ls-files`

Expected: `.env` and private key files are absent; `.env.example` is allowed.

- [ ] **Step 3: Push the feature branch**

Run: `git push origin feature/cline-cli-stream-monitoring`

Expected: remote branch advances to the local HEAD.
