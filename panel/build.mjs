import { copyFile } from "node:fs/promises";

// Task 1 shell build: panel has no imports yet. Replaced with esbuild bundling in Task 4.
await copyFile(new URL("./src/main.ts", import.meta.url), new URL("./main.js", import.meta.url));
console.log("build ok: panel/main.js");
