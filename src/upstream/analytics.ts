import type {
  CanonicalActivity,
  RuntimeAnalyticsMapper
} from "../analytics/index.js";
import type { RuntimeEvent } from "../contracts.js";

type HarnessPhase = "plan" | "build" | "evaluate";
type Lifecycle = "started" | "completed";

const OMP_TOOL_LIFECYCLES = {
  "omp.tool.started": "started",
  "omp.tool.finished": "completed"
} as const;

const PI_TOOL_LIFECYCLES = {
  "pi.tool.started": "started",
  "pi.tool.finished": "completed"
} as const;

const OMP_HARNESS_LIFECYCLES = {
  "omp.agent.started": "started",
  "omp.agent.finished": "completed"
} as const;

const PI_HARNESS_LIFECYCLES = {
  "pi.agent.started": "started",
  "pi.agent.finished": "completed",
  "pi.agent.settled": "completed"
} as const;

function payloadRecord(event: RuntimeEvent): Record<string, unknown> | undefined {
  return typeof event.payload === "object"
    && event.payload !== null
    && !Array.isArray(event.payload)
    ? event.payload as Record<string, unknown>
    : undefined;
}

function explicitString(
  payload: Record<string, unknown>,
  key: string
): string | undefined {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function explicitPhase(payload: Record<string, unknown>): HarnessPhase | undefined {
  const value = payload.phase;
  return value === "plan" || value === "build" || value === "evaluate"
    ? value
    : undefined;
}

function base(
  event: RuntimeEvent,
  nodeId = event.nodeId
): Pick<
  CanonicalActivity,
  "eventId" | "runId" | "nodeId" | "occurredAt" | "sequence"
> {
  return {
    eventId: event.eventId,
    runId: event.runId,
    nodeId,
    occurredAt: event.occurredAt,
    sequence: event.sequence
  };
}

function mapExplicitSkill(
  event: RuntimeEvent,
  lifecycles: Readonly<Record<string, "started" | "completed">>
): CanonicalActivity | undefined {
  const declaredLifecycle = lifecycles[event.type];
  const payload = payloadRecord(event);
  if (!declaredLifecycle || !payload) return undefined;
  const skillId = explicitString(payload, "skillId");
  const invocationId = explicitString(payload, "invocationId");
  if (!skillId || !invocationId) return undefined;
  const lifecycle = declaredLifecycle === "completed" && payload.isError === true
    ? "failed"
    : declaredLifecycle;
  return {
    ...base(event),
    kind: "skill",
    skillId,
    invocationId,
    lifecycle
  };
}

function mapExplicitHarness(
  event: RuntimeEvent,
  lifecycles: Readonly<Record<string, Lifecycle>>
): CanonicalActivity | undefined {
  const lifecycle = lifecycles[event.type];
  const payload = payloadRecord(event);
  if (!lifecycle || !payload) return undefined;
  const harness = explicitString(payload, "harness");
  const phase = explicitPhase(payload);
  const phaseInvocationId = explicitString(payload, "phaseInvocationId");
  if (!harness || !phase || !phaseInvocationId) return undefined;
  return {
    ...base(event, phaseInvocationId),
    kind: "harness",
    harness,
    phase,
    lifecycle
  };
}

export const mapOmpAnalyticsActivity: RuntimeAnalyticsMapper = (event) =>
  mapExplicitSkill(event, OMP_TOOL_LIFECYCLES)
  ?? mapExplicitHarness(event, OMP_HARNESS_LIFECYCLES);

export const mapPiAnalyticsActivity: RuntimeAnalyticsMapper = (event) =>
  mapExplicitSkill(event, PI_TOOL_LIFECYCLES)
  ?? mapExplicitHarness(event, PI_HARNESS_LIFECYCLES);

export const UPSTREAM_ANALYTICS_MAPPERS: readonly RuntimeAnalyticsMapper[] =
  Object.freeze([
    mapOmpAnalyticsActivity,
    mapPiAnalyticsActivity
  ]);
