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
        const payload = await summarizeAndPromote(event as Record<string, unknown>, {
          runId: this.context.runId,
          artifactStore: this.context.artifactStore
        });
        await this.context.emit({ ...normalized, payload, source: this.source, visibility: "summary" });
        const artifacts = Array.isArray(payload.artifacts) ? payload.artifacts : [];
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
