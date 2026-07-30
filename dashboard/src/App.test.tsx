/* @vitest-environment jsdom */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import type { RunMode, RunSummary, RuntimeEvent } from "./types";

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
  pushEvent: (event: RuntimeEvent) => void;
}

let harness: Harness;

function runSummary(runId: string, status: RunSummary["status"] = "running"): RunSummary {
  return {
    runId,
    mode: "test",
    status,
    inputPath: `${runId}.md`,
    startedAt: "2026-07-31T00:00:00.000Z",
    currentNodeId: "stage.evaluate"
  };
}

function runtimeEvent(
  eventId: string,
  sequence: number,
  type: string,
  payload: unknown,
  nodeId = "stage.evaluate",
  visibility: RuntimeEvent["visibility"] = "summary"
): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId,
    runId: "run_demo",
    sequence,
    nodeId,
    type,
    source: "cline",
    payload,
    visibility,
    occurredAt: `2026-07-31T00:00:${(sequence % 60).toString().padStart(2, "0")}.000Z`
  };
}

function renderedRunOrder(): string[] {
  const runPanel = getRunPanel();
  return Array.from(runPanel.querySelectorAll(".run-card-main strong"), item => item.textContent ?? "");
}

function getRunPanel(): HTMLElement {
  const runPanel = screen.getByRole("heading", { name: "Active runs" }).closest(".run-panel");
  if (!(runPanel instanceof HTMLElement)) throw new Error("Run panel was not rendered");
  return runPanel;
}

