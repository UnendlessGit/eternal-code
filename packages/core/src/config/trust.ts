import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../tools/fs-utils";
import { eternalHome } from "./settings";

/**
 * Projects you trust. A project's shared settings (.eternal/settings.json, committed with the code) can
 * add allow rules and hooks, which run commands on your computer; they only apply once you trust it.
 */
const trustFile = () => path.join(eternalHome(), "projects.json");

type TrustFile = Record<string, { trusted?: boolean }>;

async function read(): Promise<TrustFile> {
  try {
    const data = JSON.parse(await fs.readFile(trustFile(), "utf8")) as unknown;
    return data && typeof data === "object" ? (data as TrustFile) : {};
  } catch {
    return {};
  }
}

export async function isProjectTrusted(cwd: string): Promise<boolean> {
  return (await read())[path.resolve(cwd)]?.trusted === true;
}

export async function setProjectTrusted(cwd: string, trusted: boolean): Promise<void> {
  const data = await read();
  data[path.resolve(cwd)] = { ...data[path.resolve(cwd)], trusted };
  await fs.mkdir(eternalHome(), { recursive: true });
  await writeFileAtomic(trustFile(), JSON.stringify(data, null, 2) + "\n");
}
