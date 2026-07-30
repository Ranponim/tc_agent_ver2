import type { EventInput, RuntimeContext } from "../contracts.js";
import { summarizeAndPromote } from "./summarize.js";
import type { UpstreamEvent } from "./transport.js";

type NormalizedEvent = Omit<EventInput, "source" | "visibility">;

export class OrderedUpstreamEvents {
  private pending = Promise.resolve();

  public constructor(
    private readonly context: RuntimeContext,
    private readonly source: string
  ) {}

  public enqueue(event: UpstreamEvent, normalized: NormalizedEvent | undefined, after?: () => Promise<void>): Promise<void> {
    this.pending = this.pending.then(async () => {
      if (normalized) {
        const promotedPayload = await summarizeAndPromote(event as Record<string, unknown>, {
          runId: this.context.runId,
          artifactStore: this.context.artifactStore
        });
        const artifacts = Array.isArray(promotedPayload.artifacts) ? promotedPayload.artifacts : [];
        const payload = artifacts.length > 0 && isRecord(normalized.payload)
          ? { ...normalized.payload, artifacts }
          : normalized.payload;
        await this.context.emit({ ...normalized, payload, source: this.source, visibility: "summary" });
        for (const artifact of artifacts) {
          await this.context.emit({
            nodeId: normalized.nodeId,
            parentNodeId: normalized.parentNodeId,
            type: "artifact.created",
            source: this.source,
            payload: artifact,
            visibility: "summary"
          });
        }
      }
      await after?.();
    });
    return this.pending;
  }

  public async drain(): Promise<void> {
    await this.pending;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
