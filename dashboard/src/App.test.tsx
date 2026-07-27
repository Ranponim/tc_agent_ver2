/* @vitest-environment jsdom */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import type { RuntimeEvent } from "./types";

const api = vi.hoisted(() => ({
  listRuns: vi.fn(),
  getRun: vi.fn(),
  getEvents: vi.fn(),
  getArtifacts: vi.fn(),
  getRuntimeInfo: vi.fn(),
  createRun: vi.fn(),
  sendCommand: vi.fn(),
  askOracle: vi.fn(),
  openRunStream: vi.fn()
}));

vi.mock("./api", () => api);

interface Harness {
  pushEvent: (event: Record<string, unknown>) => void;
}

let harness: Harness;

beforeEach(() => {
  api.listRuns.mockResolvedValue([]);
  api.createRun.mockResolvedValue({
    runId: "run_demo",
    mode: "test",
    status: "running",
    inputPath: "sample-design.md",
    startedAt: new Date().toISOString()
  });
  harness = { pushEvent: () => undefined };
  api.getRun.mockResolvedValue({
    runId: "run_demo",
    mode: "test",
    status: "running",
    inputPath: "sample-design.md",
    startedAt: new Date().toISOString(),
    currentNodeId: "stage.evaluate"
  });
  api.getEvents.mockResolvedValue([
    {
      schemaVersion: 1,
      eventId: "evt_started",
      runId: "run_demo",
      sequence: 1,
      nodeId: "stage.evaluate",
      type: "harness.evaluate.started",
      source: "harness",
      payload: {},
      visibility: "summary",
      occurredAt: new Date().toISOString()
    }
  ]);
  api.getArtifacts.mockResolvedValue([]);
  api.getRuntimeInfo.mockResolvedValue({
    modes: [{ mode: "test", source: "default", enabled: true }],
    defaultMode: "test",
    llm: { id: "mock", displayName: "Mock (offline)", model: "mock-oracle" }
  });
  api.askOracle.mockResolvedValue({
    recommendation: "review",
    rationale: "mock",
    confidence: 0.5,
    evidence: [],
    provider: "mock",
    model: "mock-oracle",
    question: "review",
    rawText: "",
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  });
  api.openRunStream.mockImplementation((_runId, _after, onEvent) => {
    harness.pushEvent = (event) => {
      onEvent(event as never);
    };
    return { close: vi.fn() };
  });
});

afterEach(() => {
  cleanup();
});

