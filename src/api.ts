import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  commandTypeSchema,
  createRunSchema,
  type CommandType,
  type RunMode,
  type RuntimeEvent
} from "./contracts.js";
import { BadRequestError, NotFoundError, RuntimeError, RuntimeManager } from "./runtime.js";
import { type OracleAdvisor, type OracleQuestion } from "./oracle/index.js";

const commandTypes: Record<string, CommandType> = {
  approve: "approval.approve",
  reject: "approval.reject",
  modify: "approval.modify",
  resume: "run.resume",
  cancel: "run.cancel",
  "take-control": "runtime.take_control"
};

export interface BuildAppOptions {
  /** Map of installed runtime modes (`mode -> display info`). */
  availableModes?: Array<{ mode: RunMode; source: string; enabled: boolean }>;
  /** Adapter for the built-in oracle advisor. If absent, the oracle endpoint returns 503. */
  oracle?: OracleAdvisor;
  /** Provider identifier surfaced to clients via `/runtime/info`. */
  llmProvider?: { id: string; displayName: string; model: string };
}

const oracleQuestionSchema = z.enum(["approve", "reject", "modify", "review"]);

export interface ReplaySafeStreamOptions {
  after: number;
  list: (after: number) => Promise<RuntimeEvent[]>;
  subscribe: (listener: (event: RuntimeEvent) => void) => () => void;
  send: (event: RuntimeEvent) => void;
}

export async function subscribeToReplaySafeStream(
  options: ReplaySafeStreamOptions
): Promise<() => void> {
  let replaying = true;
  let lastSent = options.after;
  const buffered = new Map<number, RuntimeEvent>();
  const deliver = (event: RuntimeEvent) => {
    if (event.sequence <= lastSent) return;
    lastSent = event.sequence;
    options.send(event);
  };
  const unsubscribe = options.subscribe(event => {
    if (replaying) {
      buffered.set(event.sequence, event);
      return;
    }
    deliver(event);
  });
  try {
    const replay = await options.list(options.after);
    for (const event of [...replay].sort((left, right) => left.sequence - right.sequence)) {
      deliver(event);
    }
    while (buffered.size > 0) {
      const batch = [...buffered.values()].sort((left, right) => left.sequence - right.sequence);
      buffered.clear();
      for (const event of batch) deliver(event);
    }
    replaying = false;
    return unsubscribe;
  } catch (error) {
    unsubscribe();
    throw error;
  }
}

