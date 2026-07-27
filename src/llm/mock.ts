import { type ChatRequest, type ChatResponse, type ChatUsage, type LLMProvider } from "./types.js";

export interface MockProviderOptions {
  model?: string;
  /** Optional static reply (last user message echoed). */
  echo?: boolean;
}

export class MockProvider implements LLMProvider {
  public readonly id = "mock";
  public readonly displayName = "Mock (offline)";
  public readonly model: string;

  public constructor(options: MockProviderOptions = {}) {
    this.model = options.model ?? "mock-oracle";
  }

  public async chat(request: ChatRequest): Promise<ChatResponse> {
    const lastUser = [...request.messages].reverse().find(message => message.role === "user");
    const text = this.composeText(lastUser?.content ?? "");
    return {
      text,
      model: this.model,
      usage: this.estimateUsage(request.messages, text)
    };
  }

  private estimateUsage(messages: ChatRequest["messages"], output: string): ChatUsage {
    const input = messages.reduce((total, message) => total + estimateTokens(message.content), 0);
    return {
      inputTokens: input,
      outputTokens: estimateTokens(output),
      totalTokens: input + estimateTokens(output)
    };
  }

  private composeText(userPrompt: string): string {
    const lower = userPrompt.toLowerCase();
    if (lower.includes("approval")) {
      return "RECOMMENDATION: review\nRATIONALE: Mock provider — escalate to a human reviewer before committing.\nCONFIDENCE: 0.42\nEVIDENCE: mock://no-evidence";
    }
    if (lower.includes("reject")) {
      return "RECOMMENDATION: reject\nRATIONALE: Mock provider — caution; insufficient evidence to override the operator signal.\nCONFIDENCE: 0.55\nEVIDENCE: mock://no-evidence";
    }
    if (lower.includes("approve")) {
      return "RECOMMENDATION: approve\nRATIONALE: Mock provider — default green path for an empty run.\nCONFIDENCE: 0.60\nEVIDENCE: mock://no-evidence";
    }
    return "RECOMMENDATION: review\nRATIONALE: Mock provider — needs human judgement.\nCONFIDENCE: 0.40\nEVIDENCE: mock://no-evidence";
  }
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.round(text.length / 4));
}
