import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "dashboard/src/**/*.test.ts", "dashboard/src/**/*.test.tsx"],
    testTimeout: 10_000
  }
});
