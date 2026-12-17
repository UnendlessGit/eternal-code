// Builds the app: the main process and preload with esbuild, the window with Vite.
import { build } from "esbuild";
import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build as viteBuild } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const common = { bundle: true, platform: "node", target: "node22", format: "cjs", sourcemap: true, logLevel: "warning" };

await Promise.all([
  build({ ...common, entryPoints: [join(root, "electron/main.ts")], outfile: join(root, "dist/main.cjs"), external: ["electron", "node-pty"], define: { "process.env.ETERNAL_APP_VERSION": JSON.stringify(pkg.version) } }),
  build({ ...common, entryPoints: [join(root, "electron/preload.ts")], outfile: join(root, "dist/preload.cjs"), external: ["electron"] }),
]);
await viteBuild({ configFile: join(root, "vite.config.ts"), root, logLevel: "warn" });

// npm may unpack node-pty's helper without its executable bit.
for (const dir of ["build/Release", `prebuilds/${process.platform}-${process.arch}`]) {
  for (const base of [join(root, "node_modules/node-pty"), join(root, "../../node_modules/node-pty")]) {
    const helper = join(base, dir, "spawn-helper");
    if (existsSync(helper) && (statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755);
  }
}
console.log("Built Eternal Code", pkg.version);
