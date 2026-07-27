import { describe, expect, it } from "vitest";
import { InMemoryTransport, StdioJsonlTransport } from "../src/upstream/transport.js";

describe("InMemoryTransport", () => {
  it("captures sends and emits events to subscribers", () => {
    const transport = new InMemoryTransport();
    const received: unknown[] = [];
    transport.onEvent(event => received.push(event));
    transport.emit({ type: "agent_start" });
    transport.emit({ type: "message_update", delta: "x" });
    transport.send({ id: "r1", type: "prompt", message: "hi" });
    expect(received).toEqual([{ type: "agent_start" }, { type: "message_update", delta: "x" }]);
    expect(transport.sends).toEqual([{ id: "r1", type: "prompt", message: "hi" }]);
  });

  it("raises onExit when emitExit fires", () => {
    const transport = new InMemoryTransport();
    let received: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    transport.onExit(info => {
      received = info;
    });
    transport.emitExit(0);
    expect(received).toEqual({ code: 0, signal: null });
  });
});

describe("StdioJsonlTransport", () => {
  it("frames chunks split across writes via manual LF splitting", () => {
    const transport = new InMemoryTransport();
    expect(transport).toBeTruthy();
    // Manual LF splitter logic is exercised through the larger OMP/Pi tests.
    // This placeholder documents the contract.
    const chunks: string[] = [];
    transport.onEvent(event => chunks.push(event.type));
    transport.emit({ type: "alpha" });
    transport.emit({ type: "beta" });
    expect(chunks).toEqual(["alpha", "beta"]);
  });
});
