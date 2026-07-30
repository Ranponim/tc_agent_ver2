# Live Output Layout Refinement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move Live Output below Execution Graph, suppress empty completed output cards, and make Activity Log a collapsed expandable inspector.

**Architecture:** Keep the existing normalized event store and Live Output reducer. Add pure visibility/detail selectors, then restructure `App` so the center column owns Execution Graph, Live Output, and Activity Log in that order.

**Tech Stack:** React 19, TypeScript, Vitest, Testing Library, CSS

## Global Constraints

- No backend event-contract changes.
- Running tools remain visible; completed tools without meaningful content are hidden.
- Empty message/thinking records are hidden without deleting persisted events.
- Activity Log defaults collapsed and resets when the selected run changes.
- Inline event details use normalized, already-redacted payloads.
- Existing Node Inspector selection remains functional.
- Raw Events is accessible only from expanded Activity Log.
- Preserve desktop and responsive reading order.

---

### Task 1: Add Live Output visibility and activity detail helpers

**Files:**
- Modify: `dashboard/src/live-output.ts`
- Modify: `dashboard/src/live-output.test.ts`
- Modify if types are shared: `dashboard/src/types.ts`

**Interfaces:**
- Produce: `isMeaningfulLiveItem(item: LiveOutputItem): boolean`
- Produce: a parsed activity-detail representation using existing safe normalized values

- [ ] Add failing tests showing empty completed tools/messages/thinking are hidden, running tools remain, and completed tools with input/output/error/duration remain.
- [ ] Run `npx vitest run dashboard/src/live-output.test.ts` and confirm RED.
- [ ] Implement pure visibility/detail helpers without mutating stored events or reducer state.
- [ ] Run focused tests and dashboard typecheck; confirm GREEN.
- [ ] Commit with `feat: filter empty live output records`.

---

### Task 2: Restructure the dashboard layout and Activity Log interaction

**Files:**
- Modify: `dashboard/src/App.tsx`
- Modify: `dashboard/src/App.test.tsx`
- Modify: `dashboard/src/styles.css`

**Interfaces:**
- Consume Task 1 visibility/detail helpers.
- Preserve `selectedEventId` and `selectedNodeId`.

- [ ] Add failing UI tests for DOM order, collapsed Activity Log, event-row expansion, one-row-at-a-time behavior, run-change reset, Raw Events visibility, and Node Inspector selection.
- [ ] Run `npx vitest run dashboard/src/App.test.tsx dashboard/src/live-output.test.ts` and confirm RED.
- [ ] Move Live Output and Activity Log into the center column immediately after Execution Graph.
- [ ] Add `activityExpanded` and `expandedActivityEventId` state, accessible controls, inline parsed detail rendering, and run-change reset.
- [ ] Update CSS for center-column stacking, collapsed/expanded activity rows, focus states, and responsive order.
- [ ] Run focused tests, dashboard typecheck, and dashboard build; confirm GREEN.
- [ ] Commit with `feat: refine live output dashboard layout`.

---

### Task 3: Full verification and publish

**Files:**
- Modify only if verification exposes a real regression.

- [ ] Run `npm test`.
- [ ] Run `npm run typecheck`.
- [ ] Run `npm run build:dashboard`.
- [ ] Run `git diff --check` and inspect `git status --short`.
- [ ] Verify no `.env`, credentials, or temporary visual-companion files are tracked.
- [ ] Push `feature/cline-cli-stream-monitoring` to `origin`.
