import { z } from "zod";
import { runModeSchema, runStatusSchema } from "../contracts.js";
import type { AnalyticsFilters } from "./types.js";

const asArray = (value: unknown): unknown =>
  typeof value === "string" ? [value] : value;

const freeFormDimension = z.preprocess(
  asArray,
  z.array(z.string()).transform((values) =>
    [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort()
  )
).default([]);

const modeDimension = z.preprocess(
  asArray,
  z.array(runModeSchema).transform((values) => [...new Set(values)].sort())
).default([]);

const statusDimension = z.preprocess(
  asArray,
  z.array(runStatusSchema).transform((values) => [...new Set(values)].sort())
).default([]);

const querySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  skill: freeFormDimension,
  harness: freeFormDimension,
  mode: modeDimension,
  status: statusDimension,
  artifactKind: freeFormDimension
});

function normalizeTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("invalid timestamp");
  }
  return date.toISOString();
}

export function parseAnalyticsQuery(
  query: Record<string, unknown>,
  now = new Date()
): AnalyticsFilters {
  const parsed = querySchema.parse(query);
  const to = parsed.to ? normalizeTimestamp(parsed.to) : now.toISOString();
  const from = parsed.from
    ? normalizeTimestamp(parsed.from)
    : new Date(new Date(to).getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

  if (new Date(from).getTime() >= new Date(to).getTime()) {
    throw new Error("from must be earlier than to");
  }

  return {
    from,
    to,
    skills: parsed.skill,
    harnesses: parsed.harness,
    modes: parsed.mode,
    statuses: parsed.status,
    artifactKinds: parsed.artifactKind
  };
}

export function analyticsCacheKey(filters: AnalyticsFilters): string {
  return JSON.stringify(filters);
}
