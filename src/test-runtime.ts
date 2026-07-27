import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ArtifactStore, EventInput, PipelineRuntime, RuntimeContext } from "./contracts.js";
import { RunCancelledError, RunRejectedError } from "./runtime.js";

interface ParsedDesign {
  requirements: string[];
  designGaps: string[];
  tableRows: Array<Record<string, string>>;
}

export class TestPipelineRuntime implements PipelineRuntime {
  public constructor(private readonly artifactStore: ArtifactStore, private readonly pauseMs = 5) {}

  public async execute(context: RuntimeContext): Promise<void> {
    const design = await this.readDesign(context);
    const preprocessing = "stage_document_preprocessing";
    const preprocessingPlan = `${preprocessing}_plan`;
    const preprocessingBuild = `${preprocessing}_build`;
    const preprocessingEvaluate = `${preprocessing}_evaluate`;

    await this.emit(context, { nodeId: preprocessing, type: "stage.started", payload: { stage: "document_preprocessing" } });
    await this.emit(context, { nodeId: preprocessingPlan, parentNodeId: preprocessing, type: "harness.plan.started", payload: { stage: "document_preprocessing" } });
    await this.delay(context);
    await this.emit(context, { nodeId: preprocessingPlan, parentNodeId: preprocessing, type: "harness.plan.finished", payload: { planVersion: 1 } });

    await this.emit(context, { nodeId: preprocessingBuild, parentNodeId: preprocessing, type: "harness.build.started", payload: { input: basename(context.inputPath) } });
    const requirementsArtifact = await this.artifactStore.put(
      context.runId,
      "requirements.json",
      JSON.stringify({ requirements: design.requirements }, null, 2),
      "application/json",
      "requirements"
    );
    const gapsArtifact = await this.artifactStore.put(
      context.runId,
      "design-gaps.json",
      JSON.stringify({ designGaps: design.designGaps }, null, 2),
      "application/json",
      "design_gaps"
    );
    const tableArtifact = await this.artifactStore.put(
      context.runId,
      "design-table.json",
      JSON.stringify({ rows: design.tableRows }, null, 2),
      "application/json",
      "visual_table"
    );
    await this.emit(context, { nodeId: preprocessingBuild, parentNodeId: preprocessing, type: "requirements.extracted", payload: { count: design.requirements.length, artifactId: requirementsArtifact.artifactId } });
    await this.emit(context, { nodeId: preprocessingBuild, parentNodeId: preprocessing, type: "design_gap.detected", payload: { count: design.designGaps.length, artifactId: gapsArtifact.artifactId } });
    for (const artifact of [requirementsArtifact, gapsArtifact, tableArtifact]) {
      await this.emit(context, { nodeId: preprocessingBuild, parentNodeId: preprocessing, type: "artifact.created", payload: artifact });
    }
    await this.emit(context, { nodeId: preprocessingBuild, parentNodeId: preprocessing, type: "harness.build.finished", payload: { artifactCount: 3 } });

    await this.emit(context, { nodeId: preprocessingEvaluate, parentNodeId: preprocessing, type: "harness.evaluate.started", payload: { checks: ["requirements", "artifacts", "design_gaps"] } });
    const preprocessingQuality = await this.artifactStore.put(
      context.runId,
      "preprocessing-quality.json",
      JSON.stringify({ score: design.designGaps.length > 0 ? 0.86 : 0.98, gapCount: design.designGaps.length }, null, 2),
      "application/json",
      "quality_report"
    );
    await this.emit(context, { nodeId: preprocessingEvaluate, parentNodeId: preprocessing, type: "quality_report.created", payload: { artifactId: preprocessingQuality.artifactId, score: design.designGaps.length > 0 ? 0.86 : 0.98 } });
    await this.emit(context, { nodeId: preprocessingEvaluate, parentNodeId: preprocessing, type: "harness.evaluate.finished", payload: { decision: "approval_required" } });
    const preprocessingDecision = await context.requestApproval({
      subject: "document_preprocessing",
      reason: `${design.designGaps.length} design gap(s) were found in ${basename(context.inputPath)}`,
      evidence: [gapsArtifact.uri, preprocessingQuality.uri],
      editableFields: ["severity", "comment", "includeDesignGap"]
    });
    if (preprocessingDecision.kind === "rejected") throw new RunRejectedError(preprocessingDecision.reason);
    if (preprocessingDecision.kind === "modified") {
      await this.emit(context, { nodeId: preprocessingEvaluate, parentNodeId: preprocessing, type: "approval.patch.applied", payload: { patch: preprocessingDecision.patch } });
    }
    await this.emit(context, { nodeId: preprocessing, type: "stage.finished", payload: { stage: "document_preprocessing" } });

    const testcaseStage = "stage_testcase_generation";
    const testcasePlan = `${testcaseStage}_plan`;
    const testcaseBuild = `${testcaseStage}_build`;
    const testcaseEvaluate = `${testcaseStage}_evaluate`;
    await this.emit(context, { nodeId: testcaseStage, type: "stage.started", payload: { stage: "testcase_generation" } });
    await this.emit(context, { nodeId: testcasePlan, parentNodeId: testcaseStage, type: "harness.plan.started", payload: { inputs: [requirementsArtifact.uri, gapsArtifact.uri, tableArtifact.uri] } });
    await this.delay(context);
    await this.emit(context, { nodeId: testcasePlan, parentNodeId: testcaseStage, type: "harness.plan.finished", payload: { planVersion: 1 } });

    await this.emit(context, { nodeId: testcaseBuild, parentNodeId: testcaseStage, type: "harness.build.started", payload: {} });
    const testcases = design.requirements.map((requirement, index) => ({
      id: `TC-${String(index + 1).padStart(3, "0")}`,
      title: requirement,
      precondition: "User is on the login screen",
      steps: ["Enter the required input", "Submit the form"],
      expected: requirement,
      sourceRequirement: index + 1
    }));
    const testcaseArtifact = await this.artifactStore.put(
      context.runId,
      "testcases.json",
      JSON.stringify({ testcases }, null, 2),
      "application/json",
      "testcases"
    );
    await this.emit(context, { nodeId: testcaseBuild, parentNodeId: testcaseStage, type: "testcase.generated", payload: { count: testcases.length, artifactId: testcaseArtifact.artifactId } });
    await this.emit(context, { nodeId: testcaseBuild, parentNodeId: testcaseStage, type: "harness.build.finished", payload: { count: testcases.length } });

    await this.emit(context, { nodeId: testcaseEvaluate, parentNodeId: testcaseStage, type: "harness.evaluate.started", payload: { checks: ["coverage", "traceability", "expected_results"] } });
    const finalQuality = await this.artifactStore.put(
      context.runId,
      "testcase-quality.json",
      JSON.stringify({ score: 0.91, traceability: 1, reviewerNote: null }, null, 2),
      "application/json",
      "quality_report"
    );
    await this.emit(context, { nodeId: testcaseEvaluate, parentNodeId: testcaseStage, type: "quality_report.created", payload: { artifactId: finalQuality.artifactId, score: 0.91 } });
    await this.emit(context, { nodeId: testcaseEvaluate, parentNodeId: testcaseStage, type: "harness.evaluate.finished", payload: { decision: "final_approval_required" } });
    const finalDecision = await context.requestApproval({
      subject: "testcase_generation",
      reason: `${testcases.length} testcase(s) are ready for final human decision`,
      evidence: [testcaseArtifact.uri, finalQuality.uri],
      editableFields: ["reviewerNote", "priority", "includeTestcase"]
    });
    if (finalDecision.kind === "rejected") throw new RunRejectedError(finalDecision.reason);
    if (finalDecision.kind === "modified") {
      await this.emit(context, { nodeId: testcaseEvaluate, parentNodeId: testcaseStage, type: "approval.patch.applied", payload: { patch: finalDecision.patch } });
    }
    await this.emit(context, { nodeId: testcaseStage, type: "stage.finished", payload: { stage: "testcase_generation" } });
  }

