/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, sendCommand } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("dashboard API errors", () => {
  it("preserves HTTP status for stale command recovery", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: { message: "state changed" } }),
      { status: 409, headers: { "Content-Type": "application/json" } }
    )));

    await expect(sendCommand("run_1", "approve", { expectedSequence: 1 }))
      .rejects.toEqual(expect.objectContaining({ status: 409, message: "state changed" }));
  });
});
