import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/api.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { JsonlEventStore } from "../src/event-store.js";
import { RuntimeManager } from "../src/runtime.js";

describe("dashboard API", () => {
  it("creates a test run and exposes its event log", async () => {
    const root = await mkdtemp(join(tmpdir(), "tc-api-"));
    const events = new JsonlEventStore(join(root, "events"));
    const artifacts = new LocalArtifactStore(join(root, "artifacts"));
    await events.initialize();
    await artifacts.initialize();
    const app = await buildApp(new RuntimeManager({ eventStore: events, artifactStore: artifacts, inputRoot: join(process.cwd(), "fixtures") }));

    const created = await app.inject({ method: "POST", url: "/runs", payload: { mode: "test" } });
    expect(created.statusCode).toBe(201);
    const body = created.json<{ runId: string }>();
    expect(body.runId).toMatch(/^run_/);

    const list = await app.inject({ method: "GET", url: "/runs" });
    expect(list.statusCode).toBe(200);
    expect(list.json<Array<{ runId: string }>>().some(run => run.runId === body.runId)).toBe(true);
  });

  it("downloads artifact bytes without UTF-8 conversion", async () => {
    const root = await mkdtemp(join(tmpdir(), "tc-api-binary-"));
    const events = new JsonlEventStore(join(root, "events"));
    const artifacts = new LocalArtifactStore(join(root, "artifacts"));
    const manager = new RuntimeManager({ eventStore: events, artifactStore: artifacts, inputRoot: join(process.cwd(), "fixtures") });
    await manager.initialize();
    const artifact = await artifacts.put(
      "run_binary",
      "result.bin",
      Uint8Array.from([0, 255, 1, 254]),
      "application/octet-stream",
      "binary-result"
    );
    const app = await buildApp(manager);

    const response = await app.inject({ method: "GET", url: `/artifacts/${artifact.artifactId}` });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/octet-stream");
    expect(response.rawPayload).toEqual(Buffer.from([0, 255, 1, 254]));
    expect(response.headers["content-disposition"]).toContain("result.bin");
  });
});