describe("Runtime Observatory", () => {
  it("starts a new run from the control header", async () => {
    render(<App />);
    expect(await screen.findByText("No runs yet.")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: /\+ NEW RUN/i })[0]);
    expect(await screen.findByRole("dialog", { name: /Start new run/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /START TEST/i }));
    await waitFor(() => expect(api.createRun).toHaveBeenCalledOnce());
    expect((await screen.findAllByText("run_demo")).length).toBeGreaterThan(0);
  });

  it("renders streamed events on the timeline", async () => {
    render(<App />);
    fireEvent.click(screen.getAllByRole("button", { name: /\+ NEW RUN/i })[0]);
    fireEvent.click(screen.getByRole("button", { name: /START TEST/i }));
    await waitFor(() => expect(api.openRunStream).toHaveBeenCalledOnce());
    expect(await screen.findByTestId("event-type")).toBeInTheDocument();
  });

  it("surfaces the runtime provider in the topbar", async () => {
    render(<App />);
    expect(await screen.findByTestId("provider-pill")).toHaveTextContent(/LLM · Mock/i);
  });

  it("sends modified values using the approval editable fields", async () => {
    const approvalRun = {
      runId: "run_demo",
      mode: "pi-rpc",
      status: "waiting_approval",
      inputPath: "sample-design.md",
      startedAt: new Date().toISOString(),
      currentNodeId: "pi_ui_input",
      approval: {
        approvalId: "approval_1",
        subject: "SQL",
        reason: "Review query",
        evidence: [],
        editableFields: ["input"],
        requestedAt: new Date().toISOString()
      }
    };
    api.listRuns.mockResolvedValue([approvalRun]);
    api.getRun.mockResolvedValue(approvalRun);
    api.getEvents.mockResolvedValue([{
      schemaVersion: 1,
      eventId: "evt_approval",
      runId: "run_demo",
      sequence: 2,
      nodeId: "pi_ui_input",
      type: "approval.requested",
      source: "runtime-manager",
      payload: approvalRun.approval,
      visibility: "summary",
      occurredAt: new Date().toISOString()
    }]);
    api.sendCommand.mockResolvedValue(approvalRun);

    render(<App />);
    const field = await screen.findByLabelText("INPUT");
    fireEvent.change(field, { target: { value: "SELECT id" } });
    fireEvent.click(screen.getByRole("button", { name: "MODIFY" }));

    await waitFor(() => expect(api.sendCommand).toHaveBeenCalledWith(
      "run_demo",
      "modify",
      expect.objectContaining({ payload: { patch: { input: "SELECT id" } } })
    ));
  });

  it("renders terminal warnings and artifacts for a completed run with warnings", async () => {
    const artifact = {
      artifactId: "artifact_report",
      runId: "run_warning",
      name: "report.md",
      kind: "markdown",
      uri: "file:///tmp/report.md",
      contentType: "text/markdown",
      size: 42,
      sha256: "abc123",
      createdAt: "2026-07-27T00:00:00.000Z"
    };
    const warningRun = {
      runId: "run_warning",
      mode: "pi-rpc",
      status: "completed_with_warnings",
      inputPath: "sample-design.md",
      startedAt: "2026-07-27T00:00:00.000Z",
      finishedAt: "2026-07-27T00:01:00.000Z",
      currentNodeId: "pi.complete",
      artifacts: [artifact]
    };
    api.listRuns.mockResolvedValue([warningRun]);
    api.getRun.mockResolvedValue(warningRun);
    api.getEvents.mockResolvedValue([{
      schemaVersion: 1,
      eventId: "evt_finished",
      runId: "run_warning",
      sequence: 4,
      nodeId: "pi.complete",
      type: "run.finished",
      source: "runtime-manager",
      payload: { status: "completed_with_warnings", warnings: ["Pi stopped after writing the report"], artifactCount: 1 },
      visibility: "summary",
      occurredAt: "2026-07-27T00:01:00.000Z"
    }]);
    api.getArtifacts.mockResolvedValue([artifact]);

    render(<App />);

    expect(await screen.findAllByText("COMPLETED WITH WARNINGS")).toHaveLength(2);
    expect(await screen.findByText("Run completed with warnings")).toBeVisible();
    expect(screen.getByText("Pi stopped after writing the report")).toBeVisible();
    expect(screen.getByText("1 generated artifact")).toBeVisible();
    expect(screen.getByTestId("run-artifact-count")).toHaveTextContent("1 artifact");
    expect(screen.getByTestId("run-artifact-link")).toHaveAttribute("href", "/artifacts/artifact_report");
  });

  it("shows the final result first and keeps the raw execution trace collapsed", async () => {
    const completedRun = {
      runId: "run_compact",
      mode: "omp-rpc",
      status: "completed",
      inputPath: "sample-design.md",
      startedAt: "2026-07-28T00:00:00.000Z",
      finishedAt: "2026-07-28T00:01:00.000Z",
      currentNodeId: "run_compact"
    };
    const noisyEvents: RuntimeEvent[] = Array.from({ length: 922 }, (_, index) => ({
      schemaVersion: 1,
      eventId: `evt_${index + 1}`,
      runId: "run_compact",
      sequence: index + 1,
      nodeId: "omp_stream",
      type: "omp.message.updated",
      source: "omp-rpc-adapter",
      payload: { delta: `chunk-${index + 1}` },
      visibility: "summary",
      occurredAt: "2026-07-28T00:00:30.000Z"
    }));
    noisyEvents.push({
      schemaVersion: 1,
      eventId: "evt_finished",
      runId: "run_compact",
      sequence: 923,
      nodeId: "run_compact",
      type: "run.finished",
      source: "runtime-manager",
      payload: { status: "completed", finalAnswer: "최종 자동차 브랜드 콘셉트입니다.", artifactCount: 0 },
      visibility: "summary",
      occurredAt: "2026-07-28T00:01:00.000Z"
    });
    api.listRuns.mockResolvedValue([completedRun]);
    api.getRun.mockResolvedValue(completedRun);
    api.getEvents.mockResolvedValue(noisyEvents);

    render(<App />);

    expect(await screen.findByText("최종 자동차 브랜드 콘셉트입니다.")).toBeVisible();
    expect(screen.queryByText("Execution Graph")).not.toBeInTheDocument();
    expect(screen.queryByText("Event Timeline")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show execution details (923 events)" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Show execution details (923 events)" }));
    expect(await screen.findByText("Execution Graph")).toBeVisible();
    expect(screen.getByText("Event Timeline")).toBeVisible();
  });
});
