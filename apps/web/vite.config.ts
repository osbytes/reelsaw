import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { lingui } from "@lingui/vite-plugin";
import { fileURLToPath } from "node:url";

export default defineConfig(({ mode }) => {
  // the repo-root .env the server reads too (apps/server `dev`), so both agree on the ports; the process environment wins
  const env = loadEnv(mode, fileURLToPath(new URL("../..", import.meta.url)), "");
  const api = `http://localhost:${env["PORT"] || "3000"}`;
  return {
    // lingui: compiles .po catalogues on import and expands the Trans / t macros natively (no Babel); configPath so the
    // config loads whatever the working directory (Knip reads this file from the repo root)
    plugins: [react(), lingui({ macroTransform: true, configPath: fileURLToPath(new URL("./lingui.config.ts", import.meta.url)) }), tailwindcss()],
    server: {
      // strictPort: the server trusts exactly this origin (browserOrigins in apps/server/src/config.ts); drifting to the next
      // free port would turn every sign-up into INVALID_ORIGIN, so a busy port is an error that names it instead
      port: Number(env["DEV_WEB_PORT"] || 5173),
      strictPort: true,
      proxy: {
        "/api": { target: api, changeOrigin: false },
        "/media": { target: api, changeOrigin: false },
      },
    },
    // maps with no sourceMappingURL: a release build uploads them to Sentry and deletes them (Dockerfile); none are served
    build: { outDir: "dist", sourcemap: "hidden" },
  };
});
