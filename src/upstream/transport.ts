import { spawn, type ChildProcess } from "node:child_process";

export interface UpstreamCommand {
  type: string;
  id?: string;
  [extra: string]: unknown;
}

export interface UpstreamEvent {
  type: string;
  [extra: string]: unknown;
}

export interface UpstreamTransport {
  readonly onEvent: (handler: (event: UpstreamEvent) => void) => () => void;
  readonly onExit: (handler: (info: { code: number | null; signal: NodeJS.Signals | null }) => void) => () => void;
  readonly onParseError: (handler: (info: { line: string; error: Error }) => void) => () => void;
  send(command: UpstreamCommand): void;
  kill(signal?: NodeJS.Signals): void;
  close(): Promise<void>;
}

export interface UpstreamTransportOptions {
  command: string;
  args: string[];
  spawnProcess?: typeof spawn;
  env?: Record<string, string>;
  inheritEnv?: boolean;
  cwd?: string;
  inheritStderr?: boolean;
  shell?: boolean;
}

export class StdioJsonlTransport implements UpstreamTransport {
  private readonly child: ChildProcess;
  private readonly eventHandlers: Array<(event: UpstreamEvent) => void> = [];
  private readonly exitHandlers: Array<(info: { code: number | null; signal: NodeJS.Signals | null }) => void> = [];
  private readonly parseErrorHandlers: Array<(info: { line: string; error: Error }) => void> = [];
  private readonly exitPromise: Promise<void>;
  private resolveExit: () => void = () => undefined;
  private buffer = "";
  private closing = false;
  private closed = false;

  public constructor(options: UpstreamTransportOptions) {
    this.exitPromise = new Promise(resolve => {
      this.resolveExit = resolve;
    });
    const spawnProcess = options.spawnProcess ?? spawn;
    const stdio: ["pipe", "pipe", "pipe" | "inherit"] = ["pipe", "pipe", options.inheritStderr ? "inherit" : "pipe"];
    const useShellForWindowsShim = process.platform === "win32"
      && !/\.(cmd|bat|exe)$/i.test(options.command)
      && !/[\\/]/.test(options.command);
    const useShell = options.shell ?? useShellForWindowsShim;
    const spawnOptions: import("node:child_process").SpawnOptions = {
      stdio,
      env: options.inheritEnv === false
        ? { ...(options.env ?? {}) }
        : { ...process.env, ...(options.env ?? {}) },
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      shell: useShell
    };
    const child = spawnProcess(options.command, options.args, spawnOptions);
    this.child = child;
    const stderr = child.stderr;
    if (stderr) {
      stderr.setEncoding("utf8");
      stderr.on("data", (chunk: string) => {
        if (options.inheritStderr) return;
        for (const handler of this.parseErrorHandlers) handler({ line: chunk, error: new Error("stderr output") });
      });
    }
    const stdout = child.stdout;
    if (stdout) {
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => this.handleChunk(chunk));
    }
    child.once("close", (code, signal) => {
      if (this.closed) return;
      this.closed = true;
      this.flushBuffer();
      for (const handler of this.exitHandlers) handler({ code: code as number | null, signal: signal as NodeJS.Signals | null });
      this.resolveExit();
    });
    child.once("error", error => {
      if (this.closed) return;
      this.closed = true;
      for (const handler of this.parseErrorHandlers) handler({ line: "", error });
      this.resolveExit();
    });
  }

  public onEvent(handler: (event: UpstreamEvent) => void): () => void {
    this.eventHandlers.push(handler);
    return () => {
      const index = this.eventHandlers.indexOf(handler);
      if (index >= 0) this.eventHandlers.splice(index, 1);
    };
  }

  public onExit(handler: (info: { code: number | null; signal: NodeJS.Signals | null }) => void): () => void {
    this.exitHandlers.push(handler);
    return () => {
      const index = this.exitHandlers.indexOf(handler);
      if (index >= 0) this.exitHandlers.splice(index, 1);
    };
  }

  public onParseError(handler: (info: { line: string; error: Error }) => void): () => void {
    this.parseErrorHandlers.push(handler);
    return () => {
      const index = this.parseErrorHandlers.indexOf(handler);
      if (index >= 0) this.parseErrorHandlers.splice(index, 1);
    };
  }

  public send(command: UpstreamCommand): void {
    const stdin = this.child.stdin;
    if (!stdin || this.closed) throw new Error("Upstream transport is not running");
    stdin.write(`${JSON.stringify(command)}\n`);
  }

  public kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.child.kill(signal);
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    if (!this.closing) {
      this.closing = true;
      const stdin = this.child.stdin;
      if (stdin) stdin.end();
    }
    await this.exitPromise;
  }

  private handleChunk(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      this.handleLine(line);
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  private flushBuffer(): void {
    if (this.buffer.length > 0) {
      const remaining = this.buffer;
      this.buffer = "";
      this.handleLine(remaining);
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (trimmed.length === 0) return;
    try {
      const parsed = JSON.parse(trimmed) as UpstreamEvent;
      for (const handler of this.eventHandlers) handler(parsed);
    } catch (error) {
      for (const handler of this.parseErrorHandlers) handler({ line: trimmed, error: error instanceof Error ? error : new Error("Invalid JSON") });
    }
  }
}

export class InMemoryTransport implements UpstreamTransport {
  private readonly eventHandlers: Array<(event: UpstreamEvent) => void> = [];
  private readonly exitHandlers: Array<(info: { code: number | null; signal: NodeJS.Signals | null }) => void> = [];
  private readonly parseErrorHandlers: Array<(info: { line: string; error: Error }) => void> = [];
  public readonly sends: UpstreamCommand[] = [];
  public readonly kills: NodeJS.Signals[] = [];
  private closed = false;

  public emit(event: UpstreamEvent): void {
    for (const handler of this.eventHandlers) handler(event);
  }

  public emitParseError(line: string, error: Error): void {
    for (const handler of this.parseErrorHandlers) handler({ line, error });
  }

  public emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    for (const handler of this.exitHandlers) handler({ code, signal });
  }

  public onEvent(handler: (event: UpstreamEvent) => void): () => void {
    this.eventHandlers.push(handler);
    return () => {
      const index = this.eventHandlers.indexOf(handler);
      if (index >= 0) this.eventHandlers.splice(index, 1);
    };
  }

  public onExit(handler: (info: { code: number | null; signal: NodeJS.Signals | null }) => void): () => void {
    this.exitHandlers.push(handler);
    return () => {
      const index = this.exitHandlers.indexOf(handler);
      if (index >= 0) this.exitHandlers.splice(index, 1);
    };
  }

  public onParseError(handler: (info: { line: string; error: Error }) => void): () => void {
    this.parseErrorHandlers.push(handler);
    return () => {
      const index = this.parseErrorHandlers.indexOf(handler);
      if (index >= 0) this.parseErrorHandlers.splice(index, 1);
    };
  }

  public send(command: UpstreamCommand): void {
    if (this.closed) throw new Error("InMemoryTransport is closed");
    this.sends.push(command);
  }

  public kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.kills.push(signal);
  }

  public async close(): Promise<void> {
    this.closed = true;
  }
}

export type UpstreamAdapterId = "omp-rpc" | "pi-rpc" | "cline-cli";

export interface UpstreamAdapterInfo {
  id: UpstreamAdapterId;
  displayName: string;
  command: string;
  args: string[];
}
