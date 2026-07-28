import { join, resolve } from "node:path";
import { AnalyticsService } from "./analytics/index.js";
import { LocalArtifactStore } from "./artifact-store.js";
import { JsonlEventStore } from "./event-store.js";
import { buildApp } from "./api.js";
import { RuntimeManager } from "./runtime.js";
import { OmpRpcAdapter, PiRpcAdapter, type UpstreamAdapterId } from "./upstream/index.js";
import { buildProviderFromEnv } from "./llm/index.js";
import { OracleAdvisor } from "./oracle/index.js";
import type { PipelineRuntime, RunMode } from "./contracts.js";

const dataRoot = resolve(process.env.TC_DATA_DIR ?? join(process.cwd(), "data"));
const inputRoot = resolve(process.env.TC_INPUT_ROOT ?? join(process.cwd(), "fixtures"));
const eventStore = new JsonlEventStore(join(dataRoot, "events"));
const artifactStore = new LocalArtifactStore(join(dataRoot, "artifacts"));

const executors: Partial<Record<RunMode, PipelineRuntime>> = {};
const availableModes: Array<{ mode: RunMode; source: string; enabled: boolean }> = [];

if (shouldEnable("omp-rpc")) {
  executors["omp-rpc"] = new OmpRpcAdapter({
    command: process.env.OMP_RPC_COMMAND ?? "omp",
    args: process.env.OMP_RPC_ARGS?.split(" ").filter(Boolean) ?? ["--mode", "rpc", "--no-session"]
  });
}
if (shouldEnable("pi-rpc")) {
  executors["pi-rpc"] = new PiRpcAdapter({
    command: process.env.PI_RPC_COMMAND ?? "pi",
    args: process.env.PI_RPC_ARGS?.split(" ").filter(Boolean) ?? ["--mode", "rpc", "--no-session"],
    ...(process.env.PI_RPC_PROVIDER ? { provider: process.env.PI_RPC_PROVIDER } : {}),
    ...(process.env.PI_RPC_MODEL ? { model: process.env.PI_RPC_MODEL } : {})
  });
}

for (const mode of Object.keys(executors) as RunMode[]) {
  availableModes.push({ mode, source: "configured", enabled: true });
}

const manager = new RuntimeManager({ eventStore, artifactStore, inputRoot, executors });
await manager.initialize();
const analytics = new AnalyticsService({
  load: () => manager.analyticsSnapshot()
});
const unsubscribeAnalytics = manager.onAnalyticsChanged(() => analytics.invalidate());

const provider = buildProviderFromEnv();
const oracle = new OracleAdvisor({
  provider,
  fetchRun: async runId => manager.getRun(runId),
  fetchEvents: async (runId, limit) => {
    const events = await manager.listEvents(runId, 0);
    if (typeof limit === "number" && limit > 0) return events.slice(-limit);
    return events;
  }
});

const app = await buildApp(manager, {
  availableModes,
  oracle,
  llmProvider: { id: provider.id, displayName: provider.displayName, model: provider.model },
  analytics
});
app.addHook("onClose", async () => {
  unsubscribeAnalytics();
});
const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? "127.0.0.1";
await app.listen({ port, host });
console.log(`Agent + Skill Console API listening at http://${host}:${port}`);
console.log(`Available runtime modes: ${availableModes.map(item => item.mode).join(", ") || "(test only)"}`);
console.log(`Oracle provider: ${provider.id} (${provider.displayName}, model=${provider.model})`);

function shouldEnable(id: UpstreamAdapterId): boolean {
  const flag = (process.env[`${id.toUpperCase().replace("-", "_")}_ENABLED`] ?? "").toLowerCase();
  if (flag === "1" || flag === "true" || flag === "yes") return true;
  if (flag === "0" || flag === "false" || flag === "no") return false;
  // Auto-enable when a custom command is provided.
  if (id === "omp-rpc") return Boolean(process.env.OMP_RPC_COMMAND);
  if (id === "pi-rpc") return Boolean(process.env.PI_RPC_COMMAND);
  return false;
}
