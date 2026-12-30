import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, vi } from "vitest";
import { createExecutionScope, type ToolContext } from "@innocenceharness/harness-tools";
import { resetEngineProbes, setProcessRunnerForTests } from "../src/search-engines";

const temporary: string[] = [];

export async function fixture() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "fs-approval-"));
  temporary.push(base);
  const root = path.join(base, "工程 (one) 'test'");
  const outside = path.join(base, "other");
  const folder = path.join(root, "src");
  await fs.mkdir(folder, { recursive: true });
  await fs.mkdir(outside);
  const ctx = (name: string, workspaceRoot = root): ToolContext => ({
    workspaceRoot, log() {}, signal: new AbortController().signal,
    scope: createExecutionScope(name, undefined, { sessionId: "one", routeId: "main" }),
  });
  return { root, outside, folder, ctx };
}

afterEach(async () => {
  resetEngineProbes();
  setProcessRunnerForTests(undefined);
  vi.restoreAllMocks();
  await Promise.all(temporary.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});
