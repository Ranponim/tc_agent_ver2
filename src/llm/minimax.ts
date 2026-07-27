import { OpenAICompatibleProvider, type OpenAICompatibleProviderOptions } from "./openai-compatible.js";

export interface MinimaxProviderOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export const DEFAULT_MINIMAX_BASE_URL = "https://api.MiniMax.chat/v1";
export const DEFAULT_MINIMAX_MODEL = "MiniMax-M3";

export class MinimaxProvider extends OpenAICompatibleProvider {
  public constructor(options: MinimaxProviderOptions = {}) {
    const params: OpenAICompatibleProviderOptions = {
      id: "minimax",
      displayName: "MiniMax (M3)",
      model: options.model ?? DEFAULT_MINIMAX_MODEL,
      baseUrl: options.baseUrl ?? DEFAULT_MINIMAX_BASE_URL,
      apiKey: options.apiKey ?? "",
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
    };
    super(params);
    if (!params.apiKey) {
      // Provider remains constructable so test runs work; chat() will throw a
      // descriptive error when invoked without credentials.
    }
  }
}

export function buildMinimaxProviderFromEnv(env: NodeJS.ProcessEnv): MinimaxProvider {
  const apiKey = env.MINIMAX_API_KEY ?? env.MINIMAX_API_KEY;
  const model = env.MINIMAX_MODEL ?? DEFAULT_MINIMAX_MODEL;
  const baseUrl = env.MINIMAX_BASE_URL ?? DEFAULT_MINIMAX_BASE_URL;
  return new MinimaxProvider({ apiKey, model, baseUrl });
}
