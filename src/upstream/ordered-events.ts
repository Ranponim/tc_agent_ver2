import type {
  ArtifactProducer,
  EventInput,
  RuntimeContext
} from "../contracts.js";
import { summarizeAndPromote } from "./summarize.js";
import type { UpstreamEvent } from "./transport.js";

type NormalizedEvent = Omit<EventInput, "source" | "visibility">;

function explicitString(
  event: Record<string, unknown>,
  key: string
): string | undefined {
  const value = event[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function explicitProducer(event: Record<string, unknown>): ArtifactProducer | undefined {
  const agentId = explicitString(event, "agentId");
  const skillId = explicitString(event, "skillId");
  const harness = explicitString(event, "harness");
  const nodeId = explicitString(event, "nodeId");
  const phase = event.phase === "plan"
    || event.phase === "build"
    || event.phase === "evaluate"
    ? event.phase
    : undefined;
  const producer: ArtifactProducer = {
    ...(agentId ? { agentId } : {}),
    ...(skillId ? { skillId } : {}),
    ...(harness ? { harness } : {}),
    ...(phase ? { phase } : {}),
    ...(nodeId ? { nodeId } : {})
  };
  return Object.keys(producer).length > 0 ? producer : undefined;
}

export class OrderedUpstreamEvents {
  private pending = Promise.resolve();

  public constructor(
    private readonly context: RuntimeContext,
    private readonly source: string
  ) {}

  public enqueue(event: UpstreamEvent, normalized: NormalizedEvent | undefined, after?: () => Promise<void>): Promise<void> {
    this.pending = this.pending.then(async () => {
      if (normalized) {
        const upstreamEvent = event as Record<string, unknown>;
        const producer = explicitProducer(upstreamEvent);
        const payload = await summarizeAndPromote(upstreamEvent, {
          runId: this.context.runId,
          artifactStore: this.context.artifactStore,
          ...(producer ? { producer } : {})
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
