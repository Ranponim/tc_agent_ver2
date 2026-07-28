import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ArtifactMetadata,
  ArtifactProducer,
  ArtifactPutOptions,
  ArtifactStore
} from "./contracts.js";

type StoredMetadata = ArtifactMetadata & { storagePath: string };

function safeName(name: string): string {
  const normalized = name.replace(/[^a-zA-Z0-9._-]/g, "_");
  return normalized || "artifact.bin";
}

function normalizeIdentifier(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeProducer(producer: ArtifactProducer | undefined): ArtifactProducer | undefined {
  if (!producer) return undefined;
  const agentId = normalizeIdentifier(producer.agentId);
  const skillId = normalizeIdentifier(producer.skillId);
  const harness = normalizeIdentifier(producer.harness);
  const nodeId = normalizeIdentifier(producer.nodeId);
  const normalized: ArtifactProducer = {
    ...(agentId ? { agentId } : {}),
    ...(skillId ? { skillId } : {}),
    ...(harness ? { harness } : {}),
    ...(producer.phase ? { phase: producer.phase } : {}),
    ...(nodeId ? { nodeId } : {})
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export class LocalArtifactStore implements ArtifactStore {
  private readonly metadata = new Map<string, StoredMetadata>();
  private readonly listeners = new Set<(artifact: ArtifactMetadata) => void>();

  public constructor(private readonly rootDir: string) {}

  public async initialize(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    const files = await readdir(this.rootDir);
    for (const file of files.filter(name => name.endsWith(".metadata.json"))) {
      const stored = JSON.parse(await readFile(join(this.rootDir, file), "utf8")) as StoredMetadata;
      this.metadata.set(stored.artifactId, stored);
    }
  }

  public async put(
    runId: string,
    name: string,
    content: string | Uint8Array,
    contentType: string,
    kind: string,
    options: ArtifactPutOptions = {}
  ): Promise<ArtifactMetadata> {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const artifactId = `artifact_${randomUUID()}`;
    const storedPath = join(this.rootDir, `${artifactId}-${safeName(name)}`);
    const producer = normalizeProducer(options.producer);
    const metadata: StoredMetadata = {
      artifactId,
      runId,
      name: safeName(name),
      kind: kind.trim(),
      uri: `artifact://${runId}/${artifactId}`,
      contentType,
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      createdAt: new Date().toISOString(),
      ...(producer ? { producer } : {}),
      storagePath: storedPath
    };
    await writeFile(storedPath, bytes);
    await writeFile(join(this.rootDir, `${artifactId}.metadata.json`), JSON.stringify(metadata), "utf8");
    this.metadata.set(artifactId, metadata);
    const artifact = this.publicMetadata(metadata);
    for (const listener of this.listeners) {
      try {
        listener(artifact);
      } catch {
        // Observers must not change successful artifact registration semantics.
      }
    }
    return artifact;
  }

  public async get(artifactId: string): Promise<ArtifactMetadata | undefined> {
    const item = this.metadata.get(artifactId);
    return item ? this.publicMetadata(item) : undefined;
  }

  public async read(artifactId: string): Promise<Uint8Array | undefined> {
    const item = this.metadata.get(artifactId);
    if (!item) return undefined;
    return readFile(item.storagePath);
  }

  public async listByRun(runId: string): Promise<ArtifactMetadata[]> {
    return [...this.metadata.values()]
      .filter(item => item.runId === runId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(item => this.publicMetadata(item));
  }

  public onChanged(listener: (artifact: ArtifactMetadata) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private publicMetadata(item: StoredMetadata): ArtifactMetadata {
    const {
      storagePath: _storagePath,
      producer: storedProducer,
      ...publicItem
    } = item;
    const producer = normalizeProducer(storedProducer);
    return {
      ...publicItem,
      kind: publicItem.kind.trim(),
      ...(producer ? { producer } : {})
    };
  }
}
