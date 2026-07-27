import { Readable, Writable } from "node:stream";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

export interface FakeUpstreamProcess {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream | null;
  once(event: string, listener: (...args: unknown[]) => void): FakeUpstreamProcess;
  emit(event: string, ...args: unknown[]): boolean;
  kill(signal?: NodeJS.Signals): boolean;
  feedStdout(line: string): void;
  feedStderr(line: string): void;
  exitWith(code: number | null, signal?: NodeJS.Signals | null): void;
  stdinChunks(): string[];
}

export function makeFakeSpawn(): {
  child: FakeUpstreamProcess;
  spawn: typeof import("node:child_process").spawn;
} {
  const stdinChunks: string[] = [];
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      stdinChunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      callback();
    }
  });

  const stdout = new Readable({
    read() {
      /* push() is invoked manually from feedStdout */
    }
  });
  stdout.setEncoding("utf8");

  const stderr = new Readable({
    read() {
      /* push() invoked manually from feedStderr */
    }
  });
  stderr.setEncoding("utf8");

  const emitter = new EventEmitter();

  const child: FakeUpstreamProcess = {
    stdin,
    stdout,
    stderr,
    once(event: string, listener: (...args: unknown[]) => void) {
      emitter.once(event, listener);
      return child;
    },
    emit(event: string, ...args: unknown[]) {
      return emitter.emit(event, ...args);
    },
    kill(signal?: NodeJS.Signals) {
      emitter.emit("exit", null, signal ?? "SIGTERM");
      return true;
    },
    feedStdout(line: string) {
      stdout.push(`${line}\n`);
    },
    feedStderr(line: string) {
      stderr.push(line);
    },
    exitWith(code: number | null, signal: NodeJS.Signals | null = null) {
      stdout.push(null);
      emitter.emit("exit", code, signal);
    },
    stdinChunks() {
      return stdinChunks.slice();
    }
  };

  const spawn = ((..._args: unknown[]) => child as unknown as ChildProcess) as unknown as typeof import("node:child_process").spawn;
  return { child, spawn };
}
