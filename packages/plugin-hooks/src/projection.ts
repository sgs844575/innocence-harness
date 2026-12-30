import { win32 } from "node:path";
import type { HookDefinition } from "./config";
import type { HookRunInfo, HookRunOutput } from "./history";

const MARK = "[hidden]";
const DISPLAY_LIMIT = 512;
// 进程层两条管道均有 64 KiB 上限，额外允许合并时的换行。
const CAPTURE_LIMIT = 2 * 64 * 1024 + 1;

export function hiddenOutput(truncated = false): HookRunOutput {
  return { text: MARK, hidden: true, truncated };
}

export function commandTokens(hook: HookDefinition) {
  return hook.commandTokens ?? hook.command.trim().split(/\s+/).filter(Boolean);
}

const sensitive = /(?:auth|bearer|basic|password|passwd|passphrase|passcode|seedphrase|recoveryphrase|recoverycode|backupcode|mnemonic|pwd|pincode|pin\d|otp|credential|secret|token|cookie|apikey|accesskey|privatekey|publickey|sshkey|signature|sessionid|username|traceback|exception|stacktrace|密钥|秘钥|令牌|口令|密码|凭据|认证头|授权码|私钥|验证码|安全码|助记词|备用码|恢复码|助記詞|備用碼|恢復碼|用户名)/iu;
// 标识符中的下划线也是分隔符，不能依赖单词边界。
const credential = /(?:^|[^a-z\d])(?:pin|key|jwt|pat|sk|pk|rk|ak|cert)(?:$|[^a-z\d])/iu;
const compact = (value: string) => value.normalize("NFKC").replace(/[\s._-]+/gu, "").toLowerCase();

export function publicIdentifier(value?: string): string | undefined {
  if (!value || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(value) || value.includes("..")
    || sensitive.test(compact(value)) || credential.test(value) || /^\d{4,}$/.test(value))
    return;
  return value;
}

