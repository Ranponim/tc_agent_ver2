import { homedir } from "node:os";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "pict-test-designer-extension": resolve(
        homedir(),
        ".pi",
        "agent",
        "extensions",
        "pict-test-designer.ts"
      )
    }
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "dashboard/src/**/*.test.tsx"],
    testTimeout: 10_000
  }
});
