import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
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
