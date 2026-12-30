import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { InstructionSource } from "../../shared/workspaceInstructionsIpc";
import type { InstructionImportTarget, InstructionSourceFiles } from "./importContract";
import { active, check, directoryId, FILE_LIMIT, sourcePath, type Destination } from "./importSafety";

const MAX_ENTRIES = 1024;
const MAX_DIRECTORIES = 32;
const MAX_SOURCES = 128;
const MAX_DEPTH = 2;
const text = /\.(?:md|mdc|markdown|txt|rules|rst|adoc)$/i;
const preferred = /(?:^|[. _/-])(?:rules?|instructions?|docs?|guides?|guidelines|policies|readme)(?:$|[. _/-])/i;

function priority(a: string, b: string) {
  return Number(preferred.test(path.basename(b))) - Number(preferred.test(path.basename(a))) || a.localeCompare(b);
}

async function nestedRepository(folder: string) {
  try { await fs.lstat(path.join(folder, ".git")); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

/** 仅用户请求选择时执行。列举期间只读目录项与文件属性，正文留到明确选中后。 */
export async function enumerate(target: InstructionImportTarget, dest: Destination): Promise<InstructionSourceFiles> {
  const { root, directory, name } = dest;
  const dirs = [{ folder: root, depth: 0 }];
  const candidates: string[] = [];
  let visited = 0;
  let truncated = false;
  for (let i = 0; i < dirs.length; i++) {
    if (i >= MAX_DIRECTORIES || visited >= MAX_ENTRIES) { truncated = true; break; }
    check(active(target), "expired");
    const { folder, depth } = dirs[i];
    const identity = await directoryId(folder).catch(() => null);
    if (!depth) check(identity === directory, "targetChanged");
    if (!identity || (depth && await nestedRepository(folder))) continue;
    const handle = await fs.opendir(folder).catch(() => null);
    if (!depth) check(handle, "unavailable");
    if (!handle) continue;
    const found: string[] = [];
    const children: string[] = [];
    for await (const entry of handle) {
      if (++visited > MAX_ENTRIES) { truncated = true; break; }
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const full = path.join(folder, entry.name);
      try { if (!sourcePath(dest, full, entry.isDirectory()).inside) continue; } catch { continue; }
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) children.push(full);
        else truncated = true;
      } else if (entry.isFile() && text.test(entry.name) && path.relative(path.join(root, name), full)) {
        found.push(full);
      }
    }
    if (await directoryId(folder).catch(() => null) !== identity) {
      check(depth, "targetChanged");
      continue;
    }
    for (const child of children.sort(priority)) dirs.push({ folder: child, depth: depth + 1 });
    candidates.push(...found);
  }
  const files: InstructionSource[] = [];
  const paths = new Map<string, string>();
  for (const full of candidates.sort(priority)) {
    check(active(target), "expired");
    if (files.length >= MAX_SOURCES) { truncated = true; break; }
    const info = await fs.lstat(full).catch(() => undefined);
    if (!info?.isFile() || info.nlink !== 1 || !info.size || info.size > FILE_LIMIT || !(info.mode & 0o444)) continue;
    const id = randomUUID();
    files.push({ id, name: sourcePath(dest, full).name });
    paths.set(id, full);
  }
  check(await directoryId(root) === directory, "targetChanged");
  return { list: { files, truncated }, paths };
}