/** 取实际的首个执行令牌。两类路径分隔符均剥离，地址与无法判断的名称直接留空。 */
export function commandInfo(hook: HookDefinition): Pick<HookRunInfo, "executable" | "hiddenArgs"> {
  const [file, ...args] = commandTokens(hook);
  const name = file && !/["'?#@%]|\p{C}|:\/\//u.test(file) && !/[/\\]$/.test(file)
    ? publicIdentifier(win32.basename(file)) : undefined;
  const executable = name && /^[a-z][a-z0-9_-]{0,47}(?:\.(?:exe|cmd|bat|sh|py|js|mjs|cjs|ps1|bin))?$/i.test(name)
    && !/[a-z0-9_-]{24,}/i.test(name) ? name : undefined;
  return { ...(executable && { executable }), ...(args.length && { hiddenArgs: true }) };
}

/**
 * 观察端只允许简短的自然语言检查结果。多行凭据、路径和结构化内容难以划分安全边界，
 * 不能把看似正常的上一行当作可公开的秘密前缀。检查整个字段后才按码点截取展示文本。
 */
export function sanitizeHookOutput(text: string): HookRunOutput {
  if (typeof text !== "string") return hiddenOutput();
  if (text.length > CAPTURE_LIMIT) return hiddenOutput(true);
  const normalized = text.replace(/\r\n/g, "\n");
  const content = normalized.replaceAll(MARK, " ");
  const check = content.normalize("NFKC");
  if (/[^\p{L}\p{N}\p{Extended_Pictographic} .,!;\n()，。；！-]/u.test(content)
    || /[^\p{L}\p{N}\p{Extended_Pictographic} .,!;\n()-]/u.test(check.replaceAll("。", "."))
    || /[\p{L}\p{N}]\.[\p{L}\p{N}]|(?:^|\n)\s*at\s+\S|\b(?:error|failure stack)\b/iu.test(check)
    || sensitive.test(compact(check)) || credential.test(check) || /\d{6}/.test(check)) return hiddenOutput();

  for (const [token] of check.matchAll(/[a-z0-9-]{8,}/gi)) {
    if (/^(.)\1*$/.test(token)) continue;
    if (token.length >= 20 || (/\d/.test(token) && /[a-z]/i.test(token))
      || (/[A-Z].*[A-Z]/.test(token) && /[a-z].*[a-z]/.test(token))) return hiddenOutput();
  }
  const chars = Array.from(normalized);
  const truncated = chars.length > DISPLAY_LIMIT;
  let visible = truncated ? chars.slice(0, DISPLAY_LIMIT).join("") : normalized;
  // 不显示半个占位符。重复核验已清理文本时仍保留完整占位符。
  const start = visible.lastIndexOf("[");
  if (start >= 0 && MARK.startsWith(visible.slice(start)) && !visible.endsWith("]")) visible = visible.slice(0, start);
  return { text: visible, hidden: normalized.includes(MARK), truncated };
}

interface PrivateContext {
  cwd?: string;
  inputPreview?: string;
  original?: string;
  env: NodeJS.ProcessEnv;
}

/** 只核对本次执行已知的值。既检查完整回显，也检查逐行输出和工具参数中的单个值。 */
function exposesContext(text: string, hook: HookDefinition, input: PrivateContext): boolean {
  const screen = compact(text);
  const words = new Set(text.match(/[\p{L}\p{N}]+/gu));
  let inspected = 0;
  let length = 0;
  function includes(value: string): boolean {
    if (!value) return false;
    // 大量深层参数或异常长的输入一律不公开正文，避免检查开销随上下文无限增长。
    if (++inspected > 2048 || (length += value.length) > 1024 * 1024) return true;
    if (value.length > 1 && text.includes(value)) return true;
    const folded = compact(value);
    return !!folded && (folded.length >= 4 || /^[\p{L}\p{N}]+$/u.test(value)) && screen.includes(folded);
  }
  function matches(value?: string, plainFields = false): boolean {
    if (!value) return false;
    if (includes(value)) return true;
    for (const part of value.split(/[\r\n\u0085\u2028\u2029]/u)) {
      const line = part.trim();
      if (!line) continue;
      // 普通字段的单字母行只核对独立词。敏感字段、输入全文和环境值仍逐段检查。
      const letter = plainFields && /^[a-z]$/i.test(line);
      if (line !== value && (letter ? words.has(line) : includes(line))) return true;
      const assigned = line.indexOf("=");
      if (assigned >= 0 && includes(line.slice(assigned + 1).trim().replace(/^['"]|['"]$/g, ""))) return true;
      if (sensitive.test(compact(line)) || credential.test(line)) {
        const fields = line.split(/[\s=:,;"']+/u);
        for (let i = 1; i < fields.length; i++) {
          if ((sensitive.test(compact(fields[i - 1])) || credential.test(fields[i - 1])) && includes(fields[i])) return true;
        }
      }
    }
    return false;
  }
  for (const value of [input.cwd, input.original, input.inputPreview, hook.match, hook.condition, ...commandTokens(hook).slice(1)]) {
    if (matches(value)) return true;
  }
  for (const [name, value] of Object.entries(input.env)) {
    if (!value) continue;
    // 普通短选项值仅按整词匹配（如 warn 不应遮盖 warnings），敏感键名仍按任意片段核验。
    const option = name === "HOOK_TOOL" && !!publicIdentifier(value)
      || /^(?:warn|info|debug|true|false|off|on|yes|no|[0-9]{1,3})$/i.test(value)
        && !sensitive.test(compact(name)) && !/key|pin|cert|pass|jwt/i.test(name);
    if (option ? words.has(value) : matches(value)) return true;
    if (name === "HOOK_INPUT_PREVIEW" && value.endsWith("[preview truncated]")
      && matches(value.slice(0, -"[preview truncated]".length))) return true;
  }
  // 从序列化预览解析，不重复访问调用者对象。包括嵌套的数字、布尔值和转义换行。
  for (const source of [input.inputPreview, input.original]) {
    if (!source || !/^\s*[[{]/.test(source)) continue;
    const plain = !sensitive.test(compact(source)) && !credential.test(source);
    const pending: unknown[] = [JSON.parse(source)];
    while (pending.length) {
      const item = pending.pop();
      if (item && typeof item === "object") pending.push(...Object.values(item));
      else if (matches(String(item), plain)) return true;
    }
  }
  return false;
}

export function projectHookOutput(text: string, hook: HookDefinition, input: PrivateContext): HookRunOutput {
  if (!text || text.length > CAPTURE_LIMIT) return sanitizeHookOutput(text);
  try {
    if (exposesContext(text, hook, input)) return hiddenOutput();
    return sanitizeHookOutput(text);
  } catch {
    return hiddenOutput();
  }
}