beforeEach(() => {
  vi.clearAllMocks();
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

  it("starts a Cline CLI run advertised by runtime metadata", async () => {
    const clineMode: RunMode = "cline-cli";
    api.getRuntimeInfo.mockResolvedValue({
      modes: [
        { mode: "test", source: "default", enabled: true },
        { mode: clineMode, source: "configured", enabled: true }
      ],
      defaultMode: "test",
      llm: { id: "mock", displayName: "Mock (offline)", model: "mock-oracle" }
    });
    api.createRun.mockResolvedValue({
      ...runSummary("run_cline"),
      mode: clineMode
    });

    render(<App />);
    expect(await screen.findByText("No runs yet.")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: /\+ NEW RUN/i })[0]);
    fireEvent.change(screen.getByRole("combobox", { name: /runtime mode/i }), {
      target: { value: clineMode }
    });
    fireEvent.click(screen.getByRole("button", { name: /START CLINE-CLI/i }));

    await waitFor(() => {
      expect(api.createRun).toHaveBeenCalledWith(undefined, clineMode, undefined);
    });
  });

  it("projects streamed content into Live Output and filters the Activity Log", async () => {
    const run = runSummary("run_demo");
    api.listRuns.mockResolvedValue([run]);
    api.getRun.mockResolvedValue(run);
    api.getEvents.mockResolvedValue([
      runtimeEvent("evt_message_1", 1, "cline.message.delta", { delta: "Hel" }, "cline-message"),
      runtimeEvent("evt_thinking_visible", 2, "cline.thinking.finished", {
        content: "Inspect the execution state"
      }, "cline-thinking"),
      runtimeEvent("evt_thinking_redacted", 3, "cline.thinking.finished", {
        reasoning: "[redacted]"
      }, "cline-thinking-redacted", "redacted"),
      runtimeEvent("evt_tool_started", 4, "cline.tool.started", {
        toolName: "read_file",
        input: { path: "README.md" }
      }, "cline-tool"),
      runtimeEvent("evt_tool_finished", 5, "cline.tool.finished", {
        output: "contents",
        durationMs: 7
      }, "cline-tool"),
      runtimeEvent("evt_finished", 6, "run.finished", {
        finalAnswer: "Finished result"
      }, "run")
    ]);

    render(<App />);

    await waitFor(() => expect(api.openRunStream).toHaveBeenCalledOnce());
    const liveOutput = screen.getByRole("region", { name: "Live Output" });
    const activityLog = screen.getByRole("region", { name: "Activity Log" });
    expect(liveOutput.parentElement).toHaveClass("center-column");
    expect(liveOutput.previousElementSibling).toHaveClass("graph-panel");
    expect(within(liveOutput).getAllByRole("article", { name: "Message" })).toHaveLength(1);
    expect(within(liveOutput).getByText("Hel")).toBeInTheDocument();
    expect(within(liveOutput).getByText("Inspect the execution state")).toBeInTheDocument();
    expect(within(liveOutput).queryByText("[redacted]")).not.toBeInTheDocument();
    expect(within(liveOutput).getByText("read_file")).toBeInTheDocument();
    expect(within(liveOutput).getByText("Finished result")).toBeInTheDocument();
    expect(within(activityLog).queryByRole("switch", { name: "Raw events" })).not.toBeInTheDocument();
    fireEvent.click(within(activityLog).getByRole("button", { name: /Activity Log/i }));
    expect(within(activityLog).queryByText("cline.message.delta")).not.toBeInTheDocument();
    expect(within(activityLog).getByText("cline.tool.started")).toBeInTheDocument();
    expect(within(activityLog).getByText("cline.tool.finished")).toBeInTheDocument();
    expect(within(activityLog).getByText("run.finished")).toBeInTheDocument();

    await act(async () => {
      harness.pushEvent(runtimeEvent("evt_message_2", 6, "cline.message.delta", {
        delta: "lo"
      }, "cline-message"));
    });
    expect(within(liveOutput).getAllByRole("article", { name: "Message" })).toHaveLength(1);
    expect(within(liveOutput).getByText("Hello")).toBeInTheDocument();

    await act(async () => {
      harness.pushEvent(runtimeEvent("evt_message_3", 7, "cline.message.finished", {
        content: "Authoritative hello"
      }, "cline-message"));
    });
    expect(within(liveOutput).getByText("Authoritative hello")).toBeInTheDocument();
    expect(within(liveOutput).queryByText("Hello")).not.toBeInTheDocument();
    expect(within(liveOutput).getByRole("status")).toHaveTextContent(/content mismatch/i);

    fireEvent.click(within(activityLog).getByRole("button", { name: /cline\.tool\.started/i }));
    expect(screen.getByTestId("event-type")).toHaveTextContent("cline.tool.started");
    expect(within(activityLog).getByRole("region", { name: /cline\.tool\.started details/i }))
      .toHaveTextContent("README.md");

    const rawEvents = screen.getByRole("switch", { name: "Raw events" });
    expect(rawEvents).toHaveAttribute("aria-checked", "false");
    fireEvent.click(rawEvents);
    expect(rawEvents).toHaveAttribute("aria-checked", "true");
    expect(within(activityLog).getAllByText("cline.message.delta")).toHaveLength(2);
  });

  it("keeps existing runs in their original order when a selected run refreshes", async () => {
    const runA = runSummary("run_A");
    const runB = runSummary("run_B");
    api.listRuns.mockResolvedValue([runA, runB]);
    api.getRun.mockImplementation(async (runId: string) =>
      runId === "run_B" ? { ...runB, status: "completed" } : runA
    );
    api.getEvents.mockResolvedValue([]);

    render(<App />);
    await waitFor(() => expect(api.getRun).toHaveBeenCalledWith("run_A"));
    expect(renderedRunOrder()).toEqual(["run_A", "run_B"]);

    const runPanel = getRunPanel();
    fireEvent.click(within(runPanel).getByRole("button", { name: /run_B/i }));

    await waitFor(() => expect(api.getRun).toHaveBeenCalledWith("run_B"));
    await waitFor(() => expect(within(runPanel).getByRole("button", { name: /run_B/i })).toHaveTextContent("COMPLETED"));
    expect(renderedRunOrder()).toEqual(["run_A", "run_B"]);
  });

  it("reveals the complete event stream when Raw events is enabled", async () => {
    const run = runSummary("run_demo");
    api.listRuns.mockResolvedValue([run]);
    api.getRun.mockResolvedValue(run);
    api.getEvents.mockResolvedValue(Array.from({ length: 101 }, (_, index) =>
      runtimeEvent(
        `evt_raw_${index}`,
        index + 1,
        `vendor.raw.${index}`,
        {},
        `node-${index}`
      )
    ));

    render(<App />);
    await waitFor(() => expect(api.openRunStream).toHaveBeenCalledOnce());
    const activityLog = screen.getByRole("region", { name: "Activity Log" });
    expect(within(activityLog).queryByText("vendor.raw.0")).not.toBeInTheDocument();

    fireEvent.click(within(activityLog).getByRole("button", { name: /Activity Log/i }));
    fireEvent.click(within(activityLog).getByRole("switch", { name: "Raw events" }));

    expect(within(activityLog).getByText("vendor.raw.0")).toBeInTheDocument();
    expect(within(activityLog).getByText("vendor.raw.100")).toBeInTheDocument();
  });

  it("renders message-tool-message chronology, usage, and one reconciled final answer", async () => {
    const run = runSummary("run_demo");
    api.listRuns.mockResolvedValue([run]);
    api.getRun.mockResolvedValue(run);
    api.getEvents.mockResolvedValue([
      runtimeEvent("evt_message_1", 1, "pi.message.updated", {
        type: "text_end",
        content: "before tool"
      }, "pi-message"),
      runtimeEvent("evt_tool_1", 2, "pi.tool.started", {
        toolCallId: "tool-1",
        toolName: "read_file"
      }, "pi-tool"),
      runtimeEvent("evt_tool_2", 3, "pi.tool.finished", {
        toolCallId: "tool-1",
        output: "contents"
      }, "pi-tool"),
      runtimeEvent("evt_message_2", 4, "pi.message.updated", {
        type: "text_end",
        content: "final answer"
      }, "pi-message"),
      runtimeEvent("evt_usage", 5, "pi.usage", {
        usage: { inputTokens: 12, outputTokens: 7 }
      }, "pi-usage"),
      runtimeEvent("evt_agent_end", 6, "pi.agent.finished", {
        text: "final answer",
        usage: { inputTokens: 12, outputTokens: 7 }
      }, "pi-agent"),
      runtimeEvent("evt_run_end", 7, "run.finished", {
        finalAnswer: "final answer"
      }, "run")
    ]);

    render(<App />);
    await waitFor(() => expect(api.openRunStream).toHaveBeenCalledOnce());
    const liveOutput = screen.getByRole("region", { name: "Live Output" });
    const labels = Array.from(
      liveOutput.querySelectorAll<HTMLElement>(".live-record"),
      element => element.getAttribute("aria-label")
    );

    expect(labels).toEqual(["Message", "Tool", "Message", "Usage"]);
    expect(within(liveOutput).getByText(/12 input/i)).toBeInTheDocument();
    expect(within(liveOutput).getAllByText("final answer")).toHaveLength(1);
  });

  it("hides completed tools that have no meaningful details", async () => {
    const run = runSummary("run_demo");
    api.listRuns.mockResolvedValue([run]);
    api.getRun.mockResolvedValue(run);
    api.getEvents.mockResolvedValue([
      runtimeEvent("evt_tool_1", 1, "cline.tool.started", {
        toolCallId: "empty-tool",
        toolName: "read"
      }, "cline-tool"),
      runtimeEvent("evt_tool_2", 2, "cline.tool.finished", {
        toolCallId: "empty-tool"
      }, "cline-tool")
    ]);

    render(<App />);
    await waitFor(() => expect(api.openRunStream).toHaveBeenCalledOnce());

    expect(within(screen.getByRole("region", { name: "Live Output" })).queryByText("read"))
      .not.toBeInTheDocument();
  });

  it("prepends a newly created run without reordering existing runs", async () => {
    const runA = runSummary("run_A");
    const runB = runSummary("run_B");
    const runC = runSummary("run_C");
    api.listRuns.mockResolvedValue([runA, runB]);
    api.getRun.mockImplementation(async (runId: string) =>
      ({ run_A: runA, run_B: runB, run_C: runC })[runId] ?? runA
    );
    api.getEvents.mockResolvedValue([]);
    api.createRun.mockResolvedValue(runC);

    render(<App />);
    await waitFor(() => expect(api.getRun).toHaveBeenCalledWith("run_A"));
    fireEvent.click(screen.getAllByRole("button", { name: /\+ NEW RUN/i })[0]);
    fireEvent.click(screen.getByRole("button", { name: /START TEST/i }));

    await waitFor(() => expect(api.createRun).toHaveBeenCalledOnce());
    await waitFor(() => expect(renderedRunOrder()).toEqual(["run_C", "run_A", "run_B"]));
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

  it("renders a hub response field as free text and submits the exact modification", async () => {
    const approvalRun: RunSummary = {
      ...runSummary("run_demo"),
      mode: "omp-rpc",
      status: "waiting_approval",
      approval: {
        approvalId: "approval_hub",
        subject: "Approval required",
        reason: "Agent is waiting for operator approval",
        evidence: [],
        editableFields: ["response"],
        requestedAt: new Date().toISOString()
      }
    };
    api.listRuns.mockResolvedValue([approvalRun]);
    api.getRun.mockResolvedValue(approvalRun);
    api.getEvents.mockResolvedValue([
      runtimeEvent("evt_hub_approval", 2, "approval.requested", approvalRun.approval)
    ]);
    api.sendCommand.mockResolvedValue(approvalRun);

    render(<App />);
    const field = await screen.findByRole("textbox", { name: "RESPONSE" });
    fireEvent.change(field, { target: { value: "Use the safe path exactly" } });
    fireEvent.click(screen.getByRole("button", { name: "MODIFY" }));

    await waitFor(() => expect(api.sendCommand).toHaveBeenCalledWith(
      "run_demo",
      "modify",
      expect.objectContaining({
        payload: { patch: { response: "Use the safe path exactly" } }
      })
    ));
  });
});
