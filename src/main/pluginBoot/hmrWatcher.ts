import fs, { type FSWatcher } from "node:fs";
import path from "node:path";

export interface HostHmrWatcherOptions {
  debounceMs?: number;
  fsWatch?: typeof fs.watch;
  log?: (level: "warn" | "error", message: string, data?: unknown) => void;
}

interface WatchOptions {
  watchParent?: boolean;
  onError?: () => void;
}
export interface HostHmrWatcher {
  watchPath(id: string, fileOrDirectory: string, restart: () => Promise<void>, options?: WatchOptions): Promise<() => Promise<void>>;
  dispose(): Promise<void>;
}

interface Registration {
  readonly id: string;
  readonly fileOrDirectory: string;
  readonly restart: () => Promise<void>;
  readonly watcher: FSWatcher;
  timer?: ReturnType<typeof setTimeout>;
  restartPromise?: Promise<void>;
  pending: boolean;
  disposed: boolean;
}

export function createHostHmrWatcher(options: HostHmrWatcherOptions = {}): HostHmrWatcher {
  const debounceMs = Math.max(0, options.debounceMs ?? 50);
  const fsWatch = options.fsWatch ?? fs.watch;
  const log = options.log ?? (() => {});
  const registrations = new Map<string, Registration>();
  const replacementQueues = new Map<string, Promise<void>>();
  const pendingDisposals = new Set<Promise<void>>();
  let disposed = false;

  const logWatcherError = (registration: Pick<Registration, "id" | "fileOrDirectory">, error: unknown): void => {
    log("error", `HMR watcher failed for "${registration.id}"`, {
      id: registration.id,
      path: registration.fileOrDirectory,
      error,
    });
  };

  const disposeRegistration = async (registration: Registration): Promise<void> => {
    if (registration.disposed) return;
    registration.disposed = true;
    if (registration.timer !== undefined) {
      clearTimeout(registration.timer);
      registration.timer = undefined;
    }
    if (registrations.get(registration.id) === registration) {
      registrations.delete(registration.id);
    }
    registration.watcher.close();
    await registration.restartPromise;
  };

  const runRestart = async (registration: Registration): Promise<void> => {
    if (registration.disposed) return;
    if (registration.restartPromise) {
      registration.pending = true;
      return;
    }
    let current!: Promise<void>;
    current = Promise.resolve()
      .then(() => registration.restart())
      .catch((error: unknown) => {
        log("error", `HMR restart failed for "${registration.id}"`, {
          id: registration.id,
          path: registration.fileOrDirectory,
          error,
        });
      })
      .finally(() => {
        if (registration.restartPromise === current) registration.restartPromise = undefined;
        if (registration.pending && !registration.disposed) {
          registration.pending = false;
          scheduleRestart(registration);
        }
      });
    registration.restartPromise = current;
    await current;
  };

  const scheduleRestart = (registration: Registration): void => {
    if (registration.disposed) return;
    if (registration.timer !== undefined) clearTimeout(registration.timer);
    registration.timer = setTimeout(() => {
      registration.timer = undefined;
      void runRestart(registration);
    }, debounceMs);
  };

  const watchPath = (
    id: string,
    fileOrDirectory: string,
    restart: () => Promise<void>,
    options?: WatchOptions,
  ): Promise<() => Promise<void>> => {
    if (disposed) return Promise.reject(new Error("host HMR watcher is disposed"));
    if (!id || !fileOrDirectory) {
      return Promise.reject(new Error("HMR watch registration requires an id and path"));
    }

    const previousQueue = replacementQueues.get(id) ?? Promise.resolve();
    const operation = previousQueue.catch(() => undefined).then(async () => {
      if (disposed) throw new Error("host HMR watcher is disposed");
      const previous = registrations.get(id);
      if (previous) await disposeRegistration(previous);

      let watcher: FSWatcher;
      let registration: Registration | undefined;
      try {
        // 监听父目录以覆盖构建器通过重命名替换入口文件的情况。
        const target = options?.watchParent ? path.dirname(fileOrDirectory) : fileOrDirectory;
        watcher = fsWatch(target, (event, filename) => {
          if (options?.watchParent && filename && path.basename(String(filename)) !== path.basename(fileOrDirectory)) return;
          if (registration && (event === "change" || event === "rename")) {
            scheduleRestart(registration);
          }
        });
      } catch (cause) {
        throw new Error(`failed to start HMR watcher for "${id}"`, { cause });
      }

      const onError = (error: Error): void => {
        if (registration) {
          if (registration.disposed) return;
          options?.onError?.();
          logWatcherError(registration, error);
          const disposal = disposeRegistration(registration);
          pendingDisposals.add(disposal);
          void disposal.catch((disposeError: unknown) => {
            logWatcherError(registration!, disposeError);
          }).finally(() => {
            pendingDisposals.delete(disposal);
          });
        } else {
          logWatcherError({ id, fileOrDirectory }, error);
          watcher.close();
        }
      };
      watcher.on("error", onError);
      registration = {
        id,
        fileOrDirectory,
        restart,
        watcher,
        pending: false,
        disposed: false,
      };
      registrations.set(id, registration);
      return async (): Promise<void> => {
        await disposeRegistration(registration!);
      };
    });
    const settled = operation.then(() => undefined, () => undefined);
    replacementQueues.set(id, settled);
    void settled.then(() => {
      if (replacementQueues.get(id) === settled) replacementQueues.delete(id);
    });
    return operation;
  };

  return {
    watchPath,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await Promise.all([...replacementQueues.values()]);
      const current = [...registrations.values()];
      await Promise.all(current.map(disposeRegistration));
      while (pendingDisposals.size > 0) {
        await Promise.all([...pendingDisposals]);
      }
    },
  };
}
