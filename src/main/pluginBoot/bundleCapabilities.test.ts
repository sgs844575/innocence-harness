import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { applyBundleServers, bundleServerName, collectBundleAgents } from "./bundleCapabilities";
import { configuredSubagentPlugin } from "./subagentConfiguration";
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "bundle-host-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
it("injects namespaced servers through the supplied runtime and preserves the desktop access gate", async () => {
  await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ desktop: { command: "node", args: ["${PLUGIN_ROOT}/server.mjs"] } }), "utf8");
  const apply = vi.fn();
  const createServers = vi.fn(() => ({ name: "fixture", apply }));
  const ctx = {} as never;
  await applyBundleServers(ctx, "one", root, {}, { getDataRoot: () => path.join(root, "data"), createServers }, vi.fn());
  expect(createServers).toHaveBeenCalledWith({ [bundleServerName("one", "desktop")]: expect.objectContaining({ command: "node", capability: "computer", cwd: root }) });
  expect(apply).toHaveBeenCalledWith(ctx);
  expect(bundleServerName("one", "desktop")).not.toBe(bundleServerName("two", "desktop"));
});
it("namespaces agent ids and server references and supplies them to the staged subagent factory", async () => {
  await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ lookup: { command: "node" } }), "utf8");
  await mkdir(path.join(root, "agents"));
  await writeFile(path.join(root, "agents/review.md"), "---\nname: review\ndescription: Review files\ntools: Read, mcp__lookup__find\n---\nReview the files.", "utf8");
  const agents = await collectBundleAgents([{ id: "one", dir: root }, { id: "two", dir: root }], vi.fn());
  expect(agents.map((agent) => agent.id)).toEqual(["bundle:one:review", "bundle:two:review"]);
  expect(agents[0].tools).toEqual(["Read", `mcp__${bundleServerName("one", "lookup")}__find`]);
  const apply = vi.fn();
  const createScoped = vi.fn(async () => ({ name: "fixture", apply }));
  await configuredSubagentPlugin(async () => ({ createScoped }), () => root, "", agents).apply({} as never);
  expect(createScoped).toHaveBeenCalledWith(root, undefined, agents);
  expect(await collectBundleAgents([], vi.fn())).toEqual([]);
});

it.each([true, "false", 0])("插件自有服务停用或覆盖值无效时，子代理不能改用同名外部服务 %s", async disabled => {
  const { bundleManifests } = await import("@innocenceharness/harness-plugin-catalog");
  const file = path.join(root, bundleManifests[0]);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ name: "notes", mcpServers: {
    lookup: { disabled, command: "unused" }, unavailable: { command: "" },
  } }), "utf8");
  await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ lookup: { command: "run" } }), "utf8");
  await mkdir(path.join(root, "agents"));
  await writeFile(path.join(root, "agents/review.md"), [
    "---", "name: review", "description: Review files",
    "tools: Read, mcp__lookup__find, mcp__external__list, mcp__unavailable__check",
    "disallowedTools: mcp__lookup__delete", "---", "Review the files.",
  ].join("\n"), "utf8");
  const [agent] = await collectBundleAgents([{ id: "one", dir: root }], vi.fn());
  expect(agent.tools).toEqual(["Read", "mcp__" + bundleServerName("one", "lookup") + "__find",
    "mcp__external__list", "mcp__" + bundleServerName("one", "unavailable") + "__check"]);
  expect(agent.disallowedTools).toEqual(["mcp__" + bundleServerName("one", "lookup") + "__delete"]);
  const createServers = vi.fn();
  const observed = vi.fn();
  await applyBundleServers({} as never, "one", root, JSON.parse(await readFile(file, "utf8")),
    { getDataRoot: () => root, createServers, observeServers: observed }, vi.fn());
  expect(createServers).not.toHaveBeenCalled();
  expect(observed).toHaveBeenCalledWith({ servers: {}, declared: ["lookup", "unavailable"] });
});
