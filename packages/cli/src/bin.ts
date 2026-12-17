import { main } from "./cli";

const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  process.stderr.write(`Eternal Code needs Node.js 22 or newer; this is ${process.version}.\n`);
  process.exit(1);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
    // Don't wait on open handles (an idle keep-alive socket, a stray timer).
    setTimeout(() => process.exit(code), 1500).unref();
  },
  (error: unknown) => {
    process.stderr.write(`Eternal Code crashed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
  },
);
