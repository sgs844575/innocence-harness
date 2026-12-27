import path from "node:path";
import { isPluginClientId } from "../../shared/pluginClientId";
import type { PluginDescriptor } from "../plugin-toggles-local";
import type { HostHmrWatcher } from "./hmrWatcher";

export interface ClientPluginWatchTarget {
  id: string;
  userPath: string;
  builtinPath: string;
}

export function clientPluginWatchTargets(
  descriptors: readonly Pick<PluginDescriptor, "id" | "client">[],
  userRoot: string,
  builtinRoot: string,
): ClientPluginWatchTarget[] {
  return descriptors
    .filter(({ id, client }) => client && isPluginClientId(id))
    .map((descriptor) => ({
      id: descriptor.id,
      userPath: path.join(userRoot, descriptor.id, "dist", "client.js"),
      builtinPath: path.join(builtinRoot, descriptor.id, "dist", "client.js"),
    }));
}

interface Watch {
  fromScan: boolean;
  stop?: () => Promise<void>;
}

/** 内置清单的双根监听随宿主存在。独立用户插件跟随每次成功的目录扫描增删。 */
export async function watchClientPluginTargets(
  descriptors: readonly Pick<PluginDescriptor, "id" | "client">[],
  userRoot: string,
  builtinRoot: string,
  watcher: HostHmrWatcher,
  onChange: (id: string) => Promise<void> | void,
  log: (level: "warn" | "error", msg: string, data?: unknown) => void = () => {},
) {
  const builtins = new Map(descriptors.map(({ id, client }) => [id, client === true]));
  const watches = new Map<string, Watch>();
  let pending = Promise.resolve();
  let disposed = false;

  const watch = async (id: string, scope: "user" | "builtin", file: string) => {
    const key = `${id}:${scope}`;
    if (disposed || watches.has(key)) return;
    const entry: Watch = { fromScan: !builtins.has(id) };
    watches.set(key, entry);
    try {
      entry.stop = await watcher.watchPath(key, file, async () => {
        if (disposed || watches.get(key) !== entry) return;
        try {
          await onChange(id);
        } catch (error) {
          log("error", "plugin client refresh failed; continuing", { id, scope, path: file, error: String(error) });
        }
      }, {
        watchParent: true,
        onError: () => { if (watches.get(key) === entry) watches.delete(key); },
      });
    } catch (error) {
      watches.delete(key);
      log("warn", "plugin client watcher setup failed; continuing", { id, scope, path: file, error: String(error) });
    }
  };
  const remove = async (key: string) => {
    const entry = watches.get(key);
    watches.delete(key);
    try { await entry?.stop?.(); }
    catch (error) { log("warn", "plugin client watcher cleanup failed", { key, error: String(error) }); }
  };

  for (const target of clientPluginWatchTargets(descriptors, userRoot, builtinRoot)) {
    await watch(target.id, "user", target.userPath);
    await watch(target.id, "builtin", target.builtinPath);
  }

  return {
    syncUsers(scanned: readonly Pick<PluginDescriptor, "id" | "client">[]) {
      if (disposed) return pending;
      const users = clientPluginWatchTargets(scanned, userRoot, builtinRoot)
        .filter(({ id }) => builtins.get(id) !== false);
      const wanted = new Set(users.map(({ id }) => `${id}:user`));
      pending = pending.then(async () => {
        if (disposed) return;
        for (const [key, entry] of watches) {
          if (entry.fromScan && !wanted.has(key)) await remove(key);
        }
        for (const target of users) await watch(target.id, "user", target.userPath);
      });
      return pending;
    },
    async dispose() {
      disposed = true;
      await pending;
      await Promise.all([...watches.keys()].map(remove));
    },
  };
}
