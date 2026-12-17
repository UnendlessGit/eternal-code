#!/usr/bin/env node
import { readFileSync } from "node:fs";

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const arg = process.argv[2];

if (arg === "--version" || arg === "-v") {
  console.log(version);
} else {
  console.log(`Eternal Code ${version}
An open-source, everything-in-one coding harness.

This is an early preview: the harness itself is still being built.
Follow along at https://github.com/UnendlessGit/eternal-code

Usage:
  eternal-code            Show this message
  eternal-code --version  Print the version`);
}
