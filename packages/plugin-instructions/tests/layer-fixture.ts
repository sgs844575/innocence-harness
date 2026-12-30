import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, vi } from "vitest";

const temporary: string[] = [];
export async function tree() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "instruction-layers-"));
  temporary.push(base);
  const repo = path.join(base, "repo");
  const parent = path.join(repo, "project");
  const start = path.join(parent, "workspace");
  await fs.mkdir(start, { recursive: true });
  return { base, repo, parent, start };
}

export async function put(directory: string, content: string | Uint8Array, name = "AGENTS.md") {
  await fs.writeFile(path.join(directory, name), content, "utf8");
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporary.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});
