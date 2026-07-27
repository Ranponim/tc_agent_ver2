import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const dashboardDir = dirname(fileURLToPath(import.meta.url));

const API_TARGET = "http://127.0.0.1:3001";
const API_PATH_PREFIXES = ["/runs", "/artifacts", "/runtime", "/health"];

function shouldProxy(pathname: string): boolean {
  return API_PATH_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export default defineConfig({
  root: dashboardDir,
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "^/(runs|artifacts|runtime|health)(/.*)?$": {
        target: API_TARGET,
        changeOrigin: false
      }
    }
  },
  build: {
    outDir: resolve(dashboardDir, "../dist/dashboard"),
    emptyOutDir: true
  }
});

// `shouldProxy` is exported only to make the function reachable for type/unit tests if added later.
export { shouldProxy };
