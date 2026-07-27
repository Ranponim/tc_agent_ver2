import { MinimaxProvider } from "./minimax.js";
import { MockProvider } from "./mock.js";
import { type LLMProvider, chatError } from "./types.js";

export { MockProvider } from "./mock.js";
export { OpenAICompatibleProvider, type OpenAICompatibleProviderOptions } from "./openai-compatible.js";
export { MinimaxProvider, buildMinimaxProviderFromEnv, DEFAULT_MINIMAX_BASE_URL, DEFAULT_MINIMAX_MODEL } from "./minimax.js";
export * from "./types.js";

export type LLMProviderId = "mock" | "minimax" | "openai-compatible";

export interface ProviderRegistryEntry {
  id: LLMProviderId;
  displayName: string;
  factory(): LLMProvider;
}

export function buildDefaultRegistry(env: NodeJS.ProcessEnv = process.env): ProviderRegistryEntry[] {
  return [
    {
      id: "mock",
      displayName: "Mock (offline)",
      factory: () => new MockProvider()
    },
    {
      id: "minimax",
      displayName: "MiniMax M3",
      factory: () => new MinimaxProvider({
        apiKey: env.MINIMAX_API_KEY ?? env.MINIMAX_API_KEY,
        model: env.MINIMAX_MODEL ?? "MiniMax-M3",
        baseUrl: env.MINIMAX_BASE_URL ?? "https://api.MiniMax.chat/v1"
      })
    }
  ];
}

export function buildProviderFromEnv(env: NodeJS.ProcessEnv = process.env): LLMProvider {
  const id = (env.LLM_PROVIDER ?? "").toLowerCase();
  if (id === "" || id === "mock") return new MockProvider();
  if (id === "minimax") {
    if (!env.MINIMAX_API_KEY && !env.MINIMAX_API_KEY) return new MockProvider({ model: "mock-oracle-minimax-fallback" });
    return new MinimaxProvider({
      apiKey: env.MINIMAX_API_KEY ?? env.MINIMAX_API_KEY,
      model: env.MINIMAX_MODEL ?? "MiniMax-M3",
      baseUrl: env.MINIMAX_BASE_URL ?? "https://api.MiniMax.chat/v1"
    });
  }
  throw chatError(id, `Unknown LLM_PROVIDER '${id}'. Supported: mock, minimax.`);
}
