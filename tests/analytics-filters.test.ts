import { describe, expect, it } from "vitest";
import { analyticsCacheKey, parseAnalyticsQuery } from "../src/analytics/index.js";

describe("analytics query parsing", () => {
  it("defaults to the previous seven days using an exclusive upper bound", () => {
    const now = new Date("2026-07-28T12:00:00.000Z");
    expect(parseAnalyticsQuery({}, now)).toMatchObject({
      from: "2026-07-21T12:00:00.000Z",
      to: "2026-07-28T12:00:00.000Z",
      skills: [],
      harnesses: [],
      modes: [],
      statuses: [],
      artifactKinds: []
    });
  });

  it("gives implicit ranges one stable cache identity within a 30-second window", () => {
    const first = parseAnalyticsQuery({}, new Date("2026-07-28T12:00:01.000Z"));
    const second = parseAnalyticsQuery({}, new Date("2026-07-28T12:00:29.999Z"));

    expect(first).toMatchObject({
      from: "2026-07-21T12:00:30.000Z",
      to: "2026-07-28T12:00:30.000Z"
    });
    expect(analyticsCacheKey(second)).toBe(analyticsCacheKey(first));
  });

  it("uses the implicit window upper bound so current runs remain eligible", () => {
    expect(parseAnalyticsQuery(
      {},
      new Date("2026-07-28T12:00:16.000Z")
    )).toMatchObject({
      from: "2026-07-21T12:00:30.000Z",
      to: "2026-07-28T12:00:30.000Z"
    });
  });

  it("changes implicit identity at the next window and leaves explicit bounds exact", () => {
    const beforeBoundary = parseAnalyticsQuery(
      {},
      new Date("2026-07-28T12:00:29.999Z")
    );
    const afterBoundary = parseAnalyticsQuery(
      {},
      new Date("2026-07-28T12:00:30.001Z")
    );
    const explicit = parseAnalyticsQuery({
      from: "2026-07-21T12:00:01.234Z",
      to: "2026-07-28T12:00:01.234Z"
    }, new Date("2026-07-28T12:00:29.999Z"));

    expect(analyticsCacheKey(afterBoundary)).not.toBe(analyticsCacheKey(beforeBoundary));
    expect(explicit).toMatchObject({
      from: "2026-07-21T12:00:01.234Z",
      to: "2026-07-28T12:00:01.234Z"
    });
  });

  it("normalizes repeated filters for stable cache keys", () => {
    const a = parseAnalyticsQuery({
      skill: ["beta", "alpha", "alpha"],
      mode: ["pi-rpc", "test"],
      from: "2026-07-01T00:00:00Z",
      to: "2026-08-01T00:00:00Z"
    });
    const b = parseAnalyticsQuery({
      mode: ["test", "pi-rpc"],
      skill: ["alpha", "beta"],
      from: "2026-07-01T00:00:00.000Z",
      to: "2026-08-01T00:00:00.000Z"
    });
    expect(analyticsCacheKey(a)).toBe(analyticsCacheKey(b));
  });

  it("rejects inverted ranges", () => {
    expect(() => parseAnalyticsQuery({
      from: "2026-08-01T00:00:00Z",
      to: "2026-07-01T00:00:00Z"
    })).toThrow("from must be earlier than to");
  });

  it("rejects ISO timestamps with impossible calendar dates", () => {
    expect(() => parseAnalyticsQuery({
      from: "2026-02-30T00:00:00Z"
    })).toThrow();
  });
});
