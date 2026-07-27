export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  name?: string;
}

export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd?: number;
}

export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  /** Free-form passthrough; specific providers may interpret known keys. */
  extra?: Record<string, unknown>;
}

export interface ChatResponse {
  text: string;
  model: string;
  usage: ChatUsage;
  raw?: unknown;
}

export interface ChatError extends Error {
  providerId: string;
  status?: number;
}

export function chatError(providerId: string, message: string, status?: number): ChatError {
  const error = new Error(message) as ChatError;
  error.providerId = providerId;
  if (status !== undefined) error.status = status;
  error.name = "ChatError";
  return error;
}

export interface LLMProvider {
  readonly id: string;
  readonly displayName: string;
  readonly model: string;
  chat(request: ChatRequest): Promise<ChatResponse>;
}
