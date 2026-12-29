import { toUSVString, types } from "node:util";
import { editInput, planEdit } from "./edit-plan";
import { requireString } from "./paths";

type Change = "Edit" | "Write";
const MAX_PREVIEW_BYTES = 256 * 1024;
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\.|$)/i;

function displayable(value: string, budget = MAX_PREVIEW_BYTES): boolean {
  return value.length <= budget && !controls.test(value) &&
    toUSVString(value) === value && Buffer.byteLength(value) <= budget;
}

/** 仅筛除无效目标。绝对路径与相对路径的实际归属、链接和权限由持有工作区的宿主核验。 */
function validTarget(value: string): boolean {
  if (!value.trim() || /[\r\n\t]/.test(value)) return false;
  const target = value.replaceAll("\\", "/").replace(/^[a-z]:\//i, "");
  if (target.startsWith("//./") || /[<>:"|?*]/.test(target) || !target || /[ /.]$/.test(target)) return false;
  return !target.split("/").some((part) => part !== "." && (/[. ]$/.test(part) || device.test(part)));
}

/** 预演只接收转录中的原始数据字段，不运行访问器或接受附带选项。 */
function validArgs(tool: Change, args: Readonly<Record<string, unknown>>): boolean {
  if (!args || typeof args !== "object" || types.isProxy(args)) return false;
  const prototype = Object.getPrototypeOf(args);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const required = tool === "Write" ? ["path", "content"] : ["path", "old_string", "new_string"];
  if (!required.every((key) => Object.hasOwn(args, key))) return false;
  for (const key of Reflect.ownKeys(args)) {
    const field = Object.getOwnPropertyDescriptor(args, key);
    if (!field?.enumerable || !("value" in field)) return false;
    if (tool === "Edit" && key === "replace_all") {
      if (typeof field.value !== "boolean") return false;
    } else if (typeof key !== "string" || !required.includes(key) ||
        typeof field.value !== "string" || !displayable(field.value)) return false;
  }
  return validTarget(requireString(args, "path"));
}

/** 根据两种内置工具的实际语义计算完整目标字节，不访问文件，也不调用工具。 */
export function planFileChange(
  toolName: Change, args: Readonly<Record<string, unknown>>, before: Uint8Array | null,
): Uint8Array | null {
  try {
    if ((toolName !== "Edit" && toolName !== "Write") || !validArgs(toolName, args)) return null;
    if (before !== null && (!types.isUint8Array(before) || before.byteLength > MAX_PREVIEW_BYTES)) return null;
    const budget = MAX_PREVIEW_BYTES - (before?.byteLength ?? 0);
    // 解码保留字节序标记。原始非文本内容即使是整文件覆盖也不能签发文本预演。
    const original = before === null ? null : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before);
    if (original !== null && controls.test(original)) return null;
    let next: string;
    if (toolName === "Edit") {
      if (original === null) return null;
      const edit = planEdit(original, editInput(args), budget);
      if (edit.status !== "matched") return null;
      next = edit.next;
    } else {
      next = requireString(args, "content");
    }
    if (original === next || !displayable(next, budget)) return null;
    return new TextEncoder().encode(next);
  } catch {
    return null;
  }
}
