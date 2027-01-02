// QA 独立验证（G-17 · 第二轮）：F-11 包侧真实拒绝——更新时 payload→target 与
// backup→target 两次 rename 都失败（保留备份）时，install 的拒绝消息必须恰为
// 稳定常量 PluginCatalogErrorReasons.updateNeedsRecovery，且不含任何路径分隔符或
// 备份目录片段。用 fakeGit + 受控 rename 失败到达真实拒绝路径（不跑真 git）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createCatalogService, recoverInterruptedUpdates, type CatalogService, type GitPort } from "../src/index";
import { PluginCatalogErrorReasons } from "../../../src/shared/pluginCatalogIpc";

const filesystem = vi.hoisted(() => ({ rename: vi.fn(), rm: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, rename: filesystem.rename, rm: filesystem.rm };
});

let root: string;
let repo: string;
let service: CatalogService;
const source = { url: "https://git.example.org/team/update-failure.git" };
const fakeGit = (): GitPort => ({ async checkout(_source, destination) { await cp(repo, destination, { recursive: true }); return "d".repeat(40); } });
const write = async (relative: string, value: unknown) => {
  const file = path.join(repo, relative); await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
};

const plugins = () => path.join(root, "plugins");
const start = () => createCatalogService({ getStateRoot: () => path.join(root, "state"), getPluginRoot: plugins, git: fakeGit() });
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "catalog-update-failure-"));
  repo = path.join(root, "repo"); await mkdir(repo);
  filesystem.rename.mockReset();
  filesystem.rename.mockImplementation(fs.rename.bind(fs));
  filesystem.rm.mockReset().mockImplementation(fs.rm.bind(fs));
  service = start();
});
afterEach(async () => {
  filesystem.rm.mockImplementation(fs.rm.bind(fs));
  await service.dispose();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("managed installation boundaries", () => {
  it.each(["wrong-source", "corrupt", "partial"])("rejects uninstall for a %s receipt without touching the directory", async (kind) => {
    await write("plugin.json", { name: "demo", version: "1.0.0" });
    await write("commands/review.md", "Review.");
    const first = await service.preview(source);
    await service.install(first.token);
    const target = path.join(plugins(), first.id);
    const file = path.join(target, ".installation.json");
    const row = JSON.parse(await fs.readFile(file, "utf8"));
    row.source.url = "https://git.example.org/team/other.git";
    const raw = kind === "corrupt" ? "{" : JSON.stringify(kind === "partial" ? { id: first.id, commit: row.commit } : row);
    await fs.writeFile(file, raw, "utf8");
    await expect(service.uninstall(first.id)).rejects.toThrow(PluginCatalogErrorReasons.notManaged);
    expect(await fs.readFile(path.join(target, "commands/review.md"), "utf8")).toBe("Review.");
    expect(await fs.readFile(file, "utf8")).toBe(raw);
  });

  it.each(["first operation", "dispose"])("finishes the startup sweep before %s", async (action) => {
    await service.dispose();
    const stale = path.join(root, "state", "staging", "fetch-stale");
    await mkdir(stale, { recursive: true });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    filesystem.rm.mockImplementation(async (dir: string, options: Parameters<typeof fs.rm>[1]) => {
      if (dir === stale) {
        started();
        await gate;
        order.push("sweep");
      }
      await fs.rm(dir, options);
    });
    service = start();
    const operation = action === "dispose" ? service.dispose() : expect(service.install("expired")).rejects.toThrow("Install preview expired");
    const finished = operation.then(() => { order.push(action); });
    await entered;
    release();
    await finished;
    expect(order).toEqual(["sweep", action]);
    await expect(fs.lstat(stale)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("recovering an interrupted replacement", () => {
  async function prepare() {
    await write("plugin.json", { name: "update-bundle", version: "1.0.0", skills: "skills" });
    await write("skills/review/SKILL.md", "---\nname: review\ndescription: Review\n---\nReview.");
    const first = await service.preview(source);
    await service.install(first.token);
    // 第二次安装（替换）：payload→target 与 backup→target 都失败。
    await write("plugin.json", { name: "update-bundle", version: "2.0.0", skills: "skills" });
    const second = await service.preview(source);
    return { first, second };
  }

  async function interrupt() {
    const { first, second } = await prepare();
    filesystem.rename.mockImplementation(async (from: string, to: string) => {
      const base = path.basename(String(to));
      // 放行 atomicJson 的临时回执 rename 与 target→backup；拒绝两次落入受管目录的 rename。
      if (base === first.id) throw Object.assign(new Error("simulated rename failure"), { code: "EPERM" });
      return fs.rename(from, to);
    });
    const message = await service.install(second.token).catch((error: Error) => error.message);
    expect(message).toBe(PluginCatalogErrorReasons.updateNeedsRecovery);
    expect(message).not.toMatch(/[/\\]/);
    expect(message).not.toMatch(/\.install-|backup|preserved at/i);
    const [stage] = await fs.readdir(plugins());
    return { first, second, stage: path.join(plugins(), stage), target: path.join(plugins(), first.id) };
  }

  it("rejects with a stable reason, blocks retries until recovery, then restores the previous copy on restart", async () => {
    const { first, second, target } = await interrupt();
    await expect(service.install(second.token)).rejects.toThrow(PluginCatalogErrorReasons.updateNeedsRecovery);
    await expect(service.preview(source)).rejects.toThrow(PluginCatalogErrorReasons.updateNeedsRecovery);
    await service.dispose();
    filesystem.rename.mockImplementation(fs.rename.bind(fs));
    service = start();
    expect((await service.snapshot()).installed).toMatchObject([{ id: first.id, version: "1.0.0", loadable: [{ invocation: "/review" }] }]);
    expect(JSON.parse(await fs.readFile(path.join(target, "plugin.json"), "utf8")).version).toBe("1.0.0");
    await recoverInterruptedUpdates(plugins());
    expect(await fs.readdir(plugins())).toEqual([first.id]);
    expect((await service.preview(source)).replacing).toBe(true);
    await service.uninstall(first.id);
    await recoverInterruptedUpdates(plugins());
    expect(await fs.readdir(plugins())).toEqual([]);
  });

  it("retries from the same service and supports a subsequent successful update", async () => {
    const { first } = await interrupt();
    filesystem.rename.mockImplementation(fs.rename.bind(fs));
    const next = await service.preview(source);
    expect(next.replacing).toBe(true);
    await service.install(next.token);
    expect((await service.snapshot()).installed).toMatchObject([{ id: first.id, version: "2.0.0" }]);
    expect(await fs.readdir(plugins())).toEqual([first.id]);
  });

  it("allows the startup scan to recover before the catalog is opened", async () => {
    const { target } = await interrupt();
    await service.dispose();
    filesystem.rename.mockImplementation(fs.rename.bind(fs));
    await Promise.all([recoverInterruptedUpdates(plugins()), recoverInterruptedUpdates(plugins())]);
    expect(await fs.readdir(plugins())).toEqual([path.basename(target)]);
    expect(JSON.parse(await fs.readFile(path.join(target, "plugin.json"), "utf8")).version).toBe("1.0.0");
  });

  it("does not mistake a live update for a crash", async () => {
    const { first, second } = await prepare();
    let scan: Promise<void> | undefined;
    filesystem.rename.mockImplementation(async (from: string, to: string) => {
      await fs.rename(from, to);
      if (path.basename(to) === "backup") scan = recoverInterruptedUpdates(plugins());
    });
    await service.install(second.token);
    expect(scan).toBeDefined();
    await scan;
    expect(await fs.readdir(plugins())).toEqual([first.id]);
    expect((await service.snapshot()).installed).toMatchObject([{ id: first.id, version: "2.0.0" }]);
  });

  it("never overwrites another directory or recovers an unverified copy", async () => {
    const { stage, target } = await interrupt();
    filesystem.rename.mockImplementation(fs.rename.bind(fs));
    await fs.mkdir(target);
    await recoverInterruptedUpdates(plugins());
    expect(await fs.readdir(target)).toEqual([]);
    await fs.rmdir(target);
    const backup = path.join(stage, "backup");
    await fs.writeFile(path.join(backup, ".installation.json"), "{}", "utf8");
    await recoverInterruptedUpdates(plugins());
    expect(await fs.readdir(plugins())).toEqual([path.basename(stage)]);
    expect(await fs.readdir(backup)).toContain("plugin.json");
  });

  it("ignores links, missing transaction evidence and unrelated directories", async () => {
    const { stage, target } = await interrupt();
    filesystem.rename.mockImplementation(fs.rename.bind(fs));
    const original = path.join(root, "other");
    await fs.rename(path.join(stage, "backup"), original);
    await fs.symlink(original, path.join(stage, "backup"), "junction");
    await recoverInterruptedUpdates(plugins());
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.lstat(path.join(stage, "backup"))).isSymbolicLink()).toBe(true);
    await fs.unlink(path.join(stage, "backup"));
    await fs.rename(original, path.join(stage, "backup"));
    await fs.unlink(path.join(stage, "update.json"));
    await recoverInterruptedUpdates(plugins());
    expect(await fs.readdir(plugins())).toEqual([path.basename(stage)]);
    expect(await fs.readdir(path.join(stage, "backup"))).toContain("plugin.json");
  });

  it("reports an intact installation only after rollback succeeds", async () => {
    const { first, second } = await prepare();
    filesystem.rename.mockImplementation(async (from: string, to: string) => {
      if (path.basename(from) === "payload") throw new Error("replacement failed");
      return fs.rename(from, to);
    });
    await expect(service.install(second.token)).rejects.toThrow(PluginCatalogErrorReasons.updatePreserved);
    expect(await fs.readdir(plugins())).toEqual([first.id]);
    expect((await service.snapshot()).installed).toMatchObject([{ id: first.id, version: "1.0.0" }]);
  });

  it("does not turn a committed replacement into an update failure when cleanup fails", async () => {
    const { first, second } = await prepare();
    filesystem.rm.mockImplementation(async (dir: string, options: Parameters<typeof fs.rm>[1]) => {
      if (path.basename(dir).startsWith(".install-") || path.basename(dir).startsWith("fetch-")) throw new Error("cleanup failed");
      return fs.rm(dir, options);
    });
    await service.install(second.token);
    filesystem.rm.mockImplementation(fs.rm.bind(fs));
    await recoverInterruptedUpdates(plugins());
    expect((await service.snapshot()).installed).toMatchObject([{ id: first.id, version: "2.0.0" }]);
    await service.uninstall(first.id);
    await recoverInterruptedUpdates(plugins());
    expect((await service.snapshot()).installed).toEqual([]);
  });
});
