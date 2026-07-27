import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../src/artifact-store.js";

async function withArtifactRoot(test: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "artifact-store-"));
  try {
    await test(join(root, "artifacts"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("LocalArtifactStore.putIfAbsent", () => {
  it("returns one artifact for concurrent calls with the same run, key, and bytes", async () => {
    await withArtifactRoot(async root => {
      const store = new LocalArtifactStore(root);
      await store.initialize();

      const artifacts = await Promise.all(
        Array.from({ length: 12 }, () => store.putIfAbsent(
          "run_concurrent",
          "tool-call-1:matrix",
          "pairwise-matrix.md",
          "# Matrix\n\n| A | B |\n| --- | --- |\n| a1 | b1 |",
          "text/markdown;charset=utf-8",
          "skill-output"
        ))
      );

      expect(new Set(artifacts.map(artifact => artifact.artifactId))).toHaveLength(1);
      expect(artifacts.every(artifact => artifact.sha256 === artifacts[0].sha256)).toBe(true);
      expect(await store.listByRun("run_concurrent")).toEqual([artifacts[0]]);
    });
  });

  it("is atomic across separate store instances sharing one root", async () => {
    await withArtifactRoot(async root => {
      const stores = Array.from({ length: 6 }, () => new LocalArtifactStore(root));
      await Promise.all(stores.map(store => store.initialize()));
      const content = "# Report\n\n- first result\n- second result\n";

      const artifacts = await Promise.all(stores.map(store => store.putIfAbsent(
        "run_cross_instance",
        "tool-call-2:report",
        "report.md",
        content,
        "text/markdown;charset=utf-8",
        "skill-output"
      )));

      expect(artifacts.every(artifact => artifact.artifactId === artifacts[0].artifactId)).toBe(true);
      expect(artifacts.every(artifact => artifact.createdAt === artifacts[0].createdAt)).toBe(true);

      const reconstructed = new LocalArtifactStore(root);
      await reconstructed.initialize();
      const persisted = await reconstructed.listByRun("run_cross_instance");
      expect(persisted).toEqual([artifacts[0]]);
      expect(Buffer.from((await reconstructed.read(persisted[0].artifactId))!).toString("utf8")).toBe(content);
    });
  });

  it("throws a clear conflict when a run and key are reused with different bytes", async () => {
    await withArtifactRoot(async root => {
      const first = new LocalArtifactStore(root);
      const second = new LocalArtifactStore(root);
      await Promise.all([first.initialize(), second.initialize()]);

      const persisted = await first.putIfAbsent(
        "run_conflict",
        "tool-call-3:document",
        "document.md",
        "# Original\n\n- one\n- two",
        "text/markdown;charset=utf-8",
        "skill-output"
      );

      await expect(second.putIfAbsent(
        "run_conflict",
        "tool-call-3:document",
        "document.md",
        "# Changed\n\n- three\n- four",
        "text/markdown;charset=utf-8",
        "skill-output"
      )).rejects.toThrow(/artifact identity conflict.*different content/i);

      const reconstructed = new LocalArtifactStore(root);
      await reconstructed.initialize();
      expect(await reconstructed.listByRun("run_conflict")).toEqual([persisted]);
    });
  });

  it("isolates the same deterministic key across runs", async () => {
    await withArtifactRoot(async root => {
      const first = new LocalArtifactStore(root);
      const second = new LocalArtifactStore(root);
      await Promise.all([first.initialize(), second.initialize()]);

      const [runA, runB] = await Promise.all([
        first.putIfAbsent(
          "run_a",
          "shared-tool-call:matrix",
          "matrix.md",
          "# Matrix A\n\n- a1\n- a2",
          "text/markdown;charset=utf-8",
          "skill-output"
        ),
        second.putIfAbsent(
          "run_b",
          "shared-tool-call:matrix",
          "matrix.md",
          "# Matrix B\n\n- b1\n- b2",
          "text/markdown;charset=utf-8",
          "skill-output"
        )
      ]);

      expect(runA.artifactId).not.toBe(runB.artifactId);
      const reconstructed = new LocalArtifactStore(root);
      await reconstructed.initialize();
      expect(await reconstructed.listByRun("run_a")).toEqual([runA]);
      expect(await reconstructed.listByRun("run_b")).toEqual([runB]);
    });
  });

  it("recovers when an abandoned identity lock directory exists", async () => {
    await withArtifactRoot(async root => {
      const store = new LocalArtifactStore(root);
      await store.initialize();
      const runId = "run_abandoned_lock";
      const key = "tool-call-abandoned:report";
      const identity = createHash("sha256")
        .update(JSON.stringify([runId, key]))
        .digest("hex");
      await mkdir(join(root, `.identity-${identity}.lock`));

      const artifact = await store.putIfAbsent(
        runId,
        key,
        "report.md",
        "# Recovered\n\n- first result\n- second result",
        "text/markdown;charset=utf-8",
        "skill-output"
      );

      expect((await store.listByRun(runId))[0]).toEqual(artifact);
    });
  }, 7_000);

  it("persists one winner when concurrent callers reuse a key with different bytes", async () => {
    await withArtifactRoot(async root => {
      const first = new LocalArtifactStore(root);
      const second = new LocalArtifactStore(root);
      await Promise.all([first.initialize(), second.initialize()]);
      const contents = [
        "# First\n\n- first result\n- shared key",
        "# Second\n\n- second result\n- shared key"
      ];

      const results = await Promise.allSettled([
        first.putIfAbsent(
          "run_conflicting_writers",
          "tool-call-conflict:report",
          "report.md",
          contents[0],
          "text/markdown;charset=utf-8",
          "skill-output"
        ),
        second.putIfAbsent(
          "run_conflicting_writers",
          "tool-call-conflict:report",
          "report.md",
          contents[1],
          "text/markdown;charset=utf-8",
          "skill-output"
        )
      ]);

      const fulfilled = results.filter(result => result.status === "fulfilled");
      const rejected = results.filter(result => result.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(
        /artifact identity conflict.*different content/i
      );

      const reconstructed = new LocalArtifactStore(root);
      await reconstructed.initialize();
      const persisted = await reconstructed.listByRun("run_conflicting_writers");
      expect(persisted).toHaveLength(1);
      const persistedContent = Buffer.from((await reconstructed.read(persisted[0].artifactId))!)
        .toString("utf8");
      expect(contents).toContain(persistedContent);
    });
  });

  it("keeps ordinary put non-idempotent", async () => {
    await withArtifactRoot(async root => {
      const store = new LocalArtifactStore(root);
      await store.initialize();

      const [first, second] = await Promise.all([
        store.put("run_put", "report.md", "same bytes", "text/markdown", "report"),
        store.put("run_put", "report.md", "same bytes", "text/markdown", "report")
      ]);

      expect(first.artifactId).not.toBe(second.artifactId);
      expect(await store.listByRun("run_put")).toHaveLength(2);
    });
  });
});
