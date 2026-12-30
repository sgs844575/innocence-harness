
import fs from "node:fs";
import path from "node:path";

export interface WorkspaceTarget {
  absolute: string;
  relative: string;
  /** 只用于继续核对旧的短名拒绝规则，不授予任何额外权限。 */
  suppliedRelative?: string;
}

const extended = "\\\\?\\";
const localDrive = /^[A-Za-z]:\\/;
const shortName = /~\d/;
const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *(?:\.|$)/i;
const ambiguous = (name: string) => /[. ]$|[<>:"|?*\u0000-\u001f]/.test(name) || device.test(name);
const outside = (relative: string) =>
  relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);

/** 扩展盘符只接受与普通路径完全等价的写法。禁止把特殊设备或尾部空格路径改作其他文件。 */
function localSpelling(value: string, directory = false): string | undefined {
  let input = value.replaceAll("/", "\\");
  if (input.startsWith("\\\\.\\") || /^[a-z]:(?!\\)/i.test(input)) return;
  if (!input.startsWith(extended)) return input;
  if (directory && input.length > extended.length + 3 && input.endsWith("\\")) input = input.slice(0, -1);
  const local = input.slice(extended.length);
  if (!localDrive.test(local) || local.slice(3).split("\\").some(ambiguous)) return;
  if (path.toNamespacedPath(path.normalize(local)) !== input) return;
  return local;
}

function stat(location: string) {
  const info = fs.lstatSync(location, { bigint: true, throwIfNoEntry: false });
  if (info?.isSymbolicLink()) throw new Error("Redirected workspace path");
  return info;
}

/** 逐段检查，不能因两个目录的最终真实路径相同而接纳中途跳转的路径。 */
function directoryId(root: string) {
  const plain = localSpelling(root, true);
  if (!plain || !localDrive.test(plain)) return;
  let current = plain.slice(0, 3);
  for (const name of plain.slice(3).split("\\").filter(Boolean)) {
    if (ambiguous(name)) return;
    current = path.join(current, name);
    if (!stat(current)?.isDirectory()) return;
  }
  const info = stat(root);
  if (!info?.isDirectory() || !info.ino) return;
  return [info.dev, info.ino, info.birthtimeNs, fs.realpathSync.native(root)].join("|");
}

function sameDirectory(left: string, right: string) {
  const identity = directoryId(left);
  return identity !== undefined && identity === directoryId(right);
}

/** 不探查用户指定的整条外部路径，只核对可能与工作区根等价的同深度前缀。 */
function aliasRelative(root: string, target: string) {
  if (!localDrive.test(root) || !localDrive.test(target) || root[0].toLowerCase() !== target[0].toLowerCase()) return;
  const parts = root.slice(3).split("\\").filter(Boolean);
  const input = target.slice(3).split("\\").filter(Boolean);
  if (input.length < parts.length || !parts.every((name, i) => name.toLowerCase() === input[i].toLowerCase() ||
    shortName.test(name) || shortName.test(input[i]))) return;
  const prefix = path.join(target.slice(0, 3), ...input.slice(0, parts.length));
  if (!sameDirectory(root, prefix)) return;
  return input.slice(parts.length).join("\\");
}

/** 已有文件或目录本身也可能使用短名，规则与实际打开必须针对同一个文件名。 */
function expandShortNames(root: string, relative: string) {
  if (!shortName.test(relative)) return relative;
  const names = relative.split("\\");
  let current = root;
  for (const [index, name] of names.entries()) {
    const next = path.join(current, name);
    const info = stat(next);
    if (!info) break; // 新建路径的缺失后缀保持原文
    if (index < names.length - 1 && !info.isDirectory()) return;
    if (shortName.test(name)) {
      const real = fs.realpathSync.native(next);
      if (path.relative(fs.realpathSync.native(current), path.dirname(real))) return;
      const canonical = path.basename(real);
      if (ambiguous(canonical)) return;
      const check = stat(path.join(current, canonical));
      if (!check || check.dev !== info.dev || check.ino !== info.ino || check.birthtimeNs !== info.birthtimeNs) return;
      names[index] = canonical;
    }
    current = path.join(current, names[index]);
  }
  return names.join("\\");
}

/** 普通同根路径只做词法判定。不同盘符拼写、短路径必须由本机实际目录证实。 */
export function resolveWorkspaceTarget(root: string, input: string): WorkspaceTarget | undefined {
  if (!root || !input || root.includes("\0") || input.includes("\0")) return;
  const original = path.resolve(root);
  let suppliedRelative: string | undefined;
  let relative: string | undefined;
  if (process.platform !== "win32") {
    relative = path.relative(original, path.resolve(original, input));
    if (outside(relative)) return;
  } else {
    const local = localSpelling(root, true);
    const directory = input.replaceAll("/", "\\").startsWith(extended) && /[\\/]$/.test(input);
    const source = localSpelling(input, directory);
    if (!local || !source) return;
    const base = path.resolve(local);
    const target = path.resolve(base, source);
    try {
      relative = path.relative(base, target);
      if (outside(relative)) relative = aliasRelative(base, target);
      if (relative === undefined || relative.split("\\").some(ambiguous)) return;
      if ((local !== root.replaceAll("/", "\\") || source !== input.replaceAll("/", "\\")) &&
          !sameDirectory(base, path.toNamespacedPath(base))) return;
      const supplied = relative;
      relative = expandShortNames(base, supplied);
      if (relative !== supplied) suppliedRelative = supplied.split(path.sep).join("/");
      if (relative === undefined || outside(relative)) return;
      if (directory && !stat(path.join(base, relative))?.isDirectory()) return;
    } catch { return; }
  }
  return {
    absolute: relative ? path.join(original, relative) : original,
    relative: relative ? relative.split(path.sep).join("/") : ".",
    ...(suppliedRelative && { suppliedRelative }),
  };
}

/** 部分命令解释器无法在扩展盘符目录启动。只转换已证实的本地同一目录，从不回退到别处。 */
export function commandWorkingDirectory(cwd: string): string {
  if (process.platform !== "win32") return cwd;
  const input = cwd.replaceAll("/", "\\");
  if (!input.startsWith(extended)) return cwd;
  try {
    const local = localSpelling(input, true);
    if (local && sameDirectory(local, input)) return local;
  } catch { /* 无法核实则保留调用方原始位置和启动错误。 */ }
  return cwd;
}
