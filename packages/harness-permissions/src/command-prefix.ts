/**
 * 命令允许规则的窄词法：只接受可逐词比较的纯参数，不尝试模拟 shell。
 * 引号、转义、展开、编码、控制字符、重定向与串联一律无意见。
 */
const AMBIGUOUS_COMMAND_CHARACTER = /["'`\\$%#;|&<>()\r\n\t]/;
const PLAIN_COMMAND_WORD = /^[^\\'\"`$%#;|&<>()\s]+$/;

export function plainCommandTokens(command: string): string[] | null {
  if (AMBIGUOUS_COMMAND_CHARACTER.test(command)) return null;
  const words = command.split(/ +/).filter(Boolean);
  return words.every((word) => PLAIN_COMMAND_WORD.test(word)) ? words : null;
}

export function matchPlainCommandPrefix(pattern: string, command: string): "allow" | "skip" {
  const patternTokens = plainCommandTokens(pattern);
  const commandTokens = plainCommandTokens(command);
  if (
    !patternTokens ||
    patternTokens.length === 0 ||
    !commandTokens ||
    patternTokens.length > commandTokens.length
  ) return "skip";
  for (let i = 0; i < patternTokens.length; i++) {
    if (patternTokens[i] !== "*" && patternTokens[i] !== commandTokens[i]) return "skip";
  }
  return "allow";
}
