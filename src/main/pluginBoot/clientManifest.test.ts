import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@innocenceharness/harness-electron";
import { stagingBootPaths } from "../staging-paths";
import { createSessionComposition } from "./sessionComposition";
import { scanUserPlugins } from "./userPluginScan";

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "plugin-ui-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fixture(name: string, files: string[], metadata: object = {}) {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "dist"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name }), "utf8");
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id: name, client: true, title: "Notes", ...metadata }), "utf8");
  for (const file of files) writeFileSync(path.join(dir, "dist", file), "export default () => {};", "utf8");
}

it("用户清单须匹配目录名、明确声明客户端且含可用入口", async () => {
  fixture("notes", ["client.js"]);
  fixture("both", ["client.js", "index.js"]);
  fixture("missing", []);
  fixture("other", ["client.js"], { id: "notes" });
  fixture("off", ["client.js"], { client: false });
  const { descriptors } = await scanUserPlugins(root);
  expect(descriptors.filter((item) => item.client).map((item) => item.id).sort()).toEqual(["both", "notes"]);
  expect(descriptors.find((item) => item.id === "notes")?.title).toBe("Notes");
});

it.skipIf(!existsSync(stagingBootPaths().kernelPath))("纯界面插件进入清单但不作为会话模块装载，混合插件仍然挂载", async () => {
  fixture("notes", ["client.js"]);
  fixture("both", ["client.js", "index.js"]);
  const host = createSessionComposition({
    resolvePaths: stagingBootPaths,
    getWorkspaceRoot: () => undefined,
    getUserPluginRoot: () => root,
    enableHmrWatcher: false,
    log: () => {},
  });
  try {
    const items = await host.pluginInventory({ workspaceRoot: root });
    expect(items.find((item) => item.id === "notes")).toMatchObject({ client: true, state: "active" });
    const names = (await host.composePlugins(root)).map((plugin) => plugin.name);
    expect(names).not.toContain("notes");
    expect(names).toContain("both");
  } finally {
    await host.disposePluginBoot();
  }
});

it.skipIf(!existsSync(stagingBootPaths().kernelPath))("开发时按扫描结果增删独立用户插件的监听，重复读取不重建监听", async () => {
  const changes = vi.fn();
  let userRoot = root;
  const watches: Array<{ id: string; file: string; change: () => Promise<void>; close: ReturnType<typeof vi.fn> }> = [];
  const dispose = vi.fn(async () => {});
  const host = createSessionComposition({
    resolvePaths: stagingBootPaths, getWorkspaceRoot: () => undefined, getUserPluginRoot: () => userRoot,
    enableHmrWatcher: true, onPluginClientChange: changes, log: () => {},
    createHmrWatcher: () => ({
      watchPath: async (id, file, change) => {
        const close = vi.fn(async () => {});
        watches.push({ id, file, change, close });
        return close;
      },
      dispose,
    }),
  });
  try {
    await host.pluginInventory({});
    fixture("standalone", ["client.js"]);
    await Promise.all([host.pluginInventory({}), host.pluginInventory({})]);
    const standalone = watches.filter(({ id }) => id === "standalone:user");
    expect(standalone).toHaveLength(1);
    expect(standalone[0]!.file).toBe(path.join(root, "standalone", "dist", "client.js"));
    await standalone[0]!.change();
    expect(changes).toHaveBeenCalledExactlyOnceWith("standalone");
    rmSync(standalone[0]!.file);
    const missing = await host.pluginInventory({});
    expect(missing.find(({ id }) => id === "standalone")?.client).toBeFalsy();
    expect((await host.composePlugins(root)).some(({ name }) => name === "standalone")).toBe(false);
    expect(standalone[0]!.close).not.toHaveBeenCalled();
    fixture("standalone", ["client.js"]);
    const rebuilt = await host.pluginInventory({});
    expect(rebuilt.find(({ id }) => id === "standalone")?.client).toBe(true);
    expect(watches.filter(({ id }) => id === "standalone:user")).toHaveLength(1);
    userRoot = path.join(root, "standalone", "package.json");
    expect(await host.bundleLanguageServers("")).toEqual([]);
    await expect(host.pluginInventory({})).rejects.toThrow();
    expect(standalone[0]!.close).not.toHaveBeenCalled();
    userRoot = root;
    rmSync(path.join(root, "standalone"), { recursive: true });
    await host.pluginInventory({});
    expect(standalone[0]!.close).toHaveBeenCalledOnce();
    await standalone[0]!.change();
    expect(changes).toHaveBeenCalledOnce();
    fixture("second", ["client.js", "index.js"]);
    fixture("revoked", ["client.js"]);
    await host.pluginInventory({});
    fixture("revoked", ["client.js"], { client: false });
    await host.pluginInventory({});
    expect(watches.find(({ id }) => id === "revoked:user")?.close).toHaveBeenCalledOnce();
  } finally {
    await host.disposePluginBoot();
  }
  expect(watches.find(({ id }) => id === "second:user")?.close).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
});

it.skipIf(!existsSync(stagingBootPaths().kernelPath))("后到的旧扫描不会覆盖当前监听", async () => {
  const watched = new Set<string>();
  const host = createSessionComposition({
    resolvePaths: stagingBootPaths, getWorkspaceRoot: () => undefined, getUserPluginRoot: () => root,
    enableHmrWatcher: true, log: () => {},
    createHmrWatcher: () => ({
      watchPath: async (id) => {
        watched.add(id);
        return async () => { watched.delete(id); };
      },
      dispose: async () => {},
    }),
  });
  let resume!: () => void;
  let notify!: () => void;
  const slow = new Promise<void>((resolve) => { resume = resolve; });
  const scanned = new Promise<void>((resolve) => { notify = resolve; });
  try {
    const boot = await host.ensureBoot();
    const project = boot.pluginInventory.bind(boot);
    vi.spyOn(boot, "pluginInventory").mockImplementationOnce(async (input) => {
      notify();
      await slow;
      return project(input);
    });
    const earlier = host.pluginInventory({});
    await scanned;
    fixture("recent", ["client.js"]);
    await host.pluginInventory({});
    resume();
    await earlier;
    expect(watched.has("recent:user")).toBe(true);
  } finally {
    resume();
    await host.disposePluginBoot();
  }
  expect(watched.size).toBe(0);
});

it.skipIf(!existsSync(stagingBootPaths().kernelPath))("清单读取失败时不把暂时不可读的插件根目录报告成空清单", async () => {
  const host = createSessionComposition({
    resolvePaths: stagingBootPaths, getWorkspaceRoot: () => undefined,
    getUserPluginRoot: () => path.join(root, "plugins"), enableHmrWatcher: false, log: () => {},
  });
  try {
    await expect(host.pluginInventory({})).resolves.toBeInstanceOf(Array);
    writeFileSync(path.join(root, "plugins"), "unavailable", "utf8");
    await expect(host.pluginInventory({})).rejects.toThrow();
    const skills = await host.skillCatalog(root, { ...DEFAULT_SETTINGS, computerEnabled: true });
    expect(skills.length).toBeGreaterThan(0);
    expect(skills.some(({ name }) => name === "computer-control")).toBe(false);
    rmSync(path.join(root, "plugins"));
    await expect(host.pluginInventory({})).resolves.toBeInstanceOf(Array);
  } finally {
    await host.disposePluginBoot();
  }
});
