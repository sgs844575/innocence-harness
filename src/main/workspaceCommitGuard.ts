import { randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceGitExecOptions } from "./workspaceCommit";

type Exec = NonNullable<WorkspaceGitExecOptions["exec"]>;

// 提交前的钩子可能增补暂存区。引用事务进入 prepared 时对象已生成，引用尚未公布。
// 同时核验提交树和副本索引，避免提交信息钩子在生成树后又改写索引。
const verifyTree = `#!/bin/sh
reject () { : > "$IH_REJECTED"; exit 1; }
if test "$1" != prepared; then cat >/dev/null; exit 0; fi
while read -r old candidate ref; do
  case "$ref" in HEAD|refs/heads/*) ;; *) continue ;; esac
  test "$ref" = HEAD || test "$ref" = "$IH_BRANCH" || reject
  test "$old" = "$IH_PARENT" || reject
  tree=$(git --no-replace-objects rev-parse --verify "$candidate^{tree}") || reject
  test "$tree" = "$IH_TREE" || reject
  git diff --cached --quiet --no-ext-diff --ignore-submodules=none "$IH_TREE" -- :/ || reject
done
`;

// 旧版只支持钩子目录。仅本条命令使用代理，保持原脚本位置、参数、退出值与事务输入。
const delegate = `#!/bin/sh
hook="$IH_ORIGINAL_HOOKS/$(basename "$0")"
if test -n "$IH_PRIOR_CONFIG"; then export GIT_CONFIG_PARAMETERS="$IH_PRIOR_CONFIG"; else unset GIT_CONFIG_PARAMETERS; fi
if test -x "$hook"; then exec "$hook" "$@"; fi
`;
const transaction = `#!/bin/sh
hook="$IH_ORIGINAL_HOOKS/reference-transaction"
if test -x "$hook"; then
  input="$IH_SCOPE_DIR/input-$$"
  cat >"$input" || exit 1
  "$hook" "$@" <"$input" || exit $?
  exec "$IH_SCOPE_CHECK" "$@" <"$input"
fi
exec "$IH_SCOPE_CHECK" "$@"
`;

const script = (file: string, body: string) => writeFile(file, body, { encoding: "utf8", mode: 0o755, flag: "wx" });

async function proxyHooks(original: string, dir: string) {
  let names: string[];
  try {
    names = await readdir(original);
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    names = [];
  }
  const proxy = path.join(dir, "hooks");
  await mkdir(proxy);
  await script(path.join(proxy, "reference-transaction"), transaction);
  for (const hook of new Set(names.map((name) => name.replace(/\.exe$/, "")))) {
    if (hook !== "reference-transaction" && /^[a-z]+(-[a-z]+)+$/.test(hook)) {
      await script(path.join(proxy, hook), delegate);
    }
  }
  return ["-c", `core.hooksPath=${proxy}`];
}

export async function prepareCommitGuard(root: string, exec: Exec, dir: string, tree: string, head: string) {
  const [parent, branch] = head.split("\n");
  const oid = parent.slice("# branch.oid ".length);
  const rejected = path.join(dir, "rejected");
  const check = path.join(dir, "check-tree");
  await script(check, verifyTree);
  const env: NodeJS.ProcessEnv = {
    IH_SCOPE_CHECK: check, IH_REJECTED: rejected, IH_TREE: tree,
    IH_PARENT: oid === "(initial)" ? "0".repeat(tree.length) : oid,
    IH_BRANCH: "refs/heads/" + branch.slice("# branch.head ".length),
  };
  // 支持按命令追加钩子时不改目录，保留仓库现有钩子及其配置。
  const name = "scope-" + randomUUID();
  const args = ["-c", `hook.${name}.event=reference-transaction`, "-c", `hook.${name}.command="$IH_SCOPE_CHECK"`];
  try {
    const { stdout } = await exec("git", ["-C", root, ...args, "hook", "list", "-z", "reference-transaction"], { windowsHide: true });
    // 已识别按命令注册的机制，但本仓库明确禁用了事务钩子时，不能退回目录代理并静默失去保护。
    return stdout.split("\0").includes(name) ? { args, env, rejected } : null;
  } catch (error) {
    if (![1, 129].includes((error as { code: number }).code)) throw error;
  }
  const { stdout } = await exec("git", [
    "-C", root, "rev-parse", "--path-format=absolute", "--git-path", "hooks",
  ], { windowsHide: true });
  const original = stdout.replace(/\r?\n$/, "");
  env.IH_SCOPE_DIR = dir;
  env.IH_PRIOR_CONFIG = process.env.GIT_CONFIG_PARAMETERS;
  env.IH_ORIGINAL_HOOKS = original;
  return { args: await proxyHooks(original, dir), env, rejected };
}
