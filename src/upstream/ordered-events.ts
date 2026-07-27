import type { EventInput, RuntimeContext } from "../contracts.js";
import { summarizeAndPromote } from "./summarize.js";
import { FileArtifactTracker, isArtifactPromotionFailure } from "./file-artifacts.js";
import type { UpstreamEvent } from "./transport.js";

type NormalizedEvent = Omit<EventInput, "source" | "visibility">;

export class OrderedUpstreamEvents {
  private pending = Promise.resolve();
  private readonly fileArtifacts: FileArtifactTracker | undefined;

  public constructor(
    private readonly context: RuntimeContext,
    private readonly source: string
  ) {
    if (context.artifactStore) this.fileArtifacts = new FileArtifactTracker(context.artifactStore, context.runId);
  }

  public enqueue(event: UpstreamEvent, normalized: NormalizedEvent | undefined, after?: () => Promise<void>): Promise<void> {
    this.pending = this.pending.then(async () => {
      if (normalized) {
        const normalizedPayload = normalized.payload;
        const toolName = normalizedPayload && typeof normalizedPayload === "object" && !Array.isArray(normalizedPayload)
          && typeof (normalizedPayload as Record<string, unknown>).toolName === "string"
          ? (normalizedPayload as Record<string, unknown>).toolName as string
          : undefined;
        const payload = await summarizeAndPromote(event as Record<string, unknown>, {
          runId: this.context.runId,
          artifactStore: this.context.artifactStore,
          toolName
        });
        await this.context.emit({ ...normalized, payload, source: this.source, visibility: "summary" });
        const fileArtifact = await this.fileArtifacts?.observe(event);
        if (fileArtifact) {
          await this.context.emit({
            nodeId: normalized.nodeId,
            parentNodeId: normalized.parentNodeId,
            type: isArtifactPromotionFailure(fileArtifact) ? "artifact.promotion_failed" : "artifact.created",
            source: this.source,
            payload: fileArtifact,
            visibility: "summary"
          });
        }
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
