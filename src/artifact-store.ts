import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactMetadata, ArtifactStore } from "./contracts.js";

type StoredMetadata = ArtifactMetadata & { storagePath: string };

function safeName(name: string): string {
  const normalized = name.replace(/[^a-zA-Z0-9._-]/g, "_");
  return normalized || "artifact.bin";
}

export class LocalArtifactStore implements ArtifactStore {
  private readonly metadata = new Map<string, StoredMetadata>();

  public constructor(private readonly rootDir: string) {}

  public async initialize(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    const files = await readdir(this.rootDir);
    for (const file of files.filter(name => name.endsWith(".metadata.json"))) {
      const stored = JSON.parse(await readFile(join(this.rootDir, file), "utf8")) as StoredMetadata;
      this.metadata.set(stored.artifactId, stored);
    }
  }

  public async put(runId: string, name: string, content: string | Uint8Array, contentType: string, kind: string): Promise<ArtifactMetadata> {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const artifactId = `artifact_${randomUUID()}`;
    const storedPath = join(this.rootDir, `${artifactId}-${safeName(name)}`);
    const metadata: StoredMetadata = {
      artifactId,
      runId,
      name: safeName(name),
      kind,
      uri: `artifact://${runId}/${artifactId}`,
      contentType,
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      createdAt: new Date().toISOString(),
      storagePath: storedPath
    };
    await writeFile(storedPath, bytes);
    await writeFile(join(this.rootDir, `${artifactId}.metadata.json`), JSON.stringify(metadata), "utf8");
    this.metadata.set(artifactId, metadata);
    return this.publicMetadata(metadata);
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

  private publicMetadata(item: StoredMetadata): ArtifactMetadata {
    const { storagePath: _storagePath, ...publicItem } = item;
    return publicItem;
  }
}
