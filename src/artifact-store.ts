import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactMetadata, ArtifactStore } from "./contracts.js";

type StoredMetadata = ArtifactMetadata & { storagePath: string };

function safeName(name: string): string {
  const normalized = name.replace(/[^a-zA-Z0-9._-]/g, "_");
  return normalized || "artifact.bin";
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

export class ArtifactIdentityConflictError extends Error {
  public constructor() {
    super("Artifact identity conflict: the same run and key already contain different content.");
    this.name = "ArtifactIdentityConflictError";
  }
}

export class LocalArtifactStore implements ArtifactStore {
  private readonly metadata = new Map<string, StoredMetadata>();

  public constructor(private readonly rootDir: string) {}

  public async initialize(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    const files = await readdir(this.rootDir);
    const metadataFiles = files.filter(name =>
      name.endsWith(".metadata.json") || /^\.identity-[a-f0-9]{64}\.json$/.test(name)
    );
    for (const file of metadataFiles) {
      const stored = JSON.parse(await readFile(join(this.rootDir, file), "utf8")) as StoredMetadata;
      this.metadata.set(stored.artifactId, stored);
    }
  }

  public async put(runId: string, name: string, content: string | Uint8Array, contentType: string, kind: string): Promise<ArtifactMetadata> {
    const stored = await this.writeNewArtifact(runId, name, content, contentType, kind);
    return this.publicMetadata(stored);
  }

  public async putIfAbsent(
    runId: string,
    key: string,
    name: string,
    content: string | Uint8Array,
    contentType: string,
    kind: string
  ): Promise<ArtifactMetadata> {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const identity = createHash("sha256")
      .update(JSON.stringify([runId, key]))
      .digest("hex");
    const identityPath = join(this.rootDir, `.identity-${identity}.json`);
    const existing = await this.readIdentity(identityPath);
    if (existing) {
      return this.reuseIdentity(existing, runId, sha256);
    }

    const stored = this.createStoredMetadata(runId, name, bytes, contentType, kind);
    const temporaryIdentityPath = `${identityPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(stored.storagePath, bytes, { flag: "wx" });
      await writeFile(temporaryIdentityPath, JSON.stringify(stored), { encoding: "utf8", flag: "wx" });
      await link(temporaryIdentityPath, identityPath);
    } catch (error) {
      await this.removeIdentityCandidate(stored, temporaryIdentityPath);
      if (isNodeError(error, "EEXIST")) {
        const winner = await this.readIdentity(identityPath);
        if (!winner) throw new Error("Artifact identity publication raced without a persisted winner.");
        return this.reuseIdentity(winner, runId, sha256);
      }
      throw error;
    }

    this.metadata.set(stored.artifactId, stored);
    await unlink(temporaryIdentityPath).catch(() => {
      // The published hard link is authoritative; a leftover temp link is
      // ignored by initialize() and must not turn a committed put into a failure.
    });
    return this.publicMetadata(stored);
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

  private async writeNewArtifact(
    runId: string,
    name: string,
    content: string | Uint8Array,
    contentType: string,
    kind: string
  ): Promise<StoredMetadata> {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const stored = this.createStoredMetadata(runId, name, bytes, contentType, kind);
    const metadataPath = join(this.rootDir, `${stored.artifactId}.metadata.json`);
    const temporaryMetadataPath = `${metadataPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(stored.storagePath, bytes);
      await writeFile(temporaryMetadataPath, JSON.stringify(stored), "utf8");
      await rename(temporaryMetadataPath, metadataPath);
    } catch (error) {
      await Promise.all([
        unlink(stored.storagePath).catch(cleanupError => {
          if (!isNodeError(cleanupError, "ENOENT")) throw cleanupError;
        }),
        unlink(temporaryMetadataPath).catch(cleanupError => {
          if (!isNodeError(cleanupError, "ENOENT")) throw cleanupError;
        })
      ]);
      throw error;
    }
    this.metadata.set(stored.artifactId, stored);
    return stored;
  }

  private createStoredMetadata(
    runId: string,
    name: string,
    bytes: Uint8Array,
    contentType: string,
    kind: string
  ): StoredMetadata {
    const artifactId = `artifact_${randomUUID()}`;
    return {
      artifactId,
      runId,
      name: safeName(name),
      kind,
      uri: `artifact://${runId}/${artifactId}`,
      contentType,
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      createdAt: new Date().toISOString(),
      storagePath: join(this.rootDir, `${artifactId}-${safeName(name)}`)
    };
  }

  private async readIdentity(identityPath: string): Promise<StoredMetadata | undefined> {
    try {
      return JSON.parse(await readFile(identityPath, "utf8")) as StoredMetadata;
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  private reuseIdentity(existing: StoredMetadata, runId: string, sha256: string): ArtifactMetadata {
    if (existing.runId !== runId || existing.sha256 !== sha256) {
      throw new ArtifactIdentityConflictError();
    }
    this.metadata.set(existing.artifactId, existing);
    return this.publicMetadata(existing);
  }

  private async removeIdentityCandidate(
    stored: StoredMetadata,
    temporaryIdentityPath: string
  ): Promise<void> {
    await Promise.all([
      unlink(stored.storagePath).catch(error => {
        if (!isNodeError(error, "ENOENT")) throw error;
      }),
      unlink(temporaryIdentityPath).catch(error => {
        if (!isNodeError(error, "ENOENT")) throw error;
      })
    ]);
  }

  private publicMetadata(item: StoredMetadata): ArtifactMetadata {
    const { storagePath: _storagePath, ...publicItem } = item;
    return publicItem;
  }
}
