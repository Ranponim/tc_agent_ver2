import { MockProvider } from "./mock.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import { type LLMProvider, chatError } from "./types.js";

export { MockProvider } from "./mock.js";
export { OpenAICompatibleProvider, type OpenAICompatibleProviderOptions } from "./openai-compatible.js";
export * from "./types.js";

export type LLMProviderId = "mock" | "openai-compatible";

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
      id: "openai-compatible",
      displayName: "OpenAI-compatible",
      factory: () => new OpenAICompatibleProvider({
        id: "openai-compatible",
        displayName: "OpenAI-compatible",
        apiKey: env.OPENAI_API_KEY ?? "",
        model: env.OPENAI_MODEL ?? "gpt-4o-mini",
        baseUrl: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"
      })
    }
  ];
}

export function buildProviderFromEnv(env: NodeJS.ProcessEnv = process.env): LLMProvider {
  const id = (env.LLM_PROVIDER ?? "").toLowerCase();
  if (id === "" || id === "mock") return new MockProvider();
  if (id === "openai-compatible") {
    if (!env.OPENAI_API_KEY) return new MockProvider({ model: "mock-oracle-openai-compatible-fallback" });
    return new OpenAICompatibleProvider({
      id: "openai-compatible",
      displayName: "OpenAI-compatible",
      apiKey: env.OPENAI_API_KEY,
      model: env.OPENAI_MODEL ?? "gpt-4o-mini",
      baseUrl: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"
    });
  }
  throw chatError(id, `Unknown LLM_PROVIDER '${id}'. Supported: mock, openai-compatible.`);
}
