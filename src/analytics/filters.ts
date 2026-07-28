import { z } from "zod";
import { runModeSchema, runStatusSchema } from "../contracts.js";
import type { AnalyticsFilters } from "./types.js";

export const DEFAULT_ANALYTICS_CACHE_TTL_MS = 30_000;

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

const timestamp = z.string()
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());

const querySchema = z.object({
  from: timestamp.optional(),
  to: timestamp.optional(),
  skill: freeFormDimension,
  harness: freeFormDimension,
  mode: modeDimension,
  status: statusDimension,
  artifactKind: freeFormDimension
});

export function parseAnalyticsQuery(
  query: Record<string, unknown>,
  now = new Date()
): AnalyticsFilters {
  const parsed = querySchema.parse(query);
  const to = parsed.to ?? new Date(
    Math.ceil(now.getTime() / DEFAULT_ANALYTICS_CACHE_TTL_MS)
      * DEFAULT_ANALYTICS_CACHE_TTL_MS
  ).toISOString();
  const from = parsed.from
    ? parsed.from
    : new Date(new Date(to).getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

  if (new Date(from).getTime() >= new Date(to).getTime()) {
    throw new z.ZodError([{
      code: z.ZodIssueCode.custom,
      path: ["from"],
      message: "from must be earlier than to"
    }]);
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
