import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlEventStore } from "../src/event-store.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { RuntimeManager, BadRequestError } from "../src/runtime.js";
import { createUpstreamAdapter, listUpstreamAdapters } from "../src/upstream/index.js";

describe("upstream factory + RuntimeManager mode dispatch", () => {
  it("lists omp, pi, and cline adapter info", () => {
    const infos = listUpstreamAdapters();
    expect(infos.map(info => info.id)).toEqual(["omp-rpc", "pi-rpc", "cline-cli"]);
  });

  it("creates the right adapter per mode id", () => {
    expect(createUpstreamAdapter("omp-rpc").constructor.name).toBe("OmpRpcAdapter");
    expect(createUpstreamAdapter("pi-rpc").constructor.name).toBe("PiRpcAdapter");
    expect(createUpstreamAdapter("cline-cli").constructor.name).toBe("ClineCliAdapter");
  });

  it("rejects unknown mode ids at createRun time with a useful message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-factory-"));
    try {
      const eventStore = new JsonlEventStore(join(dir, "events"));
      const artifactStore = new LocalArtifactStore(join(dir, "artifacts"));
      await writeFile(join(dir, "input.md"), "# sample\n");
      const fakeExecutor = {
        async execute() {
          /* noop */
        }
      };
      const manager = new RuntimeManager({
        eventStore,
        artifactStore,
        inputRoot: dir,
        executors: { test: fakeExecutor }
      });
      await manager.initialize();
      await expect(manager.createRun({ mode: "pi-rpc", inputPath: "input.md" })).rejects.toBeInstanceOf(BadRequestError);
      await manager.createRun({ mode: "test", inputPath: "input.md" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
