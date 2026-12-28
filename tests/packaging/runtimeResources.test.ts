import { afterEach, describe, expect, it } from "vitest";
import { createPackage } from "@electron/asar";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { verifyRuntimeResources } from "../../scripts/packaging/verifyRuntimeResources.ts";

const roots: string[] = [];
const modules = "node_modules/@innocenceharness";
const app = {
  "package.json": JSON.stringify({ main: ".vite/build/main.js" }),
  ".vite/build/main.js": "startMainProcess()",
  ".vite/build/preload.js": "registerBridge()",
  ".vite/build/computerActivityPreload.js": "registerActivity()",
  ".vite/build/smoke.js": "runSmoke()",
  ".vite/renderer/index.html": '<div id="root"></div><script type="module" src="./assets/app.js"></script>'
    + '<link rel="stylesheet" href="./assets/app.css"><link rel="modulepreload" href="./assets/common.js">',
  ".vite/renderer/assets/app.js": "startRenderer()",
  ".vite/renderer/assets/common.js": "shared()",
  ".vite/renderer/assets/app.css": "body{}",
};
const client = { id: "panel", title: "Panel", dependencies: [], client: true, toggleable: true };
const core = { id: "editor", title: "Editor", dependencies: ["panel"], client: false, core: true, toggleable: false };

async function put(root: string, name: string, body: string) {
  const file = path.join(root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, body, "utf8");
}

