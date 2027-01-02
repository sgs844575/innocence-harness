import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultKeys } from "../shared/shortcuts";
import { createShortcutSettings } from "./shortcutSettings";
import { APP_DATA_ENTRIES, migrateAppData } from "./userDataRoot";

const custom = { ...defaultKeys, newTask: "Mod+Alt+N", terminal: "Alt+T", pending: "Mod+Shift+J" };
let data: string;
let root: string;
let file: string;
const create = () => createShortcutSettings(() => root, false);

beforeEach(async () => {
  data = await fs.mkdtemp(path.join(os.tmpdir(), "shortcut-settings-"));
  root = path.join(data, "first");
  file = path.join(root, "shortcuts.json");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(data, { recursive: true, force: true });
});

describe("键位配置保存", () => {
  it("惰性定位存储根，缺失时只读默认值，重启和数据根迁移后仍能读取整组设置", async () => {
    const resolve = vi.fn(() => root);
    const store = createShortcutSettings(resolve, false);
    expect(resolve).not.toHaveBeenCalled();
    expect(await store.getShortcuts()).toEqual(defaultKeys);
    expect(await fs.readdir(data)).toEqual([]);
    expect(await store.saveShortcuts(custom)).toEqual(custom);
    expect(await fs.readdir(root)).toEqual(["shortcuts.json"]);
    expect((await create().getShortcuts())).toEqual(custom);
    expect(APP_DATA_ENTRIES).toContain("shortcuts.json");
    const previous = root;
    root = path.join(data, "second");
    expect(store.current()).toEqual(defaultKeys);
    expect(migrateAppData(previous, root)).toContain("migrated shortcuts.json");
    expect(await store.getShortcuts()).toEqual(custom);
    await store.saveShortcuts(defaultKeys);
    expect(await create().getShortcuts()).toEqual(defaultKeys);
  });

  it("拒绝无效组合、冲突、未知动作与固定项改写，坏配置按默认值运行且不覆盖原件", async () => {
    const store = create();
    await fs.mkdir(root);
    await fs.writeFile(file, "{", "utf8");
    expect(await store.getShortcuts()).toEqual(defaultKeys);
    for (const patch of [{ search: "Mod+N" }, { openFolder: "" }, { unknown: "Mod+B" }, { pending: "Auto" }]) {
      await expect(store.saveShortcuts({ ...defaultKeys, ...patch })).rejects.toThrow();
    }
    expect(await fs.readFile(file, "utf8")).toBe("{");
    await store.saveShortcuts(custom);
    await expect(createShortcutSettings(() => root, true).saveShortcuts({ ...custom, branch: "Mod+Q" })).rejects.toThrow();
    expect(await create().getShortcuts()).toEqual(custom);
  });

  it("失败后保留原始配置与菜单，后续保存串行按调用顺序生效", async () => {
    const store = create();
    await store.saveShortcuts(custom);
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("unavailable"));
    await expect(store.saveShortcuts(defaultKeys)).rejects.toThrow();
    expect(store.current()).toEqual(custom);
    expect(await create().getShortcuts()).toEqual(custom);
    expect(await fs.readdir(root)).toEqual(["shortcuts.json"]);
    const newer = { ...custom, search: "Mod+Shift+P" };
    await Promise.all([store.saveShortcuts(defaultKeys), store.saveShortcuts(newer)]);
    expect(await create().getShortcuts()).toEqual(newer);
    expect(store.current()).toEqual(newer);
  });

  it("拒绝读取或替换链接到其他文件的配置", async () => {
    await fs.mkdir(root);
    const other = path.join(data, "other");
    const original = JSON.stringify(custom);
    await fs.writeFile(other, original, "utf8");
    await fs.link(other, file);
    const store = create();
    expect(await store.getShortcuts()).toEqual(defaultKeys);
    await expect(store.saveShortcuts(defaultKeys)).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toEqual(original);
    expect(await fs.readFile(other, "utf8")).toEqual(original);
  });

  it("迁移等待前面的写入，失败可重试，成功后拒绝再写即将停用的旧根", async () => {
    const store = create();
    const writing = store.saveShortcuts(custom);
    const moving = store.migrate(async () => {
      expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual(custom);
      return { ok: false };
    });
    await Promise.all([writing, moving]);
    await store.saveShortcuts(defaultKeys);
    await store.migrate(async () => ({ ok: true }));
    await expect(store.saveShortcuts(custom)).rejects.toThrow();
    expect(await create().getShortcuts()).toEqual(defaultKeys);
  });
});
