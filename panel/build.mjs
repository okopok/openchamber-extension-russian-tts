import { build } from "esbuild";

await build({
  bundle: true,
  logLevel: "info",
  minify: false,
  sourcemap: false,
  entryPoints: ["panel/src/main.ts"],
  outfile: "panel/main.js",
  format: "iife",
  platform: "browser",
  target: "chrome120",
});

console.log("build ok: panel/main.js");
