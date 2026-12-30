import { lstatSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { InstructionReport } from "@innocenceharness/plugin-instructions/inspection";
import { check, ImportFault } from "./importSafety";

/** 目录时间会被同级临时文件改变。只看目录身份；文件同时核对字节长度和修改标志。 */
function stamp(info: BigIntStats | undefined) {
  if (!info) return "";
  const fields = [info.dev, info.ino, info.birthtimeNs, info.mode];
  if (!info.isDirectory()) fields.push(info.nlink, info.size, info.mtimeNs, info.ctimeNs);
  return fields.join(":");
}

async function record(file: string) {
  try { return stamp(await fs.lstat(file, { bigint: true })); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new ImportFault("unsafeTarget");
  }
}

/** 完整检查仍由指令插件决定。此处只记录提交前短暂异步间隙也必须保持不变的路径。 */
export async function captureDecisions(report: InstructionReport): Promise<() => boolean> {
  const nodes: string[] = [];
  for (let dir = report.root; ; dir = path.dirname(dir)) {
    nodes.push(dir);
    if (dir === path.dirname(dir)) break;
  }
  const tracked = [...nodes].reverse();
  // 无仓库时，任一祖先新出现边界都可能改变可读取层数。只检查标记，不探查其他上层文件。
  const markers = report.boundary === "solo" ? nodes : nodes.slice(0, report.layers.length);
  for (const dir of markers) tracked.push(path.join(dir, ".git"));
  for (const [i, layer] of report.layers.entries()) {
    check(layer.directory === nodes[i], "unsafeTarget");
    for (const candidate of layer.candidates) {
      check(/^agents?\.md$/i.test(candidate.name), "unsafeTarget");
      tracked.push(path.join(layer.directory, candidate.name));
    }
  }
  const signatures: string[] = [];
  for (let i = 0; i < tracked.length; i += 16) {
    signatures.push(...await Promise.all(tracked.slice(i, i + 16).map(record)));
  }
  return () => {
    try {
      return tracked.every((file, i) => stamp(lstatSync(file, { bigint: true, throwIfNoEntry: false })) === signatures[i]);
    } catch { return false; }
  };
}
