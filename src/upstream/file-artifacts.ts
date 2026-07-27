import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { ArtifactMetadata, ArtifactStore } from "../contracts.js";
import type { UpstreamEvent } from "./transport.js";

interface ObservedWrite {
  toolCallId: string;
  path: string;
}

export interface ArtifactPromotionFailure {
  type: "artifact.promotion_failed";
  toolCallId: string;
  path: string;
  error: {
    message: string;
    code: "file_unavailable";
  };
}

export type FileArtifactObservation = ArtifactMetadata | ArtifactPromotionFailure;

const contentTypes: Readonly<Record<string, string>> = {
  ".csv": "text/csv",
  ".html": "text/html",
  ".json": "application/json",
  ".md": "text/markdown",
  ".pdf": "application/pdf",
  ".txt": "text/plain"
};

export class FileArtifactTracker {
  private readonly writes = new Map<string, ObservedWrite>();
  private readonly completedToolCallIds = new Set<string>();

  public constructor(
    private readonly artifactStore: ArtifactStore,
    private readonly runId: string
  ) {}

  public async observe(event: UpstreamEvent): Promise<FileArtifactObservation | undefined> {
    if (event.type === "tool_execution_start") {
      const write = observedWrite(event);
      if (write && !this.completedToolCallIds.has(write.toolCallId)) this.writes.set(write.toolCallId, write);
      return undefined;
    }

    if (event.type !== "tool_execution_end") return undefined;
    const toolCallId = toolCallIdFrom(event);
    if (!toolCallId) return undefined;
    const write = this.writes.get(toolCallId);
    if (!write) return undefined;
    this.writes.delete(toolCallId);
    this.completedToolCallIds.add(toolCallId);
    if (isError(event)) return undefined;

    try {
      const file = await stat(write.path);
      if (!file.isFile()) throw new Error("Observed write path is not a file");
      const bytes = await readFile(write.path);
      return await this.artifactStore.put(
        this.runId,
        basename(write.path),
        bytes,
        contentTypeFor(write.path),
        "agent-output"
      );
    } catch (error) {
      return promotionFailure(write, error);
    }
  }
}

export function isArtifactPromotionFailure(observation: FileArtifactObservation): observation is ArtifactPromotionFailure {
  return "type" in observation && observation.type === "artifact.promotion_failed";
}

function observedWrite(event: UpstreamEvent): ObservedWrite | undefined {
  const toolName = toolNameFrom(event);
  if (toolName !== "write" && toolName !== "write_file") return undefined;
  const toolCallId = toolCallIdFrom(event);
  const path = pathFrom(event);
  return toolCallId && path ? { toolCallId, path } : undefined;
}

function toolNameFrom(event: UpstreamEvent): string | undefined {
  if (typeof event.toolName === "string") return event.toolName;
  const toolCall = asRecord(event.toolCall);
  return typeof toolCall?.name === "string" ? toolCall.name : undefined;
}

function toolCallIdFrom(event: UpstreamEvent): string | undefined {
  if (typeof event.toolCallId === "string") return event.toolCallId;
  const toolCall = asRecord(event.toolCall);
  if (typeof toolCall?.id === "string") return toolCall.id;
  for (const result of [event.toolResult, event.result]) {
    const value = asRecord(result)?.toolCallId;
    if (typeof value === "string") return value;
  }
  return undefined;
}

function pathFrom(event: UpstreamEvent): string | undefined {
  for (const args of [event.args, asRecord(event.toolCall)?.args, event.input]) {
    const path = asRecord(args)?.path;
    if (typeof path === "string" && path.length > 0) return path;
  }
  return undefined;
}

function isError(event: UpstreamEvent): boolean {
  if (event.isError === true) return true;
  return [event.toolResult, event.result].some(result => asRecord(result)?.isError === true);
}

function contentTypeFor(path: string): string {
  return contentTypes[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function promotionFailure(write: ObservedWrite, error: unknown): ArtifactPromotionFailure {
  void error;
  return {
    type: "artifact.promotion_failed",
    toolCallId: write.toolCallId,
    path: basename(write.path),
    error: {
      code: "file_unavailable",
      message: "The observed output file could not be promoted."
    }
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