async function fixture(overrides: Partial<Record<keyof typeof app, string | null>> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "runtime-verification-"));
  roots.push(root);
  const staged = path.join(root, "staged");
  const packaged = path.join(root, "packaged");
  const source = path.join(root, "source");
  for (const [name, contents] of Object.entries({ ...app, ...overrides })) {
    if (contents !== null) await put(source, name, contents);
  }
  await put(source, ".vite/renderer/assets/lazy.js", "later()");
  await put(staged, "plugins/manifest.json", JSON.stringify({ plugins: [core, client] }));
  for (const folder of ["plugins/editor", "plugins/panel", "plugins/service", `${modules}/kernel`, `${modules}/runtime`]) {
    await put(staged, `${folder}/package.json`, JSON.stringify({
      name: `@innocenceharness/${path.basename(folder)}`, type: "module", main: "./dist/index.js",
      exports: { ".": "./dist/index.js", "./package.json": "./package.json" },
    }));
    await put(staged, `${folder}/dist/index.js`, "export {}");
  }
  await put(staged, "plugins/panel/dist/client.js", "render()");
  await put(staged, "plugins/service/dist/nested/config.json", "{}");
  await put(staged, `${modules}/runtime/dist/shared.js`, "body()");
  await put(staged, "node_modules/@sample/library/.gitkeep", "");
  await put(staged, "node_modules/@sample/library/.data/模块 (1).js", "extra()");
  await put(staged, "node_modules/external/index.js", "other()");
  await fs.cp(staged, packaged, { recursive: true });
  const archive = path.join(packaged, "app.asar");
  await createPackage(source, archive);
  const bundles = path.join(source, ".vite");
  return { staged, packaged, archive, bundles, verify: () => verifyRuntimeResources(staged, packaged, bundles) };
}

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe("发布资源校验", () => {
  it("覆盖清单以外的服务插件和嵌套文件，可在同一产物上反复只读核验", async () => {
    const { verify, bundles } = await fixture();
    await put(bundles, "deps/cache.js", "development()");
    const result = { plugins: 3, clients: 1, libraries: 2, files: 14, externalFiles: 3, bundles: 9 };
    expect(verify()).toEqual(result);
    expect(verify()).toEqual(result);
  });

  it.each(["missing", "changed", "extra", "empty"])("外部运行依赖的文件集合及内容必须一致 %s", async (kind) => {
    const { verify, packaged } = await fixture();
    if (kind === "missing") await fs.unlink(path.join(packaged, "node_modules/external/index.js"));
    if (kind === "empty") await fs.unlink(path.join(packaged, "node_modules/@sample/library/.gitkeep"));
    if (kind === "changed") await put(packaged, "node_modules/@sample/library/.data/模块 (1).js", "other()");
    if (kind === "extra") await put(packaged, "node_modules/external/old.js", "");
    expect(verify).toThrow();
  });

  it.each(["missing", "extra", "changed"])("校验页面未直接引用的异步脚本 %s", async (kind) => {
    const { verify, bundles } = await fixture();
    const lazy = "renderer/assets/lazy.js";
    if (kind === "missing") await put(bundles, "renderer/assets/another.js", "extra()");
    if (kind === "extra") await fs.unlink(path.join(bundles, lazy));
    if (kind === "changed") await put(bundles, lazy, "other()");
    expect(verify).toThrow();
  });

  it("归档资源不能跟随保留构建目录中的链接", async () => {
    const { verify, bundles } = await fixture();
    const renderer = path.join(bundles, "renderer");
    const target = path.join(bundles, "alternate");
    await fs.rename(renderer, target);
    await fs.symlink(target, renderer, "junction");
    expect(verify).toThrow();
  });

  it("客户端产物必须在内置清单声明", async () => {
    const { verify, staged, packaged } = await fixture();
    for (const dir of [staged, packaged]) await put(dir, "plugins/service/dist/client.js", "render()");
    expect(verify).toThrow();
  });

  it.each(Object.keys(app) as Array<keyof typeof app>)("归档必须含有入口或页面实际引用的资源 %s", async (name) => {
    const { verify } = await fixture({ [name]: null });
    expect(verify).toThrow();
  });

  it.each([
    { "package.json": JSON.stringify({ main: ".vite/build/smoke.js" }) },
    { ".vite/build/preload.js": "" },
    { ".vite/renderer/index.html": "<div></div>" },
    { ".vite/renderer/index.html": app[".vite/renderer/index.html"].replace("./assets/app.js", "../assets/app.js") },
  ])("拒绝错误入口、空文件或越界资源 %#", async (overrides) => {
    const { verify } = await fixture(overrides);
    expect(verify).toThrow();
  });

  it("已有归档头不代表文件完整，同一进程复查能发现正文被等长改写或截断", async () => {
    const { archive, verify } = await fixture();
    verify();
    const bytes = await fs.readFile(archive);
    const offset = bytes.indexOf(app[".vite/build/main.js"]);
    expect(offset).toBeGreaterThan(0);
    bytes[offset] = 0;
    await fs.writeFile(archive, bytes);
    expect(verify).toThrow();
    await fs.truncate(archive, 0);
    expect(verify).toThrow();
  });

  it.each([
    "plugins/manifest.json", "plugins/editor/package.json", "plugins/editor/dist/index.js",
    "plugins/panel/dist/client.js", "plugins/service/dist/nested/config.json",
    `${modules}/kernel/package.json`, `${modules}/runtime/dist/shared.js`,
  ])("等长内容变化也失败 %s", async (name) => {
    const { verify, packaged } = await fixture();
    const file = path.join(packaged, name);
    const bytes = await fs.readFile(file);
    bytes[0] = bytes[0]! ^ 1;
    await fs.writeFile(file, bytes);
    expect(verify).toThrow();
  });

  it.each(["missing", "renamed", "extra"])("识别遗漏、同数量改名和残留文件 %s", async (kind) => {
    const { verify, packaged } = await fixture();
    const target = path.join(packaged, modules, "runtime/dist/shared.js");
    if (kind === "missing") await fs.unlink(target);
    if (kind === "renamed") await fs.rename(target, target + ".old");
    if (kind === "extra") await fs.writeFile(target + ".old", "unused", "utf8");
    expect(verify).toThrow();
  });

  it.each([
    [], [client, client], [core], [{ ...client, id: "../editor" }], [{ ...client, id: "D:panel" }],
    [{ ...client, client: false }], [{ ...client, id: "editor" }], [{ ...client, client: "true" }],
  ])("即使两边相同也拒绝损坏清单 %#", async (...plugins) => {
    const { verify, staged, packaged } = await fixture();
    for (const dir of [staged, packaged]) await put(dir, "plugins/manifest.json", JSON.stringify({ plugins }));
    expect(verify).toThrow();
  });

  it.each(["plugins/panel/dist/client.js", "plugins/service/dist/index.js", `${modules}/kernel/dist/index.js`])(
    "暂存源与成品同时缺少必要文件也失败 %s", async (name) => {
      const { verify, staged, packaged } = await fixture();
      for (const dir of [staged, packaged]) await fs.unlink(path.join(dir, name));
      expect(verify).toThrow();
    },
  );

  it("目录链接不能冒充直接复制的运行库", async () => {
    const { verify, staged, packaged } = await fixture();
    const directory = path.join(packaged, modules, "runtime");
    await fs.rename(directory, path.join(packaged, "moved"));
    await fs.symlink(path.join(staged, modules, "runtime"), directory, "junction");
    expect(verify).toThrow();
  });
});
