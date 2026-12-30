import path from "node:path";
import type { InstructionImportEngine } from "./importContract";
import { previewAppend } from "./importPreview";
import { active, check, destination, ImportFault, readSource, sourcePath, verify } from "./importSafety";
import { enumerate } from "./importSources";
import { checkOriginal, commitOnce } from "./importTransaction";

function failure(error: unknown) {
  return { ok: false, reason: error instanceof ImportFault ? error.reason : "unavailable" } as const;
}

export const instructionImportEngine: InstructionImportEngine = {
  async blocked(target) {
    if (!active(target)) return "unavailable";
    try { await destination(target); }
    catch (error) { return error instanceof ImportFault && error.reason === "readOnly" ? "readOnly" : "unsafeTarget"; }
  },

  async sources(target) {
    try {
      await verify(target);
      await checkOriginal(target);
      const value = await enumerate(target, await destination(target));
      await verify(target);
      await checkOriginal(target);
      return { ok: true, value };
    } catch (error) { return failure(error); }
  },

  async prepare(target, input) {
    try {
      await verify(target);
      await checkOriginal(target);
      const dest = await destination(target);
      const { source } = sourcePath(dest, input);
      check(path.relative(path.join(dest.root, dest.name), source), "same");
      const { preview, data } = await previewAppend(target, dest, source, await readSource(source, dest));
      await verify(target);
      await checkOriginal(target, data.original);
      return { ok: true, value: { preview, commit: commitOnce(target, data) } };
    } catch (error) { return failure(error); }
  },
};
