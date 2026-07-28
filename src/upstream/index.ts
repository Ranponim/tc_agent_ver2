import type { PipelineRuntime } from "../contracts.js";
import { OmpRpcAdapter } from "./omp.js";
import { PiRpcAdapter } from "./pi.js";
import type { UpstreamAdapterId, UpstreamAdapterInfo } from "./transport.js";

export { OmpRpcAdapter } from "./omp.js";
export { PiRpcAdapter } from "./pi.js";
export {
  StdioJsonlTransport,
  type UpstreamAdapterInfo,
  type UpstreamCommand,
  type UpstreamEvent,
  type UpstreamAdapterId,
  type UpstreamTransportOptions
} from "./transport.js";
export { normalizeOmpEvent } from "./omp.js";
export { normalizePiEvent } from "./pi.js";
export {
  mapOmpAnalyticsActivity,
  mapPiAnalyticsActivity,
  UPSTREAM_ANALYTICS_MAPPERS
} from "./analytics.js";

export interface UpstreamFactoryOptions {
  omp?: ConstructorParameters<typeof OmpRpcAdapter>[0];
  pi?: ConstructorParameters<typeof PiRpcAdapter>[0];
}

export function listUpstreamAdapters(): UpstreamAdapterInfo[] {
  return [
    new OmpRpcAdapter().info,
    new PiRpcAdapter().info
  ];
}

export function createUpstreamAdapter(id: UpstreamAdapterId, options?: UpstreamFactoryOptions): PipelineRuntime {
  switch (id) {
    case "omp-rpc":
      return new OmpRpcAdapter(options?.omp ?? {});
    case "pi-rpc":
      return new PiRpcAdapter(options?.pi ?? {});
    default: {
      const exhaustive: never = id;
      throw new Error(`Unknown upstream adapter id: ${exhaustive as string}`);
    }
  }
}
