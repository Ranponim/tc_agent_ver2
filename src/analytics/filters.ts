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

const timestamp = z.string().transform((value, context) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Invalid datetime"
    });
    return z.NEVER;
  }
  return date.toISOString();
});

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
  const to = parsed.to ?? now.toISOString();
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
