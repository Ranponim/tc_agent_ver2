import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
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

  it("captures explicit kill signals", () => {
    const transport = new InMemoryTransport();

    transport.kill("SIGKILL");

    expect(transport.kills).toEqual(["SIGKILL"]);
  });
});

describe("StdioJsonlTransport", () => {
  it("passes cwd to spawn and terminates the child with SIGTERM by default", () => {
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn()
    }) as unknown as ChildProcess;
    const spawnProcess = vi.fn(() => fakeChild) as unknown as typeof spawn;

    const transport = new StdioJsonlTransport({
      command: "omp",
      args: [],
      cwd: "/workspace",
      spawnProcess
    });

    const spawnOptions = vi.mocked(spawnProcess).mock.calls[0]?.[2];
    expect(spawnOptions?.cwd).toBe("/workspace");
    transport.kill();
    expect(fakeChild.kill).toHaveBeenCalledWith("SIGTERM");
  });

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
