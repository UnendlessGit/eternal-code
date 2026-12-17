import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

export default defineConfig({
  entry: { cli: "src/bin.ts" },
  format: ["esm"],
  platform: "node",
  target: "node22",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  // The engine is bundled in; its own dependencies install from npm.
  noExternal: [/^@eternal-code\//],
  banner: { js: "#!/usr/bin/env node" },
  define: { __ETERNAL_VERSION__: JSON.stringify(pkg.version) },
});
