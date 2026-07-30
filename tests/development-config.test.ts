import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("local development configuration", () => {
  it("starts the API when a local .env file is absent", async () => {
    const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
      scripts?: Record<string, string>;
    };

    expect(packageJson.scripts?.["dev:api"]).toContain("--env-file-if-exists=.env");
  });

  it("provides a tracked placeholder-only environment template", async () => {
    const example = await readFile(".env.example", "utf8");
    const assignments = example
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith("#"));

    expect(assignments).toEqual(expect.arrayContaining([
      "PORT=",
      "TC_DATA_DIR=",
      "OMP_RPC_ENABLED=",
      "PI_RPC_ENABLED=",
      "CLINE_CLI_ENABLED=",
      "OPENAI_API_KEY="
    ]));
    expect(assignments.every(line => line.endsWith("="))).toBe(true);
  });
});
