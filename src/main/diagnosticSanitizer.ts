const REDACTED = "[redacted]";
const MAX_FREE_TEXT = 1024;

const WINDOWS_ABSOLUTE_PATH = String.raw`(?:[a-z]:[\\/]|\\\\[^\\\s]+\\)`;
const WINDOWS_DRIVE_PATH = String.raw`[a-z]:(?=[^\\/\s])`;
const POSIX_ABSOLUTE_PATH = String.raw`(?<![\w:./\\-])\/`;
const FILE_URL_PATH = String.raw`file:\/\/\/(?:[a-z]:[\\/])?`;
const ABSOLUTE_PATH = `(?:${FILE_URL_PATH}|${WINDOWS_ABSOLUTE_PATH}|${WINDOWS_DRIVE_PATH}|${POSIX_ABSOLUTE_PATH})`;

const PATH_START = new RegExp(String.raw`^${ABSOLUTE_PATH}`, "iu");
const PATH_IN_TEXT = new RegExp(String.raw`(^|[\s([{])${ABSOLUTE_PATH}[^\s,;)\]}]+`, "giu");
const URL_IN_TEXT = /[a-z][a-z\d+.-]*:\/\/[^\s<>"'`]+/giu;
const QUOTED_TEXT = /(["'])([^"'\r\n]*)\1/gu;

function redactPath(value: string): string {
  // 带引号的整段先处理，避免含空格的路径只被截掉前半段；未加引号时以空白为界。
  return value
    .replace(QUOTED_TEXT, (quoted, quote: string, body: string) => {
      if (!PATH_START.test(body)) return quoted;
      return `${quote}${REDACTED}${quote}`;
    })
    .replace(PATH_IN_TEXT, (_match, prefix: string) => `${prefix}${REDACTED}`);
}
function redactUrl(value: string): string {
  return value.replace(URL_IN_TEXT, (url: string) => {
    const tail = /[),.;!?]+$/.exec(url)?.[0] ?? "";
    const body = url.slice(0, url.length - tail.length);
    if (/[?#]/.test(body) || /\/\/[^/@\s]+@/i.test(body)) return REDACTED;
    return body + tail;
  });
}

// S2 的动词只提名候选；S1 不依赖词表，任何小写可执行名或路径行首都参与形态判断。
const COMMAND_VERBS = new Set([
  "sh", "bash", "cmd", "powershell", "pwsh",
  "npm", "node", "npx", "git", "python", "python3", "pip", "cargo", "go", "curl", "wget", "pnpm", "yarn", "deno", "bun", "ruby", "gem", "perl", "php", "java", "dotnet", "make", "cmake", "docker", "kubectl", "terraform", "ansible", "ssh", "scp", "rsync",
]);
const SWITCH_ARGUMENT = /^--?[a-z\d][a-z\d-]*(?:=[^\s]*)?$/iu;
const PATH_ARGUMENT = /^(?:~?\/[^\/\s]|\.{1,2}[\\/][^\\/\s]|[a-z\d_.-]+[\\/][^\\/\s])/iu;
const FILE_ARGUMENT = /^[a-z\d_.-]+\.[a-z\d]{1,8}$/iu;
const ASSIGNED_ARGUMENT = /^[a-z_][a-z\d_.-]*=/iu;
const VERSION_TOKEN = /^v?\d+(?:[.]\d+)*(?:\+)?$/u;
const EXECUTABLE_TOKEN = /^[a-z][a-z\d_-]*$/u;
const TOKEN_END = /[\s()[\]{},;]/u;
const CUE_TOKEN = /^(?:command|run):$/iu;

interface CommandToken { value: string; start: number; end: number }

function commandTokens(line: string): CommandToken[] {
  const tokens: CommandToken[] = [];
  let index = 0;
  while (index < line.length) {
    // 前序路径规则生成的占位符必须先于词元边界判断，保留完整的方括号展示值。
    if (index === 0 && line.startsWith(REDACTED, index)) {
      const end = index + REDACTED.length;
      if (end === line.length || TOKEN_END.test(line[end]!)) {
        tokens.push({ value: REDACTED, start: index, end });
        index = end;
        continue;
      }
    }
    if (TOKEN_END.test(line[index]!)) { index++; continue; }
    const start = index;
    const quote = line[index] === "\"" || line[index] === "'" ? line[index] : undefined;
    if (quote !== undefined) {
      index++;
      while (index < line.length) {
        const char = line[index++];
        if (char === "\\" && quote !== "'") index++;
        else if (char === quote) break;
      }
    } else {
      while (index < line.length && !TOKEN_END.test(line[index]!)) index++;
    }
    tokens.push({ value: line.slice(start, index), start, end: index });
  }
  return tokens;
}

const STRONG = 2;
const WEAK = 1;
function argumentKind(value: string): typeof STRONG | typeof WEAK | 0 {
  if (value === REDACTED || VERSION_TOKEN.test(value)) return 0;
  if (SWITCH_ARGUMENT.test(value) || PATH_ARGUMENT.test(value) || ASSIGNED_ARGUMENT.test(value)) return STRONG;
  const quoted = value.startsWith("\"") || value.startsWith("'");
  // 已脱敏的引号路径不再携带风险，保留原有展示引号。
  if (FILE_ARGUMENT.test(value) || (quoted && value.slice(1, -1) !== REDACTED)) return WEAK;
  return 0;
}

function executableLike(value: string): boolean {
  return value === REDACTED || EXECUTABLE_TOKEN.test(value) || ASSIGNED_ARGUMENT.test(value) || PATH_ARGUMENT.test(value);
}

function argumentStart(tokens: readonly CommandToken[], index: number): number {
  if (tokens[index]?.value.toLowerCase() !== "npm" || tokens[index + 1]?.value.toLowerCase() !== "run") return index + 1;
  const script = tokens[index + 2];
  // npm run 的脚本名属于动词短语；强参数形态的令牌则仍是参数。
  return script !== undefined && argumentKind(script.value) !== STRONG ? index + 3 : index + 2;
}

function npmPhraseEnd(tokens: readonly CommandToken[], index: number): number | undefined {
  if (tokens[index]?.value.toLowerCase() !== "npm" || tokens[index + 1]?.value.toLowerCase() !== "run") return undefined;
  return tokens[index + 1]!.end;
}

function redactFrom(line: string, first: CommandToken, end: number): string {
  // 赋值与环境前缀的秘密在动词之前，必须从行首令牌开始重写。
  if (ASSIGNED_ARGUMENT.test(first.value) || first.value === REDACTED) return REDACTED;
  return `${line.slice(0, end)} ${REDACTED}`;
}

function redactCommandLine(line: string): string {
  const tokens = commandTokens(line);
  const first = tokens[0];
  if (!first) return line;
  const kinds = tokens.map((token) => argumentKind(token.value));
  const strongSuffix = new Array<boolean>(tokens.length + 1).fill(false);
  const weakChain = new Array<boolean>(tokens.length + 1).fill(false);
  // 一次逆序预计算：任意位置的强参数与附着链上的弱参数都变为 O(1) 查询。
  for (let index = tokens.length - 1; index >= 0; index--) {
    strongSuffix[index] = kinds[index] === STRONG || strongSuffix[index + 1]!;
    weakChain[index] = kinds[index] === WEAK || (kinds[index] === STRONG && weakChain[index + 1]!);
  }
  const hasShape = (start: number): boolean => strongSuffix[start] === true || weakChain[start] === true;
  const firstArgument = argumentStart(tokens, 0);

  if (first.value === REDACTED) {
    // 占位符后的首个完整调用仍保留动词；其余风险参数只替换占位符后的尾部。
    const candidateIndex = tokens[1] && COMMAND_VERBS.has(tokens[1].value.toLowerCase()) ? 1
      : tokens[1] && CUE_TOKEN.test(tokens[1].value) && tokens[2] ? 2 : -1;
    if (candidateIndex >= 0) {
      const candidate = tokens[candidateIndex]!;
      if (hasShape(argumentStart(tokens, candidateIndex))) {
        return `${line.slice(0, npmPhraseEnd(tokens, candidateIndex) ?? candidate.end)} ${REDACTED}`;
      }
    }
    return hasShape(1) ? `${REDACTED} ${REDACTED}` : line;
  }

  // S1：行首可执行形态 + 任意强参数，或附着链上的弱参数。
  if (executableLike(first.value) && hasShape(firstArgument)) {
    return redactFrom(line, first, npmPhraseEnd(tokens, 0) ?? first.end);
  }
  // S2：已知动词或提示语后的动词 + 任意强参数，或附着链上的弱参数。
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    const lower = token.value.toLowerCase();
    const afterCue = index > 0 && CUE_TOKEN.test(tokens[index - 1]!.value);
    if (!afterCue && !COMMAND_VERBS.has(lower)) continue;
    if (!hasShape(argumentStart(tokens, index))) continue;
    const replacement = redactFrom(line, first, npmPhraseEnd(tokens, index) ?? token.end);
    if (replacement !== line) return replacement;
  }
  return line;
}

function redactCommand(value: string): string {
  // 同一行只处理首个命中，避免重复拼接导致跨行残留或超线性增长。
  return value.replace(/[^\r\n]+/gu, (line) => redactCommandLine(line)
    .replace(/(\[redacted\])\s+--?[a-z][\w-]*(?:\s|=).*$/iu, "$1 [redacted]"));
}

/**
 * 宿主 IPC 边界使用的纯脱敏器：不判断内容是否真的可信，只移除
 * 来源地址、本机路径、环境引用、授权值与命令执行片段；原始异常由调用方换成稳定分类。
 */
export function sanitizeDiagnosticText(value: unknown): string {
  if (typeof value !== "string") return "";
  let text = value;
  text = redactPath(text);
  text = redactUrl(text);
  text = text.replace(/\$\{[^}]*\}(?:\/[^\s,;`'"<>]*)?/gu, REDACTED);
  text = text.replace(/`[^`\r\n]*`/gu, REDACTED);
  text = text.replace(/\bBearer\s+[^\s,;]+/giu, `Bearer ${REDACTED}`);
  text = text.replace(/\b(api[_-]?key|access[_-]?token|token|key|secret|password|passwd|authorization|credential)\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, (_match, key: string, separator: string) => `${key}${separator} ${REDACTED}`);
  text = redactCommand(text);
  text = text.replace(/\b(?:preserved|restored)\s+(?:at|to)\b/giu, REDACTED);
  return text.slice(0, MAX_FREE_TEXT);
}
