import { type ChatMessage, type ChatRequest, type ChatResponse, type ChatUsage, type LLMProvider, chatError } from "./types.js";

export interface OpenAICompatibleProviderOptions {
  id: string;
  displayName: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  /** Optional fetch override (tests can inject a stub). */
  fetchImpl?: typeof fetch;
  /** Optional default request body extras (e.g., extra headers). */
  defaultHeaders?: Record<string, string>;
}

interface OpenAIChatResponse {
  id?: string;
  model?: string;
  choices?: Array<{ message?: { role?: string; content?: string }; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; total_cost?: number };
}

export class OpenAICompatibleProvider implements LLMProvider {
  public readonly id: string;
  public readonly displayName: string;
  public readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultHeaders: Record<string, string>;

  public constructor(options: OpenAICompatibleProviderOptions) {
    this.id = options.id;
    this.displayName = options.displayName;
    this.model = options.model;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.defaultHeaders = options.defaultHeaders ?? {};
  }

  public async chat(request: ChatRequest): Promise<ChatResponse> {
    const model = request.model ?? this.model;
    const body = {
      model,
      messages: request.messages.map(toOpenAIMessage),
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      stream: false,
      ...(request.extra ?? {})
    };
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${this.apiKey}`,
      ...this.defaultHeaders
    };
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      });
    } catch (error) {
      throw chatError(this.id, `Network error contacting ${this.displayName}: ${describeError(error)}`);
    }
    if (!response.ok) {
      const text = await response.text();
      throw chatError(this.id, `${this.displayName} HTTP ${response.status}: ${text.slice(0, 500)}`, response.status);
    }
    const parsed = (await response.json()) as OpenAIChatResponse;
    const text = parsed.choices?.[0]?.message?.content?.trim() ?? "";
    if (!text) throw chatError(this.id, `${this.displayName} returned an empty response`);
    const usage: ChatUsage = {
      inputTokens: parsed.usage?.prompt_tokens ?? 0,
      outputTokens: parsed.usage?.completion_tokens ?? 0,
      totalTokens: parsed.usage?.total_tokens ?? 0,
      costUsd: parsed.usage?.total_cost
    };
    return { text, model: parsed.model ?? model, usage, raw: parsed };
  }
}

function toOpenAIMessage(message: ChatMessage): { role: ChatMessage["role"]; content: string; name?: string } {
  return { role: message.role, content: message.content, ...(message.name ? { name: message.name } : {}) };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
