import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL("./web/monitor", import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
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
