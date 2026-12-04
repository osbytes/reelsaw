// Production bundle for the distributed image: first-party code (this app and @reelsaw/shared)
// inlined and minified into dist-bundle/{main,cli,svg-worker}.js; npm dependencies stay external and are
// installed as a normal production node_modules. Source maps are written next to the chunks with no
// sourceMappingURL: a release build uploads them to Sentry (Dockerfile) and the image ships none.
// Identifiers are not mangled, so a CPU profile frame reads `renderClip`, not `n`.
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const external = Object.keys(pkg.dependencies)
  .filter((d) => !d.startsWith("@reelsaw/"))
  .flatMap((d) => [d, `${d}/*`]);
// fileURLToPath, not URL.pathname: on Windows the pathname is "/C:/..."
const outdir = fileURLToPath(new URL("../dist-bundle", import.meta.url));
rmSync(outdir, { recursive: true, force: true });

await build({
  entryPoints: { main: "src/main.ts", cli: "src/cli.ts", "svg-worker": "src/pipeline/svg-worker.ts" },
  outdir,
  bundle: true,
  splitting: true, // main and cli share one chunk set instead of two copies
  format: "esm",
  platform: "node",
  target: "node24",
  // Whitespace and syntax are minified; identifiers are not. Error.stack already reads the `.name` that
  // keepNames sets, but a CPU profile names a frame after the function's declared identifier, so with
  // mangling a profile reads `n` and only a symbolicated one gets the name back. esbuild still renames
  // top-level names that collide across modules (`parse` becomes `parse2`), so a frame may carry such a suffix.
  minifyWhitespace: true,
  minifySyntax: true,
  keepNames: true,
  sourcemap: "external",
  legalComments: "none",
  external,
  chunkNames: "chunks/[hash]",
  // CommonJS dependencies that call require() from inside the ESM bundle
  banner: { js: 'import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);' },
  logLevel: "warning",
});
console.log(`bundled to ${outdir}`);