  private async readDesign(context: RuntimeContext): Promise<ParsedDesign> {
    this.ensureActive(context);
    const content = await readFile(context.inputPath, "utf8");
    return parseDesign(content);
  }

  private async emit(context: RuntimeContext, input: Omit<EventInput, "source" | "visibility">): Promise<void> {
    this.ensureActive(context);
    await context.emit({ ...input, source: "tc-test-skill", visibility: "summary" });
  }

  private async delay(context: RuntimeContext): Promise<void> {
    this.ensureActive(context);
    if (this.pauseMs <= 0) return;
    await new Promise<void>((resolvePromise, reject) => {
      const timer = setTimeout(resolvePromise, this.pauseMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new RunCancelledError());
      };
      context.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private ensureActive(context: RuntimeContext): void {
    if (context.signal.aborted) throw new RunCancelledError();
  }
}

function parseDesign(content: string): ParsedDesign {
  const section = (heading: string): string => {
    const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = content.match(new RegExp(`##\\s+${escaped}\\s*\\n([\\s\\S]*?)(?=\\n##\\s+|$)`, "i"));
    return match?.[1] ?? "";
  };
  const bulletValues = (value: string): string[] => value.split("\n").map(line => line.trim()).filter(line => line.startsWith("-")).map(line => line.slice(1).trim()).filter(Boolean);
  const table = section("Table").split("\n").map(line => line.trim()).filter(line => line.startsWith("|")).map(line => line.split("|").slice(1, -1).map(cell => cell.trim())).filter(cells => cells.length > 0);
  const headers = table[0] ?? [];
  const tableRows = table.slice(1).filter(row => !row.every(cell => /^-+$/.test(cell))).map(row => Object.fromEntries(headers.map((header, index) => [header || `column_${index + 1}`, row[index] ?? ""])));
  return {
    requirements: bulletValues(section("Functional Requirements")),
    designGaps: bulletValues(section("Design Gap")),
    tableRows
  };
}
