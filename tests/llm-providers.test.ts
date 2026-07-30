import { describe, expect, it } from "vitest";
import { MockProvider } from "../src/llm/mock.js";
import { OpenAICompatibleProvider } from "../src/llm/openai-compatible.js";
import { buildProviderFromEnv } from "../src/llm/index.js";
import { chatError, type ChatResponse } from "../src/llm/types.js";

interface FetchStubCall {
  url: string;
  body: unknown;
}

function makeFetchStub(response: () => Response): { fetch: typeof fetch; calls: FetchStubCall[] } {
  const calls: FetchStubCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    return response();
  };
  return { fetch: fetchImpl, calls };
}

describe("MockProvider", () => {
  it("returns a structured recommendation for 'approve'", async () => {
    const provider = new MockProvider();
    const result = await provider.chat({
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "Should I approve this run?" }
      ]
    });
    expect(result.model).toBe("mock-oracle");
    expect(result.text.toLowerCase()).toContain("recommendation: approve");
    expect(result.usage.totalTokens).toBeGreaterThan(0);
  });
});

describe("OpenAICompatibleProvider", () => {
  it("uses the supplied OpenAI-compatible identity and model", () => {
    const provider = new OpenAICompatibleProvider({
      id: "openai-compatible",
      displayName: "OpenAI-compatible",
      apiKey: "k",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini"
    });
    expect(provider).toMatchObject({
      id: "openai-compatible",
      displayName: "OpenAI-compatible",
      model: "gpt-4o-mini"
    });
  });

  it("POSTs to <base>/chat/completions and parses a normal response", async () => {
    const response: ChatResponse = {
      text: "RECOMMENDATION: review\nRATIONALE: thinking...\nCONFIDENCE: 0.7\nEVIDENCE: #1",
      model: "company-model",
      usage: { inputTokens: 12, outputTokens: 24, totalTokens: 36, costUsd: 0.0001 },
      raw: {}
    };
    const { fetch, calls } = makeFetchStub(() => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: response.text } }],
      usage: { prompt_tokens: 12, completion_tokens: 24, total_tokens: 36, total_cost: 0.0001 },
      model: response.model
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const provider = new OpenAICompatibleProvider({
      id: "openai-compatible",
      displayName: "OpenAI-compatible",
      apiKey: "abc",
      baseUrl: "http://localhost:4000/v1",
      model: "company-model",
      fetchImpl: fetch
    });
    const result = await provider.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(result.text).toContain("RECOMMENDATION: review");
    expect(result.usage.totalTokens).toBe(36);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://localhost:4000/v1/chat/completions");
  });

  it("surfaces empty-response and HTTP error paths as ChatError", async () => {
    const error = chatError("openai-compatible", "boom", 502);
    expect(error.name).toBe("ChatError");

    const { fetch: emptyFetch } = makeFetchStub(() => new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    const provider = new OpenAICompatibleProvider({
      id: "openai-compatible",
      displayName: "OpenAI-compatible",
      apiKey: "abc",
      baseUrl: "http://localhost:4000/v1",
      model: "company-model",
      fetchImpl: emptyFetch
    });
    await expect(provider.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(/empty response/i);

    const { fetch: badFetch } = makeFetchStub(() => new Response("server error", { status: 502 }));
    const provider2 = new OpenAICompatibleProvider({
      id: "openai-compatible",
      displayName: "OpenAI-compatible",
      apiKey: "abc",
      baseUrl: "http://localhost:4000/v1",
      model: "company-model",
      fetchImpl: badFetch
    });
    await expect(provider2.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(/HTTP 502/);
  });

  it("buildProviderFromEnv constructs an OpenAI-compatible provider from environment", () => {
    const provider = buildProviderFromEnv({
      LLM_PROVIDER: "openai-compatible",
      OPENAI_API_KEY: "test-key",
      OPENAI_BASE_URL: "http://localhost:4000/v1",
      OPENAI_MODEL: "company-model"
    });
    expect(provider).toMatchObject({ id: "openai-compatible", model: "company-model" });
  });

  it("buildProviderFromEnv falls back to MockProvider when OPENAI_API_KEY is absent", () => {
    const provider = buildProviderFromEnv({ LLM_PROVIDER: "openai-compatible" });
    expect(provider).toMatchObject({ id: "mock", model: "mock-oracle-openai-compatible-fallback" });
    const direct = buildProviderFromEnv({ LLM_PROVIDER: "mock" });
    expect(direct.id).toBe("mock");
  });

  it("buildProviderFromEnv throws for unknown LLM_PROVIDER", () => {
    expect(() => buildProviderFromEnv({ LLM_PROVIDER: "nope" })).toThrow(
      /Unknown LLM_PROVIDER 'nope'\. Supported: mock, openai-compatible\./i
    );
  });
});
