import { join, resolve } from "node:path";
import { LocalArtifactStore } from "./artifact-store.js";
import { JsonlEventStore } from "./event-store.js";
import { buildApp } from "./api.js";
import { RuntimeManager } from "./runtime.js";
import { ClineCliAdapter, OmpRpcAdapter, PiRpcAdapter, type UpstreamAdapterId } from "./upstream/index.js";
import { buildProviderFromEnv } from "./llm/index.js";
import { OracleAdvisor } from "./oracle/index.js";
import type { PipelineRuntime, RunMode } from "./contracts.js";

const dataRoot = resolve(process.env.TC_DATA_DIR ?? join(process.cwd(), "data"));
const inputRoot = resolve(process.env.TC_INPUT_ROOT ?? join(process.cwd(), "fixtures"));
const agentCwd = process.env.AGENT_CWD;
const eventStore = new JsonlEventStore(join(dataRoot, "events"));
const artifactStore = new LocalArtifactStore(join(dataRoot, "artifacts"));

const executors: Partial<Record<RunMode, PipelineRuntime>> = {};
const availableModes: Array<{ mode: RunMode; source: string; enabled: boolean }> = [];

if (shouldEnable("omp-rpc")) {
  executors["omp-rpc"] = new OmpRpcAdapter({
    command: process.env.OMP_RPC_COMMAND ?? "omp",
    args: process.env.OMP_RPC_ARGS?.split(" ").filter(Boolean) ?? ["--mode", "rpc", "--no-session"],
    cwd: agentCwd
  });
}
if (shouldEnable("pi-rpc")) {
  executors["pi-rpc"] = new PiRpcAdapter({
    command: process.env.PI_RPC_COMMAND ?? "pi",
    args: process.env.PI_RPC_ARGS?.split(" ").filter(Boolean) ?? ["--mode", "rpc", "--no-session"],
    cwd: agentCwd,
    ...(process.env.PI_RPC_PROVIDER ? { provider: process.env.PI_RPC_PROVIDER } : {}),
    ...(process.env.PI_RPC_MODEL ? { model: process.env.PI_RPC_MODEL } : {})
  });
}
if (shouldEnable("cline-cli")) {
  executors["cline-cli"] = new ClineCliAdapter({
    command: process.env.CLINE_CLI_COMMAND ?? "cline",
    args: process.env.CLINE_CLI_ARGS?.split(" ").filter(Boolean),
    cwd: agentCwd
  });
}

for (const mode of Object.keys(executors) as RunMode[]) {
  availableModes.push({ mode, source: "configured", enabled: true });
}

const manager = new RuntimeManager({ eventStore, artifactStore, inputRoot, executors });
await manager.initialize();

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
  llmProvider: { id: provider.id, displayName: provider.displayName, model: provider.model }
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
  if (id === "cline-cli") return Boolean(process.env.CLINE_CLI_COMMAND);
  return false;
}
