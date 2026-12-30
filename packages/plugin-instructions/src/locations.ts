import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { InstructionReport } from "./inspection";

export interface Location {
  directory: string;
  real: string;
  identity: string;
}

interface Scope {
  root: string;
  boundary: InstructionReport["boundary"];
  locations: Location[];
  marker?: string;
  blocked?: "unsafe" | "denied";
}

export function identity(info: BigIntStats): string {
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

export function fileStamp(info: BigIntStats): string {
  return [identity(info), info.mode, info.nlink, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** 只核实路径节点，尚未找到最近边界时不访问任何上层指令。 */
export async function locate(input: string, signal?: AbortSignal, startOnly = false, worktreeRoot?: string): Promise<Scope> {
  signal?.throwIfAborted();
  const root = input ? path.resolve(input) : "";
  const restricted: Scope = { root, boundary: "restricted", locations: [], blocked: "unsafe" };
  if (!root || root.includes("\0")) return restricted;

  const paths: string[] = [];
  for (let at = root; ; at = path.dirname(at)) {
    paths.push(at);
    if (path.dirname(at) === at) break;
  }
  const chain: Location[] = [];
  try {
    // 从卷根往下逐段 lstat。起点或任一父节点为链接时不能沿它探查目标。
    for (const directory of paths.reverse()) {
      signal?.throwIfAborted();
      if (/^\.git[ .]*$/i.test(path.basename(directory))) return restricted;
      const info = await fs.lstat(directory, { bigint: true });
      if (info.isSymbolicLink() || !info.isDirectory()) return restricted;
      chain.push({ directory, real: directory, identity: identity(info) });
    }
    // 系统临时目录可含短文件名。逐段排除链接后，按实际节点身份核对长路径。
    let real = await fs.realpath(root);
    for (let i = chain.length - 1; i >= 0; i--) {
      const location = chain[i];
      if (path.relative(location.directory, real) &&
          identity(await fs.lstat(real, { bigint: true })) !== location.identity) return restricted;
      location.real = real;
      real = path.dirname(real);
    }
  } catch {
    signal?.throwIfAborted();
    return { ...restricted, blocked: "denied" };
  }

  const locations: Location[] = [];
  const home = path.toNamespacedPath(os.homedir());
  if (worktreeRoot && !chain.some(layer => !path.relative(worktreeRoot, layer.directory))) return restricted;
  for (const location of chain.reverse()) {
    signal?.throwIfAborted();
    // 不把主目录的仓库当成子项目的指令来源。显式选中主目录也只处理起点。
    const atHome = !path.relative(home, path.toNamespacedPath(location.directory)) ||
      !path.relative(home, path.toNamespacedPath(location.real));
    if (atHome && locations.length) break;
    locations.push(location);
    try {
      const info = await fs.lstat(path.join(location.directory, ".git"), { bigint: true });
      if (!info.isSymbolicLink()) {
        if (info.isDirectory()) return { root, boundary: "repo", locations, marker: identity(info) };
        // 不打开工作树元数据文件，也不沿里面的地址访问原仓库。
        if (info.isFile() && info.nlink === 1n) return { root, boundary: "worktree", locations, marker: fileStamp(info) };
      }
    } catch (error) {
      if (missing(error)) {
        if (worktreeRoot && !path.relative(worktreeRoot, location.directory))
          return { root, boundary: "restricted", locations: [chain[0]] };
        if (atHome || startOnly) break;
        continue;
      }
    }
    // 元数据不可确认时不能继续向上寻找较远的仓库。
    return { root, boundary: "restricted", locations: [chain[0]] };
  }
  return { root, boundary: "solo", locations: [chain[0]] };
}

export async function unchanged({ directory, real, identity: expected }: Location): Promise<boolean> {
  try {
    const info = await fs.lstat(directory, { bigint: true });
    return info.isDirectory() && !info.isSymbolicLink() && identity(info) === expected &&
      !path.relative(real, await fs.realpath(directory));
  } catch {
    return false;
  }
}
