import fs from "node:fs/promises";
import { checkedFilePath } from "@innocenceharness/secure-storage-node";
import { readTurnReviewBytes } from "@innocenceharness/task-workspace";
import { defaultKeys, validateShortcuts, type ShortcutKeys } from "../shared/shortcuts";
import { appDataRoot } from "./appDataRoot";
import { writeSettingsAtomic } from "./writeSettingsAtomic";

const fileName = "shortcuts.json";

/** 键位仅影响界面。独立保存在当前数据根，避免布局偏好触发会话重建。 */
export function createShortcutSettings(getRoot = appDataRoot, command = process.platform === "darwin") {
  let effective: { root: string; keys: ShortcutKeys } | undefined;
  let retired: string | undefined;
  let queue: Promise<void> = Promise.resolve();
  function ordered<T>(action: () => Promise<T>): Promise<T> {
    const next = queue.then(action);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  function current() {
    return { ...(effective?.root === getRoot() ? effective.keys : defaultKeys) };
  }

  return {
    current,
    getShortcuts: () => ordered(async () => {
      const root = getRoot();
      if (effective?.root === root) return current();
      try {
        const bytes = await readTurnReviewBytes(root, fileName, 4096);
        if (bytes && root === getRoot()) {
          effective = { root, keys: validateShortcuts(JSON.parse(bytes.toString("utf8")), command) };
        }
      } catch { /* 缺失、损坏或不属于当前平台的组合均按默认键运行，保留原件。 */ }
      return current();
    }),
    async saveShortcuts(input: ShortcutKeys, valid: () => boolean = () => true) {
      const root = getRoot();
      const keys = validateShortcuts(input, command);
      const check = () => {
        if (!valid() || root !== getRoot() || root === retired) throw new Error("Shortcut settings unavailable");
      };
      return ordered(async () => {
        check();
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        const file = await checkedFilePath(root, fileName);
        const info = await fs.lstat(file).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
        if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Invalid shortcut file");
        await writeSettingsAtomic(file, JSON.stringify(keys), check);
        effective = { root, keys };
        return { ...keys };
      });
    },
    /** 避免复制到一半保存旧根。指针已切换时一直等到重启，不接受新的旧根写入。 */
    migrate<T extends { ok: boolean }>(transition: () => Promise<T>) {
      return ordered(async () => {
        const root = getRoot();
        const result = await transition();
        if (result.ok) retired = root;
        return result;
      });
    },
  };
}

export const shortcutSettings = createShortcutSettings();
