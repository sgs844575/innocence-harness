import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createGitAdapter } from "@innocenceharness/task-git";
import { readTurnReviewBytes, sha256Bytes } from "@innocenceharness/task-workspace";
import type { InstructionOutcome } from "../../shared/workspaceInstructionsIpc";
import type { InstructionImportTarget } from "./importContract";
import { matches, project, type AppendData } from "./importPreview";
import {
  active, check, destination, directoryId, ImportFault, readSource, RESULT_LIMIT, sameNodeAtWrite, verify,
} from "./importSafety";

export async function checkOriginal(target: InstructionImportTarget, original = target.snapshot) {
  try {
    check(target.root === original.report.root && matches(original, await target.inspect(target.root, { signal: target.signal })),
      "targetChanged");
  } catch { throw new ImportFault(active(target) ? "targetChanged" : "expired"); }
}

async function unchangedTarget(target: InstructionImportTarget, data: AppendData) {
  const now = await destination(target).catch(() => null);
  const { dest } = data;
  return now && now.directory === dest.directory && now.root === dest.root && now.realRoot === dest.realRoot &&
    isDeepStrictEqual(now.excluded, dest.excluded) && now.name === dest.name &&
    now.file?.hash === dest.file?.hash && now.file?.identity === dest.file?.identity;
}

/** 在锁内、备份后和最终替换（包括重试）前核对同一原件和同一预演。 */
async function revalidate(target: InstructionImportTarget, data: AppendData) {
  await verify(target);
  check(await unchangedTarget(target, data), "targetChanged");
  await checkOriginal(target, data.original);
  const next = await project(target, data.dest, data.output).catch(() => null);
  check(next && matches(data.projected, next), "targetChanged");
  const source = await readSource(data.source, data.dest).catch(() => null);
  check(source?.identity === data.input.identity && source.directory === data.input.directory &&
    source.hash === data.input.hash, "sourceChanged");
  check(active(target), "expired");
}

async function install(target: InstructionImportTarget, data: AppendData) {
  const { dest: { name, file, root }, output } = data;
  const after = sha256Bytes(output);
  let installed = false;
  let staged = false;
  try {
    const result = await createGitAdapter().applyAccepted({
      mode: "baseline", root,
      files: [{ path: name, expectedHash: file?.hash ?? null, restoreHash: after }],
      async readContent(hash) {
        check(hash === after && active(target), "expired");
        return output;
      },
      guard: {
        exclusiveCreate: !file,
        active() {
          check(active(target), "expired");
          // 目标在根下，首次活性检查仅创建临时文件。只在最终发布与重试时同步复核逐层元数据。
          if (staged) check(data.decisionsCurrent(), "targetChanged");
          staged = true;
          check(sameNodeAtWrite(data.source, data.input.directory, data.input), "sourceChanged");
          check(sameNodeAtWrite(path.join(root, name), data.dest.directory, file), "targetChanged");
          return true;
        },
        async beforeReplace(relative) {
          check(relative === name, "targetChanged");
          await revalidate(target, data);
        },
        async read(relative) {
          // 写后校验和安全回滚也要读取本次新内容，不能拿旧快照限制回滚。
          check(relative === name, "targetChanged");
          return readTurnReviewBytes(root, name, RESULT_LIMIT);
        },
      },
    });
    check(!result.conflicts.length, "targetChanged");
    check(result.applied.length === 1 && result.applied[0] === name, "uncertain");
    installed = true;
    const bytes = await readTurnReviewBytes(root, name, RESULT_LIMIT);
    check(bytes?.equals(output) && await directoryId(root) === data.dest.directory, "uncertain");
    const current = await target.inspect(root, { signal: target.signal });
    const expected = structuredClone(data.projected.report);
    // 四候选全部缺失时，只读预演不能得知此目录是否区分大小写。仅新建后这一个别名可有差异。
    if (!file && name === "AGENTS.md") {
      const second = expected.layers[0].candidates[1];
      const actual = current.report.layers[0]?.candidates[1];
      if (second.name === "agents.md" && actual?.name === second.name &&
          (second.reason === "alias" && actual.reason === "missing" || second.reason === "missing" && actual.reason === "alias")) {
        second.reason = actual.reason;
      }
    }
    check(isDeepStrictEqual(expected, current.report) && data.projected.envelope === current.envelope, "uncertain");
  } catch (error) {
    if (installed) throw new ImportFault("uncertain");
    if (error instanceof ImportFault) throw error;
    if (!file && (error as NodeJS.ErrnoException)?.code === "EEXIST") throw new ImportFault("targetChanged");
    if (!await unchangedTarget(target, data)) throw new ImportFault("uncertain");
    throw new ImportFault(active(target) ? "writeFailed" : "expired");
  }
}

export function commitOnce(target: InstructionImportTarget, data: AppendData) {
  let claimed = false;
  return async (): Promise<InstructionOutcome<null>> => {
    if (claimed) return { ok: false, reason: "expired" };
    claimed = true;
    if (!active(target)) return { ok: false, reason: "expired" };
    let entered = false, installed = false;
    try {
      await target.withWorkspace(async () => {
        check(!entered, "expired");
        entered = true;
        await revalidate(target, data);
        await install(target, data);
        installed = true;
      });
      check(installed, "busy");
      return { ok: true, value: null };
    } catch (error) {
      if (installed) return { ok: false, reason: "uncertain" };
      if (error instanceof ImportFault) return { ok: false, reason: error.reason };
      return { ok: false, reason: !active(target) ? "expired" : entered ? "writeFailed" : "busy" };
    }
  };
}
