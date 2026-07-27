# OMP Agent + Dashboard MVP Implementation Plan

> **For agentic workers:** Implement the tasks in order where dependencies require it. The MVP must run without private company skills or an installed OMP binary.

**Goal:** Build a local, deterministic document-preprocessing → human gate → testcase-generation runtime and a React dashboard that observes and controls it through versioned events and commands.

**Architecture:** A runtime port separates the deterministic test runtime from an optional OMP RPC adapter. An append-only JSONL event store and local artifact store provide replayable observability; a Node API exposes run/event/artifact endpoints, SSE, and HITL commands; a React dashboard renders the runtime DAG, timeline, details, and approval actions.

**Tech Stack:** Node 22, TypeScript, Fastify, Zod, React, Vite, Vitest, SSE, JSONL/local filesystem. No broker or database is required for the MVP.

## Global Constraints

- Do not modify `tc_agent_ver2.md`.
- Do not require private company skills.
- Do not require an installed `omp` executable for the default test path.
- Do not expose raw chain-of-thought; expose summaries and evidence references.
- All events carry `schemaVersion`, `eventId`, `runId`, `sequence`, `nodeId`, `parentNodeId`, `type`, `source`, and `occurredAt`.
- All control commands carry `commandId`, `runId`, `type`, `actor`, and `expectedSequence`.
- Artifact payloads are stored by reference with metadata and content hash.
- HITL transitions are idempotent and reject stale `expectedSequence` values.

---

### Task 1: Runtime contracts, stores, test runtime, and API

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`
- Create: `src/contracts.ts`, `src/event-store.ts`, `src/artifact-store.ts`
- Create: `src/runtime.ts`, `src/test-runtime.ts`, `src/omp-rpc-adapter.ts`
- Create: `src/api.ts`, `src/server.ts`
- Create: `fixtures/sample-design.md`
- Create: `tests/contracts.test.ts`, `tests/event-store.test.ts`, `tests/test-runtime.test.ts`, `tests/api.test.ts`

**Deliverable:** A tested backend that starts a test run, emits the two-stage plan/build/evaluate pipeline, pauses at both approval gates, persists/replays events, serves SSE, stores artifacts, handles approve/reject/modify/resume/cancel/take-control, and exposes an optional OMP RPC process adapter.

**Required test-first behaviors:** event sequence/replay; artifact metadata; preprocessing extraction; approval blocking and modification; cancellation; stale command rejection; API run creation and event listing.

---

### Task 2: React observability and HITL dashboard

**Files:**
- Create: `dashboard/index.html`, `dashboard/vite.config.ts`, `dashboard/tsconfig.json`
- Create: `dashboard/src/main.tsx`, `dashboard/src/App.tsx`, `dashboard/src/api.ts`, `dashboard/src/types.ts`, `dashboard/src/styles.css`
- Create: `dashboard/src/App.test.tsx`

**Interfaces consumed:** `POST /runs`, `GET /runs`, `GET /runs/:id`, `GET /runs/:id/events`, `GET /runs/:id/stream`, `POST /runs/:id/commands/{approve|reject|modify|resume|cancel|take-control}`.

**Deliverable:** A dark, dense runtime-console UI with run creation, run list, DAG/tree, timeline, node detail, artifact references, approval card, command controls, SSE updates, cancellation, and clear disconnected/error states.

---

### Task 3: Test skill and private skill integration handoff

**Files:**
- Create: `.omp/skills/tc-dashboard-test/SKILL.md`
- Create: `docs/skill-integration.md`

**Deliverable:** A company-ready contract document and a local OMP test skill describing context injection, event emission, artifact storage, approval gates, cancellation/checkpoints, steering, redaction, idempotency, and mapping of generic OMP RPC events to domain events. The document must distinguish verified OMP APIs from adapter-owned behavior.

---

### Task 4: Integration verification

**Files:** existing implementation files only; no unrelated refactor.

**Commands:**
- `npm install`
- `npm test`
- `npm run typecheck`
- `npm run build:dashboard`
- Start API and dashboard, create a test run, approve preprocessing, modify/approve final output, and cancel a separate run.

**Acceptance:** Tests pass, type checks pass, dashboard builds, SSE receives ordered events after reconnect, artifacts are viewable by reference, both HITL gates work, and the default path does not invoke OMP or private skills.

## Phase 2 addendum — multi-runtime + MiniMax oracle

Amended 2026-07-26 to add two capabilities without disturbing the original dashboard contract:

1. **Pluggable upstream runtime** — extracted OmpRpcAdapter into src/upstream/omp.ts, added src/upstream/transport.ts (shared stdio JSONL transport — LF-only splitting per the pi RPC spec) and src/upstream/pi.ts (PiRpcAdapter normalising 20+ pi events including gent_settled, 	urn_*, compaction_*, uto_retry_*, extension_ui_request). untime.ts now dispatches by a generic executors: Partial<Record<RunMode, PipelineRuntime>> map; RunMode extended with "pi-rpc". Factory: createUpstreamAdapter(id, options) and listUpstreamAdapters().

2. **LLM provider abstraction + oracle advisor** — added src/llm/{types,mock,openai-compatible,minimax,index}.ts (MockProvider default, OpenAI-compatible base, MinimaxProvider targeting pi.MiniMax.chat/v1 with model MiniMax-M3). Added src/oracle/{prompt,index}.ts (OracleAdvisor + structured-output parser). Wired GET /runtime/info and POST /runs/:id/oracle/advise in pi.ts. Dashboard gained the LLM · ... provider pill, + NEW RUN mode picker modal, and an OracleCard inside the inspector with ASK ORACLE + structured result rendering.

Vite proxy fixed to allowlist all API-shaped paths (/runs, /artifacts, /runtime, /health) — previously the SPA shell HTML was being served for /runtime/info and oracle endpoints.

Verification: 35/35 vitest + typecheck + build + audit (0 vulnerabilities) + live E2E (curl → JSON, Playwright → modal open + ASK ORACLE + RECOMMENDATION: REVIEW pill + provider badge).
