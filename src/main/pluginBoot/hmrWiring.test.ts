import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { clientPluginWatchTargets, watchClientPluginTargets } from "./compose";
import type { HostHmrWatcher } from "./hmrWatcher";

function fakeWatcher() {
  const registrations: Array<{ id: string; callback: () => Promise<void> }> = [];
  let disposed = false;
  const watcher: HostHmrWatcher = {
    async watchPath(id, _file, callback) {
      registrations.push({ id, callback });
      return async () => {};
    },
    async dispose() {
      disposed = true;
    },
  };
  return { watcher, registrations, wasDisposed: () => disposed };
}

describe("plugin boot HMR wiring", () => {
  it("监听启动失败可重试，关闭时等待未完成的注册并隔离迟到回调", async () => {
    let resolveWatch!: (stop: () => Promise<void>) => void;
    let ready!: () => void;
    const waiting = new Promise<() => Promise<void>>((resolve) => { resolveWatch = resolve; });
    const started = new Promise<void>((resolve) => { ready = resolve; });
    const close = vi.fn(async () => {});
    const change = vi.fn();
    const watchPath = vi.fn<HostHmrWatcher["watchPath"]>()
      .mockRejectedValueOnce(new Error("missing"))
      .mockImplementationOnce(() => { ready(); return waiting; });
    const watches = await watchClientPluginTargets([], "user", "builtin", { watchPath, dispose: async () => {} }, change);
    const client = { id: "notes", client: true, dependencies: [] };
    await watches.syncUsers([client]);
    const sync = watches.syncUsers([client]);
    await started;
    const dispose = watches.dispose();
    await watchPath.mock.calls[1]![2]();
    expect(change).not.toHaveBeenCalled();
    resolveWatch(close);
    await Promise.all([sync, dispose]);
    expect(close).toHaveBeenCalledOnce();
    await watches.syncUsers([client]);
    expect(watchPath).toHaveBeenCalledTimes(2);
  });

  it("内置客户端的用户覆盖目录在启动后出现时补上缺失的监听", async () => {
    const client = { id: "notes", client: true, dependencies: [] };
    const watchPath = vi.fn<HostHmrWatcher["watchPath"]>()
      .mockRejectedValueOnce(new Error("missing"))
      .mockResolvedValue(async () => {});
    const watches = await watchClientPluginTargets([client], "user", "builtin", { watchPath, dispose: async () => {} }, vi.fn());
    await watches.syncUsers([client]);
    await watches.syncUsers([client]);
    expect(watchPath.mock.calls.map(([id]) => id)).toEqual(["notes:user", "notes:builtin", "notes:user"]);
    await watches.dispose();
  });

  it("derives client entry watch targets from the dual plugin roots", () => {
    expect(clientPluginWatchTargets(
      [
        { id: "example", client: true },
        { id: "tools", client: false },
      ],
      "C:/test/user-plugins",
      "C:/test/builtin-plugins",
    )).toEqual([
      {
        id: "example",
        userPath: path.join("C:/test/user-plugins", "example", "dist", "client.js"),
        builtinPath: path.join("C:/test/builtin-plugins", "example", "dist", "client.js"),
      },
    ]);
  });

  it("registers existing user and builtin client targets and isolates refresh failures", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ic-hmr-wiring-"));
    try {
      const userPath = path.join(root, "user", "client", "dist");
      const builtinPath = path.join(root, "builtin", "client", "dist");
      await fs.mkdir(userPath, { recursive: true });
      await fs.mkdir(builtinPath, { recursive: true });
      await fs.writeFile(path.join(userPath, "client.js"), "user", "utf8");
      await fs.writeFile(path.join(builtinPath, "client.js"), "builtin", "utf8");
      const fake = fakeWatcher();
      const logs: string[] = [];
      const changes: string[] = [];
      await watchClientPluginTargets(
        [{ id: "client", client: true }],
        path.join(root, "user"),
        path.join(root, "builtin"),
        fake.watcher,
        async (id) => {
          changes.push(id);
          throw new Error("refresh failed");
        },
        (level, message) => logs.push(`${level}:${message}`),
      );
      expect(fake.registrations.map(({ id }) => id).sort()).toEqual(["client:builtin", "client:user"]);
      await Promise.all(fake.registrations.map(({ callback }) => callback()));
      expect(changes).toEqual(["client", "client"]);
      expect(logs).toHaveLength(2);
      await fake.watcher.dispose();
      expect(fake.wasDisposed()).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
