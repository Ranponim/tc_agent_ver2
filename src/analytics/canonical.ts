import type { RuntimeEvent } from "../contracts.js";

interface CanonicalActivityBase {
  eventId: string;
  runId: string;
  nodeId: string;
  occurredAt: string;
  sequence?: number;
}

export interface CanonicalHarnessActivity extends CanonicalActivityBase {
  kind: "harness";
  harness: string;
  phase: "plan" | "build" | "evaluate";
  lifecycle: "started" | "completed" | "failed";
}

export interface CanonicalSkillActivity extends CanonicalActivityBase {
  kind: "skill";
  skillId: string;
  invocationId: string;
  lifecycle: "started" | "completed" | "failed";
}

export interface CanonicalApprovalActivity extends CanonicalActivityBase {
  kind: "approval";
  approvalId: string;
  lifecycle: "requested" | "approved" | "modified" | "rejected";
}

export type CanonicalActivity =
  | CanonicalHarnessActivity
  | CanonicalSkillActivity
  | CanonicalApprovalActivity;

export type RuntimeAnalyticsMapper = (event: RuntimeEvent) => CanonicalActivity | undefined;

const HARNESS_TYPES = {
  "harness.plan.started": ["plan", "started"],
  "harness.plan.finished": ["plan", "completed"],
  "harness.plan.failed": ["plan", "failed"],
  "harness.build.started": ["build", "started"],
  "harness.build.finished": ["build", "completed"],
  "harness.build.failed": ["build", "failed"],
  "harness.evaluate.started": ["evaluate", "started"],
  "harness.evaluate.finished": ["evaluate", "completed"],
  "harness.evaluate.failed": ["evaluate", "failed"]
} as const;

const SKILL_TYPES = {
  "skill.started": "started",
  "skill.finished": "completed",
  "skill.failed": "failed"
} as const;

const APPROVAL_TYPES = {
  "approval.requested": "requested",
  "approval.approved": "approved",
  "approval.modified": "modified",
  "approval.rejected": "rejected"
} as const;

function activityBase(event: RuntimeEvent): CanonicalActivityBase {
  return {
    eventId: event.eventId,
    runId: event.runId,
    nodeId: event.nodeId,
    occurredAt: event.occurredAt,
    sequence: event.sequence
  };
}

function payloadString(payload: unknown, key: string): string | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function hasType(types: object, type: string): boolean {
  return Object.prototype.hasOwnProperty.call(types, type);
}

function isNativeType(type: string): boolean {
  return hasType(HARNESS_TYPES, type) || hasType(SKILL_TYPES, type) || hasType(APPROVAL_TYPES, type);
}

function mapNativeActivity(event: RuntimeEvent): CanonicalActivity | undefined {
  const harness = hasType(HARNESS_TYPES, event.type)
    ? HARNESS_TYPES[event.type as keyof typeof HARNESS_TYPES]
    : undefined;
  if (harness) {
    const harnessId = event.source.trim();
    if (!harnessId) return undefined;
    return { ...activityBase(event), kind: "harness", harness: harnessId, phase: harness[0], lifecycle: harness[1] };
  }

  const skillLifecycle = hasType(SKILL_TYPES, event.type)
    ? SKILL_TYPES[event.type as keyof typeof SKILL_TYPES]
    : undefined;
  if (skillLifecycle) {
    const skillId = payloadString(event.payload, "skillId");
    const invocationId = payloadString(event.payload, "invocationId");
    if (!skillId || !invocationId) return undefined;
    return { ...activityBase(event), kind: "skill", skillId, invocationId, lifecycle: skillLifecycle };
  }

  const approvalLifecycle = hasType(APPROVAL_TYPES, event.type)
    ? APPROVAL_TYPES[event.type as keyof typeof APPROVAL_TYPES]
    : undefined;
  if (approvalLifecycle) {
    const approvalId = payloadString(event.payload, "approvalId");
    if (!approvalId) return undefined;
    return { ...activityBase(event), kind: "approval", approvalId, lifecycle: approvalLifecycle };
  }

  return undefined;
}

function normalizeMappedActivity(
  activity: CanonicalActivity,
  event: RuntimeEvent
): CanonicalActivity | undefined {
  const nodeId = activity.nodeId.trim();
  if (!nodeId) return undefined;
  const eventBase = activityBase(event);
  const base = { ...eventBase, nodeId };
  if (activity.kind === "harness") {
    const harness = activity.harness.trim();
    return harness ? { ...activity, ...base, harness } : undefined;
  }
  if (activity.kind === "skill") {
    const skillId = activity.skillId.trim();
    const invocationId = activity.invocationId.trim();
    return skillId && invocationId
      ? { ...activity, ...base, skillId, invocationId }
      : undefined;
  }
  const approvalId = activity.approvalId.trim();
  return approvalId ? { ...activity, ...base, approvalId } : undefined;
}

export function mapCanonicalActivity(
  event: RuntimeEvent,
  upstreamMappers: readonly RuntimeAnalyticsMapper[] = []
): CanonicalActivity | undefined {
  const nativeActivity = mapNativeActivity(event);
  if (nativeActivity || isNativeType(event.type)) return nativeActivity;

  for (const mapper of upstreamMappers) {
    const activity = mapper(event);
    if (activity) return normalizeMappedActivity(activity, event);
  }

  return undefined;
}
