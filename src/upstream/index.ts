import type { PipelineRuntime } from "../contracts.js";
import { ClineCliAdapter } from "./cline.js";
import { OmpRpcAdapter } from "./omp.js";
import { PiRpcAdapter } from "./pi.js";
import type { UpstreamAdapterId, UpstreamAdapterInfo } from "./transport.js";

export { OmpRpcAdapter } from "./omp.js";
export { PiRpcAdapter } from "./pi.js";
export { ClineCliAdapter, type ClineCliAdapterOptions } from "./cline.js";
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
export { normalizeClineEvent } from "./cline.js";

export interface UpstreamFactoryOptions {
  omp?: ConstructorParameters<typeof OmpRpcAdapter>[0];
  pi?: ConstructorParameters<typeof PiRpcAdapter>[0];
  cline?: ConstructorParameters<typeof ClineCliAdapter>[0];
}

export function listUpstreamAdapters(): UpstreamAdapterInfo[] {
  return [
    new OmpRpcAdapter().info,
    new PiRpcAdapter().info,
    new ClineCliAdapter().info
  ];
}

export function createUpstreamAdapter(id: UpstreamAdapterId, options?: UpstreamFactoryOptions): PipelineRuntime {
  switch (id) {
    case "omp-rpc":
      return new OmpRpcAdapter(options?.omp ?? {});
    case "pi-rpc":
      return new PiRpcAdapter(options?.pi ?? {});
    case "cline-cli":
      return new ClineCliAdapter(options?.cline ?? {});
    default: {
      const exhaustive: never = id;
      throw new Error(`Unknown upstream adapter id: ${exhaustive as string}`);
    }
  }
}
