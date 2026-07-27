import type {
  ArtifactMetadata,
  CommandName,
  CommandRequest,
  OracleQuestion,
  OracleAdvice,
  RunMode,
  RunSummary,
  RuntimeEvent,
  RuntimeInfo
} from "./types";

const API_BASE = "";

export class ApiError extends Error {
  public constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) }
  });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined) as { error?: { message?: string } } | undefined;
    throw new ApiError(response.status, body?.error?.message ?? `Request failed (${response.status})`);
  }
  return response.json() as Promise<T>;
}

export function listRuns(): Promise<RunSummary[]> {
  return requestJson<RunSummary[]>("/runs");
}

export function getRun(runId: string): Promise<RunSummary> {
  return requestJson<RunSummary>(`/runs/${encodeURIComponent(runId)}`);
}

export function getEvents(runId: string, after = 0): Promise<RuntimeEvent[]> {
  return requestJson<RuntimeEvent[]>(`/runs/${encodeURIComponent(runId)}/events?after=${after}`);
}

export function getArtifacts(runId: string): Promise<ArtifactMetadata[]> {
  return requestJson<ArtifactMetadata[]>(`/runs/${encodeURIComponent(runId)}/artifacts`);
}

export function getRuntimeInfo(): Promise<RuntimeInfo> {
  return requestJson<RuntimeInfo>("/runtime/info");
}

export function createRun(inputPath?: string, mode: RunMode = "test", prompt?: string): Promise<RunSummary> {
  return requestJson<RunSummary>("/runs", {
    method: "POST",
    body: JSON.stringify({
      mode,
      ...(inputPath ? { inputPath } : {}),
      ...(prompt ? { prompt } : {})
    })
  });
}

export function sendCommand(runId: string, command: CommandName, request: CommandRequest): Promise<RunSummary> {
  return requestJson<RunSummary>(`/runs/${encodeURIComponent(runId)}/commands/${command}`, {
    method: "POST",
    body: JSON.stringify(request)
  });
}

export function askOracle(runId: string, question: OracleQuestion): Promise<OracleAdvice> {
  return requestJson<OracleAdvice>(`/runs/${encodeURIComponent(runId)}/oracle/advise`, {
    method: "POST",
    body: JSON.stringify({ question })
  });
}

export function openRunStream(
  runId: string,
  after: number,
  onEvent: (event: RuntimeEvent) => void,
  onError: () => void
): EventSource {
  const source = new EventSource(`${API_BASE}/runs/${encodeURIComponent(runId)}/stream?after=${after}`);
  source.addEventListener("runtime", event => {
    try {
      onEvent(JSON.parse((event as MessageEvent<string>).data) as RuntimeEvent);
    } catch {
      onError();
    }
  });
  source.onerror = onError;
  return source;
}
