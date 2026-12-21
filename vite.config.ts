import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL("./web/monitor", import.meta.url));

export default defineConfig({
  root,
  plugins: [react(), {
    name: "openmausbot-notices",
    apply: "build",
    generateBundle() {
      for (const name of ["LICENSE", "NOTICE"]) {
        const fileName = "third_party/OpenMausBot/" + name;
        this.emitFile({ type: "asset", fileName, source: readFileSync(resolve(root, "../../design", fileName)) });
      }
    },
  }],
  // `npm test` runs with --root .; a git worktree under .worktrees/ (another branch, same test database) is not ours.
  test: { exclude: ["**/node_modules/**", "**/.git/**", ".worktrees/**", "tmp/**", "dist/**"] },
  build: {
    outDir: resolve(root, "../../dist/web"),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: "markdown", test: /node_modules[\\/]remark-[^\\/]+[\\/]/ }],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1", port: 5173, strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:4170",
    },
  },
});
