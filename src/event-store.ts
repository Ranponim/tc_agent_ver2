import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { eventInputSchema, runtimeEventSchema, type EventInput, type EventStore, type RuntimeEvent } from "./contracts.js";

type Listener = (event: RuntimeEvent) => void;

export class JsonlEventStore implements EventStore {
  private readonly events = new Map<string, RuntimeEvent[]>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly writes = new Map<string, Promise<void>>();

  public constructor(private readonly rootDir: string) {}

  public async initialize(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    const files = await readdir(this.rootDir);
    for (const file of files.filter(name => name.endsWith(".jsonl"))) {
      const runId = file.slice(0, -6);
      const content = await readFile(join(this.rootDir, file), "utf8");
      const parsed = content
        .split("\n")
        .filter(Boolean)
        .map(line => runtimeEventSchema.parse(JSON.parse(line) as unknown));
      this.events.set(runId, parsed.sort((a, b) => a.sequence - b.sequence));
    }
  }

  public async listRunIds(): Promise<string[]> {
    return [...this.events.keys()].sort();
  }

  public async append(runId: string, input: EventInput): Promise<RuntimeEvent> {
    const parsed = eventInputSchema.parse(input);
    const previous = this.writes.get(runId) ?? Promise.resolve();
    let result: RuntimeEvent | undefined;
    const operation = previous.then(async () => {
      const current = this.events.get(runId) ?? [];
      const event = runtimeEventSchema.parse({
        ...parsed,
        schemaVersion: 1,
        eventId: `evt_${randomUUID()}`,
        runId,
        sequence: (current.at(-1)?.sequence ?? 0) + 1,
        occurredAt: new Date().toISOString()
      });
      await appendFile(join(this.rootDir, `${runId}.jsonl`), `${JSON.stringify(event)}\n`, "utf8");
      current.push(event);
      this.events.set(runId, current);
      result = event;
      for (const listener of this.listeners.get(runId) ?? []) listener(event);
    });
    this.writes.set(runId, operation.catch(() => undefined));
    await operation;
    if (!result) throw new Error("Event append did not produce an event");
    return result;
  }

  public async list(runId: string, after = 0): Promise<RuntimeEvent[]> {
    return (this.events.get(runId) ?? []).filter(event => event.sequence > after);
  }

  public async latestSequence(runId: string): Promise<number> {
    return this.events.get(runId)?.at(-1)?.sequence ?? 0;
  }

  public subscribe(runId: string, listener: Listener): () => void {
    const listeners = this.listeners.get(runId) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(runId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(runId);
    };
  }
}