export async function buildApp(manager: RuntimeManager, options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof RuntimeError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof z.ZodError) {
      return reply.code(400).send({ error: { code: "validation_error", message: error.issues.map(issue => issue.message).join("; ") } });
    }
    request.log.error(error);
    return reply.code(500).send({ error: { code: "internal_error", message: "Internal server error" } });
  });

  app.get("/health", async () => ({ status: "ok" }));

  app.get("/runtime/info", async () => ({
    modes: options.availableModes ?? [],
    llm: options.llmProvider ?? null,
    defaultMode: "test" as RunMode
  }));

  app.post("/runs", async (request, reply) => {
    const created = await manager.createRun(createRunSchema.parse(request.body ?? {}));
    return reply.code(201).send(created);
  });

  app.get("/runs", async () => manager.listRuns());

  app.get<{ Params: { runId: string } }>("/runs/:runId", async request => {
    const run = await manager.getRun(request.params.runId);
    if (!run) throw new NotFoundError(`Run ${request.params.runId} was not found`);
    return run;
  });

  app.get<{ Params: { runId: string }; Querystring: { after?: string } }>("/runs/:runId/events", async request => {
    const after = parseAfter(request.query.after);
    return manager.listEvents(request.params.runId, after);
  });

  app.get<{ Params: { runId: string }; Querystring: { after?: string } }>("/runs/:runId/stream", async (request, reply) => {
    const after = parseAfter(request.query.after ?? request.headers["last-event-id"]?.toString());
    const initial = await manager.getRun(request.params.runId);
    if (!initial) throw new NotFoundError(`Run ${request.params.runId} was not found`);

    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    let closed = false;
    const send = (event: RuntimeEvent) => {
      if (closed) return;
      response.write(`id: ${event.sequence}\nevent: runtime\ndata: ${JSON.stringify(event)}\n\n`);
    };
    let unsubscribe: () => void = () => undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      if (!response.writableEnded) response.end();
    };
    request.raw.once("close", close);
    response.once("close", close);
    unsubscribe = await subscribeToReplaySafeStream({
      after,
      list: replayAfter => manager.listEvents(request.params.runId, replayAfter),
      subscribe: listener => manager.subscribe(request.params.runId, listener),
      send
    });
    if (closed) unsubscribe();
  });

  app.get<{ Params: { runId: string } }>("/runs/:runId/artifacts", async request => manager.listArtifacts(request.params.runId));

  app.get<{ Params: { artifactId: string } }>("/artifacts/:artifactId", async (request, reply) => {
    const artifact = await manager.getArtifact(request.params.artifactId);
    if (!artifact) throw new NotFoundError(`Artifact ${request.params.artifactId} was not found`);
    const filename = artifact.metadata.name.replace(/["\\\r\n]/g, "_");
    return reply
      .header("Content-Type", artifact.metadata.contentType)
      .header("Content-Length", artifact.metadata.size)
      .header("Content-Disposition", `attachment; filename="${filename}"`)
      .header("X-Artifact-Id", artifact.metadata.artifactId)
      .header("X-Artifact-Kind", artifact.metadata.kind)
      .header("X-Content-SHA256", artifact.metadata.sha256)
      .send(Buffer.from(artifact.content));
  });

  app.post<{ Params: { runId: string; command: string } }>("/runs/:runId/commands/:command", async request => {
    const type = commandTypes[request.params.command];
    if (!type || !commandTypeSchema.safeParse(type).success) throw new BadRequestError(`Unknown command ${request.params.command}`);
    const body = asRecord(request.body);
    const expectedSequence = body.expectedSequence;
    if (typeof expectedSequence !== "number" || !Number.isInteger(expectedSequence) || expectedSequence < 0) {
      throw new BadRequestError("expectedSequence must be a non-negative integer");
    }
    const actor = isRecord(body.actor) && typeof body.actor.id === "string" && typeof body.actor.role === "string"
      ? { id: body.actor.id, role: body.actor.role }
      : { id: "dashboard-operator", role: "operator" };
    const payload = isRecord(body.payload)
      ? body.payload
      : request.params.command === "modify" && isRecord(body.patch)
        ? { patch: body.patch }
        : request.params.command === "take-control" && typeof body.message === "string"
          ? { message: body.message }
          : undefined;
    return manager.command({
      commandId: typeof body.commandId === "string" ? body.commandId : `cmd_${randomUUID()}`,
      runId: request.params.runId,
      type,
      actor,
      expectedSequence,
      payload
    });
  });

  app.post<{ Params: { runId: string }; Body: { question?: string } | null }>("/runs/:runId/oracle/advise", async (request, reply) => {
    if (!options.oracle) {
      return reply.code(503).send({ error: { code: "oracle_unavailable", message: "Oracle advisor is not configured on this server" } });
    }
    const rawQuestion = request.body?.question;
    let question: OracleQuestion = "review";
    if (typeof rawQuestion === "string") {
      const parsed = oracleQuestionSchema.safeParse(rawQuestion);
      if (!parsed.success) throw new BadRequestError(`Unknown oracle question '${rawQuestion}'. Expected: approve|reject|modify|review`);
      question = parsed.data;
    }
    const advice = await options.oracle.advise(request.params.runId, question);
    return reply.send(advice);
  });

  return app;
}

function parseAfter(value: string | undefined): number {
  if (value === undefined || value === "") return 0;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new BadRequestError("after must be a non-negative integer");
  return parsed;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
