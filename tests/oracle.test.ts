import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlEventStore } from "../src/event-store.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import { RuntimeManager } from "../src/runtime.js";
import { OracleAdvisor, parseOracleAdvice } from "../src/oracle/index.js";
import { MockProvider } from "../src/llm/mock.js";
import { chatError, type ChatRequest, type ChatResponse, type LLMProvider } from "../src/llm/types.js";
import type { RuntimeEvent, RunSummary } from "../src/contracts.js";

function makeProviderWith(text: string): LLMProvider {
  return {
    id: "stub",
    displayName: "Stub",
    model: "stub-1",
    async chat(_request: ChatRequest): Promise<ChatResponse> {
      return { text, model: "stub-1", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    }
  };
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "oracle-test-"));
  const eventStore = new JsonlEventStore(join(dir, "events"));
  const artifactStore = new LocalArtifactStore(join(dir, "artifacts"));
  const manager = new RuntimeManager({ eventStore, artifactStore, inputRoot: dir });
  await manager.initialize();
  return { dir, manager };
}

describe("OracleAdvisor + advice parser", () => {
  it("parses a structured response into recommendation + confidence", () => {
    const out = parseOracleAdvice(
      "RECOMMENDATION: approve\nRATIONALE: evidence is sound\nCONFIDENCE: 0.81\nEVIDENCE: #3, #7, artifact://x/y",
      makeProviderWith("dummy"),
      "approve",
      "model-1",
      { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
    );
    expect(out.recommendation).toBe("approve");
    expect(out.confidence).toBeCloseTo(0.81);
    expect(out.evidence).toEqual(["#3", "#7", "artifact://x/y"]);
  });

  it("clamps invalid confidence into [0,1] and defaults recommendation to 'review'", () => {
    const out = parseOracleAdvice(
      "RECOMMENDATION: lunch\nCONFIDENCE: 9.5\nRATIONALE: ?\nEVIDENCE:",
      makeProviderWith(""),
      "review",
      "model",
      { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    );
    expect(out.recommendation).toBe("review");
    expect(out.confidence).toBe(1);
  });

  it("advise() throws when the run is unknown", async () => {
    const { manager } = await setup();
    const advisor = new OracleAdvisor({
      provider: makeProviderWith("RECOMMENDATION: review\nRATIONALE: none\nCONFIDENCE: 0.1\nEVIDENCE:"),
      fetchRun: runId => Promise.resolve(manager.getRun(runId)),
      fetchEvents: async runId => manager.listEvents(runId)
    });
    await expect(advisor.advise("nope", "review")).rejects.toThrow(/not found/i);
  });

  it("advise() composes a prompt that includes approval context and returns parsed advice", async () => {
    const { dir, manager } = await setup();
    const run = await manager.createRun({ mode: "test", inputPath: "absent.md" });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(run.runId).toMatch(/^run_/);
    const fakeRun: RunSummary = {
      runId: "run_xyz",
      mode: "test",
      status: "waiting_approval",
      inputPath: "/tmp/sample.md",
      startedAt: new Date().toISOString(),
      approval: {
        approvalId: "a1",
        subject: "document_preprocessing",
        reason: "2 design gap(s) were found",
        evidence: ["artifact://x"],
        editableFields: ["severity"],
        requestedAt: new Date().toISOString()
      }
    };
    const events: RuntimeEvent[] = [];
    let captured: ChatRequest | undefined;
    const capturing: LLMProvider = {
      id: "capture",
      displayName: "Capture",
      model: "capture-1",
      async chat(request: ChatRequest): Promise<ChatResponse> {
        captured = request;
        return {
          text: "RECOMMENDATION: modify\nRATIONALE: tighten severity threshold\nCONFIDENCE: 0.66\nEVIDENCE: #3",
          model: "capture-1",
          usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 }
        };
      }
    };
    const advisor = new OracleAdvisor({
      provider: capturing,
      fetchRun: async () => fakeRun,
      fetchEvents: async () => events
    });
    const advice = await advisor.advise("run_xyz", "modify");
    expect(advice.recommendation).toBe("modify");
    expect(advice.confidence).toBeCloseTo(0.66);
    expect(captured?.messages.some(message => message.content.includes("document_preprocessing"))).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it("propagates ChatError from the underlying provider", async () => {
    const failing: LLMProvider = {
      id: "fail",
      displayName: "Fail",
      model: "fail-1",
      async chat(): Promise<ChatResponse> {
        throw chatError("fail", "boom", 500);
      }
    };
    const advisor = new OracleAdvisor({
      provider: failing,
      fetchRun: async () => ({
        runId: "run_x",
        mode: "test",
        status: "running",
        inputPath: "/tmp/x.md",
        startedAt: new Date().toISOString()
      }),
      fetchEvents: async () => []
    });
    await expect(advisor.advise("run_x", "review")).rejects.toThrow(/boom/i);
  });

  it("MockProvider produces parseable advice out of the box", async () => {
    const advisor = new OracleAdvisor({
      provider: new MockProvider(),
      fetchRun: async () => ({
        runId: "run_a",
        mode: "test",
        status: "waiting_approval",
        inputPath: "/tmp/a.md",
        startedAt: new Date().toISOString()
      }),
      fetchEvents: async () => []
    });
    const advice = await advisor.advise("run_a", "approve");
    expect(["approve", "reject", "modify", "review"]).toContain(advice.recommendation);
    expect(advice.provider).toBe("mock");
  });
});
