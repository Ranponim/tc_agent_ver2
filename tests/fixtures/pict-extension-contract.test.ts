import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import extension from "pict-test-designer-extension";

vi.mock("typebox", () => ({
  Type: {
    Array: (schema: unknown, options?: unknown) => ({ schema, options }),
    Number: (options?: unknown) => ({ options }),
    Object: (properties: unknown, options?: unknown) => ({ properties, options }),
    Optional: (schema: unknown) => ({ schema }),
    String: (options?: unknown) => ({ options })
  }
}));

interface RegisteredTool {
  execute(toolCallId: string, params: Record<string, unknown>): Promise<unknown>;
}

type Extension = (api: { registerTool(tool: RegisteredTool): void }) => void;

const extensionPath = resolve(homedir(), ".pi", "agent", "extensions", "pict-test-designer.ts");
const extensionInstalled = existsSync(extensionPath);

async function loadPairwiseTool(): Promise<RegisteredTool> {
  let registeredTool: RegisteredTool | undefined;

  (extension as Extension)({
    registerTool(tool: RegisteredTool) {
      registeredTool = tool;
    }
  });

  if (!registeredTool) throw new Error("pict extension did not register its pairwise tool");
  return registeredTool;
}

describe.skipIf(!extensionInstalled)(
  "pict extension tool-result contract (requires ~/.pi/agent/extensions/pict-test-designer.ts)",
  () => {
    it("returns iterable text content alongside pairwise details", async () => {
      const tool = await loadPairwiseTool();
      const result = await tool.execute("pairwise-contract", {
        parameters: [
          { name: "A", values: ["a1", "a2"] },
          { name: "B", values: ["b1", "b2"] }
        ]
      }) as {
        content?: Array<{ type: string; text: string }>;
        details?: {
          ok: boolean;
          totalPairs: number;
          caseCount: number;
          matrix: string;
        };
      };

      expect(result.content).toEqual([
        expect.objectContaining({ type: "text", text: expect.stringContaining("pairwise") })
      ]);
      expect(result.details).toMatchObject({
        ok: true,
        totalPairs: 4,
        caseCount: expect.any(Number)
      });
      expect(result.details?.matrix).toContain("A | B");
    });

    it("returns text content for validation errors", async () => {
      const tool = await loadPairwiseTool();
      const result = await tool.execute("pairwise-validation", {
        parameters: [{ name: "A", values: ["a1"] }]
      }) as {
        content?: Array<{ type: string; text: string }>;
        details?: { ok: boolean; error: string };
      };

      expect(result.content).toEqual([
        expect.objectContaining({ type: "text", text: expect.stringContaining("at least two parameters") })
      ]);
      expect(result.details).toMatchObject({
        ok: false,
        error: expect.stringContaining("at least two parameters")
      });
    });

    it("returns text content for an unknown preset", async () => {
      const tool = await loadPairwiseTool();
      const result = await tool.execute("pairwise-unknown-preset", {
        preset: "not-a-real-preset"
      }) as {
        content?: Array<{ type: string; text: string }>;
        details?: { ok: boolean; error: string };
      };

      expect(result.content).toEqual([
        expect.objectContaining({ type: "text", text: expect.stringContaining("Unknown preset 'not-a-real-preset'") })
      ]);
      expect(result.details).toMatchObject({
        ok: false,
        error: expect.stringContaining("Unknown preset 'not-a-real-preset'")
      });
    });
  }
);
