import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

const pictExtension = resolve(homedir(), ".pi", "agent", "extensions", "pict-test-designer.ts");

export default defineConfig({
  resolve: {
    alias: {
      "pict-test-designer-extension": existsSync(pictExtension)
        ? pictExtension
        : resolve("tests", "fixtures", "missing-pict-extension.ts")
    }
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "dashboard/src/**/*.test.tsx"],
    testTimeout: 10_000
  }
});
