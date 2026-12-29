// Edit 匹配器：行尾归一 + 策略链宽容匹配（策略与语义移植自同作者的参考
// 项目，重写适配本仓）。匹配全部发生在 LF 归一域；每个策略产出候选，唯
// 一候选才命中，多候选判歧义；replace_all 跳过宽匹配器（防误替换）。
// 写回侧由 edit-plan.ts 按原文件行尾风格还原。

export type EditMatchStrategy =
  | "exact"
  | "quote_normalized"
  | "line_number_prefix_stripped"
  | "escape_normalized"
  | "unicode_escape_normalized"
  | "line_trimmed"
  | "indentation_flexible"
  | "block_anchor";

export type EditMatchResult =
  | {
      status: "matched";
      /** 归一域中实际命中的文本（替换以它为准）。 */
      actualString: string;
      strategy: EditMatchStrategy;
      candidateCount: number;
    }
  | {
      status: "ambiguous";
      strategy: EditMatchStrategy;
      candidateCount: number;
    }
  | { status: "not_found" };

/** 宽匹配器：replace_all 下跳过（唯一性失守的替换风险过高）。 */
const BROAD_MATCHERS = new Set<EditMatchStrategy>([
  "line_trimmed",
  "indentation_flexible",
  "block_anchor",
]);
const BLOCK_ANCHOR_MIN_SIMILARITY = 0.8;
const LEFT_SINGLE_CURLY_QUOTE = "‘";
const RIGHT_SINGLE_CURLY_QUOTE = "’";
const LEFT_DOUBLE_CURLY_QUOTE = "“";
const RIGHT_DOUBLE_CURLY_QUOTE = "”";

interface Candidate {
  value: string;
}

/** 预演在审批路径上同步完成。约束逐行滑窗与编辑距离的最坏比较量，常规执行不受影响。 */
function withinPreviewBudget(strategy: EditMatchStrategy, content: string, search: string): boolean {
  const work = strategy === "block_anchor"
    ? content.length * search.length
    : content.length * search.split("\n").length + search.length * content.split("\n").length;
  return work <= 8 * 1024 * 1024;
}

/** 逐级尝试：精确 → 七级宽容策略；先命中先停，唯一候选才 matched。 */
export function findEditMatch(input: {
  content: string;
  search: string;
  replaceAll: boolean;
  preview?: boolean;
}): EditMatchResult {
  const exact = collectSubstringCandidates(input.content, input.search);
  if (exact.length > 0) {
    return toMatchResult("exact", exact);
  }

  const strategies: EditMatchStrategy[] = [
    "quote_normalized",
    "line_number_prefix_stripped",
    "escape_normalized",
    "unicode_escape_normalized",
    "line_trimmed",
    "indentation_flexible",
    "block_anchor",
  ];

  for (const strategy of strategies) {
    if (BROAD_MATCHERS.has(strategy)) {
      if (input.replaceAll) continue;
      if (input.preview && !withinPreviewBudget(strategy, input.content, input.search)) return { status: "not_found" };
    }
    const candidates = collectCandidates(strategy, input.content, input.search);
    if (candidates.length === 0) continue;
    return toMatchResult(strategy, candidates);
  }

  return { status: "not_found" };
}

/** 匹配域归一：CRLF 折 LF（孤 \r 保留）。 */
export function normalizeLineEndings(content: string): string {
  return content.replaceAll("\r\n", "\n");
}

/** 转义归一策略下，new_string 需同样反转义后再写入。 */
export function normalizeReplacementForMatch(
  strategy: EditMatchStrategy,
  newString: string,
): string {
  return strategy === "escape_normalized" ? unescapeVisibleCharacters(newString) : newString;
}

/** 弯引号策略下，new_string 跟随文件实际的直/弯引号风格。 */
export function preserveQuoteStyle(
  oldString: string,
  actualOldString: string,
  newString: string,
): string {
  if (oldString === actualOldString) {
    return newString;
  }

  let result = newString;
  if (
    actualOldString.includes(LEFT_DOUBLE_CURLY_QUOTE) ||
    actualOldString.includes(RIGHT_DOUBLE_CURLY_QUOTE)
  ) {
    result = applyCurlyDoubleQuotes(result);
  }
  if (
    actualOldString.includes(LEFT_SINGLE_CURLY_QUOTE) ||
    actualOldString.includes(RIGHT_SINGLE_CURLY_QUOTE)
  ) {
    result = applyCurlySingleQuotes(result);
  }
  return result;
}

function collectCandidates(
  strategy: EditMatchStrategy,
  content: string,
  search: string,
): Candidate[] {
  switch (strategy) {
    case "exact":
      return collectSubstringCandidates(content, search);
    case "quote_normalized":
      return collectNormalizedCandidates(content, search, normalizeQuotes);
    case "line_number_prefix_stripped":
      return collectLineNumberPrefixCandidates(content, search);
    case "escape_normalized":
      return collectEscapeNormalizedCandidates(content, search);
    case "unicode_escape_normalized":
      return collectUnicodeEscapeNormalizedCandidates(content, search);
    case "line_trimmed":
      return collectLineTrimmedCandidates(content, search);
    case "indentation_flexible":
      return collectIndentationFlexibleCandidates(content, search);
    case "block_anchor":
      return collectBlockAnchorCandidates(content, search);
  }
}

function toMatchResult(strategy: EditMatchStrategy, candidates: Candidate[]): EditMatchResult {
  const uniqueValues = [...new Set(candidates.map((candidate) => candidate.value))];
  if (uniqueValues.length !== 1) {
    return { status: "ambiguous", strategy, candidateCount: candidates.length };
  }

  return {
    status: "matched",
    actualString: uniqueValues[0] ?? "",
    strategy,
    candidateCount: candidates.length,
  };
}

function collectLineNumberPrefixCandidates(content: string, search: string): Candidate[] {
  const stripped = stripReadLineNumberPrefixes(search);
  if (stripped === null || stripped === search) return [];
  return collectSubstringCandidates(content, stripped);
}

function collectEscapeNormalizedCandidates(content: string, search: string): Candidate[] {
  const unescaped = unescapeVisibleCharacters(search);
  if (unescaped === search) return [];
  return collectSubstringCandidates(content, unescaped);
}

function collectUnicodeEscapeNormalizedCandidates(content: string, search: string): Candidate[] {
  const unescaped = unescapeUnicodeCharacters(search);
  if (unescaped === search) return [];
  // Unicode 转义回退允许 old_string 里的 \uXXXX 匹配文件中的真实字符；
  // 候选值取文件中的真实片段，替换按真实片段写入。
  return collectSubstringCandidates(content, unescaped);
}

function collectLineTrimmedCandidates(content: string, search: string): Candidate[] {
  const contentLines = content.split("\n");
  const searchLines = trimTrailingEmptyLine(search.split("\n"));
  if (searchLines.length === 0) return [];

  const candidates: Candidate[] = [];
  for (let index = 0; index <= contentLines.length - searchLines.length; index += 1) {
    const block = contentLines.slice(index, index + searchLines.length);
    if (!block.every((line, offset) => line.trim() === searchLines[offset]!.trim())) continue;
    candidates.push(blockCandidate(contentLines, index, searchLines.length));
  }
  return candidates;
}

function collectIndentationFlexibleCandidates(content: string, search: string): Candidate[] {
  const contentLines = content.split("\n");
  const searchLines = trimTrailingEmptyLine(search.split("\n"));
  if (searchLines.length < 2) return [];

  const normalizedSearch = removeCommonIndent(searchLines);
  const candidates: Candidate[] = [];
  for (let index = 0; index <= contentLines.length - searchLines.length; index += 1) {
    const block = contentLines.slice(index, index + searchLines.length);
    if (removeCommonIndent(block) !== normalizedSearch) continue;
    candidates.push(blockCandidate(contentLines, index, searchLines.length));
  }
  return candidates;
}

function collectBlockAnchorCandidates(content: string, search: string): Candidate[] {
  const contentLines = content.split("\n");
  const searchLines = trimTrailingEmptyLine(search.split("\n"));
  if (searchLines.length < 3) return [];

  const first = searchLines[0]!.trim();
  const last = searchLines[searchLines.length - 1]!.trim();
  const candidates: Candidate[] = [];
  for (let index = 0; index <= contentLines.length - searchLines.length; index += 1) {
    const block = contentLines.slice(index, index + searchLines.length);
    if (block[0]!.trim() !== first) continue;
    if (block[block.length - 1]!.trim() !== last) continue;
    if (averageMiddleSimilarity(block, searchLines) < BLOCK_ANCHOR_MIN_SIMILARITY) continue;
    candidates.push(blockCandidate(contentLines, index, searchLines.length));
  }
  return candidates;
}

function collectSubstringCandidates(content: string, search: string): Candidate[] {
  if (search.length === 0) return [];
  const candidates: Candidate[] = [];
  let position = 0;
  while (position <= content.length) {
    const index = content.indexOf(search, position);
    if (index === -1) break;
    candidates.push({ value: search });
    position = index + Math.max(search.length, 1);
  }
  return candidates;
}

function collectNormalizedCandidates(
  content: string,
  search: string,
  normalize: (value: string) => string,
): Candidate[] {
  const normalizedContent = normalize(content);
  const normalizedSearch = normalize(search);
  const candidates: Candidate[] = [];
  let position = 0;
  while (position <= normalizedContent.length) {
    const index = normalizedContent.indexOf(normalizedSearch, position);
    if (index === -1) break;
    candidates.push({ value: content.slice(index, index + search.length) });
    position = index + Math.max(normalizedSearch.length, 1);
  }
  return candidates;
}

/** 剥掉模型从 Read 输出带回来的「行号: / 行号\t」前缀；任一行不带前缀则整串不适用。 */
function stripReadLineNumberPrefixes(search: string): string | null {
  const lines = search.split("\n");
  const stripped = lines.map((line) => {
    const colonMatch = line.match(/^\d+: (.*)$/);
    if (colonMatch) return colonMatch[1] ?? "";
    const tabMatch = line.match(/^\d+\t(.*)$/);
    if (tabMatch) return tabMatch[1] ?? "";
    return null;
  });
  return stripped.every((line): line is string => line !== null) ? stripped.join("\n") : null;
}

/** 反转义常见字面转义（\n \t \r \" \' \` \\ \$）。 */
function unescapeVisibleCharacters(search: string): string {
  return search.replace(/\\([ntr"'`\\$])/g, (match, token: string) => {
    switch (token) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case '"':
      case "'":
      case "`":
      case "\\":
      case "$":
        return token;
      default:
        return match;
    }
  });
}

function unescapeUnicodeCharacters(search: string): string {
  return search.replace(/(\\\\)|\\u([0-9a-fA-F]{4})/g, (match, escapedBackslash, hex: string) => {
    if (escapedBackslash !== undefined) return match;
    return String.fromCharCode(Number.parseInt(hex, 16));
  });
}

function blockCandidate(lines: string[], startLine: number, lineCount: number): Candidate {
  return { value: lines.slice(startLine, startLine + lineCount).join("\n") };
}

function trimTrailingEmptyLine(lines: string[]): string[] {
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    return lines.slice(0, -1);
  }
  return lines;
}

function removeCommonIndent(lines: string[]): string {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return lines.join("\n");
  const minIndent = Math.min(...nonEmpty.map((line) => line.match(/^[\t ]*/)?.[0].length ?? 0));
  return lines.map((line) => (line.trim().length === 0 ? line : line.slice(minIndent))).join("\n");
}

function averageMiddleSimilarity(actual: string[], expected: string[]): number {
  if (actual.length <= 2) return 1;
  let total = 0;
  let count = 0;
  for (let index = 1; index < actual.length - 1; index += 1) {
    total += lineSimilarity(actual[index]!.trim(), expected[index]!.trim());
    count += 1;
  }
  return count === 0 ? 1 : total / count;
}

function lineSimilarity(left: string, right: string): number {
  if (left === right) return 1;
  const maxLength = Math.max(left.length, right.length);
  if (maxLength === 0) return 1;
  return 1 - levenshtein(left, right) / maxLength;
}

function levenshtein(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const cost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
      current[rightIndex] = Math.min(
        previous[rightIndex]! + 1,
        current[rightIndex - 1]! + 1,
        previous[rightIndex - 1]! + cost,
      );
    }
    previous.splice(0, previous.length, ...current);
  }
  return previous[right.length] ?? 0;
}

function normalizeQuotes(value: string): string {
  return value
    .replaceAll(LEFT_SINGLE_CURLY_QUOTE, "'")
    .replaceAll(RIGHT_SINGLE_CURLY_QUOTE, "'")
    .replaceAll(LEFT_DOUBLE_CURLY_QUOTE, '"')
    .replaceAll(RIGHT_DOUBLE_CURLY_QUOTE, '"');
}

function applyCurlyDoubleQuotes(value: string): string {
  return [...value]
    .map((char, index, chars) => {
      if (char !== '"') return char;
      return isOpeningQuoteContext(chars, index)
        ? LEFT_DOUBLE_CURLY_QUOTE
        : RIGHT_DOUBLE_CURLY_QUOTE;
    })
    .join("");
}

function applyCurlySingleQuotes(value: string): string {
  return [...value]
    .map((char, index, chars) => {
      if (char !== "'") return char;
      const previous = chars[index - 1];
      const next = chars[index + 1];
      if (isLetter(previous) && isLetter(next)) {
        return RIGHT_SINGLE_CURLY_QUOTE;
      }
      return isOpeningQuoteContext(chars, index)
        ? LEFT_SINGLE_CURLY_QUOTE
        : RIGHT_SINGLE_CURLY_QUOTE;
    })
    .join("");
}

function isOpeningQuoteContext(chars: string[], index: number): boolean {
  if (index === 0) return true;
  const previous = chars[index - 1];
  return (
    previous === " " ||
    previous === "\t" ||
    previous === "\n" ||
    previous === "\r" ||
    previous === "(" ||
    previous === "[" ||
    previous === "{" ||
    previous === "—" ||
    previous === "–"
  );
}

function isLetter(value: string | undefined): boolean {
  return value !== undefined && /\p{L}/u.test(value);
}

/** 按原文 LF/CRLF 出现占比判定写回行尾风格（CRLF 占多即 CRLF）。 */
export function detectLineEndings(content: string): "LF" | "CRLF" {
  let crlfCount = 0;
  let lfCount = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== "\n") continue;
    if (index > 0 && content[index - 1] === "\r") {
      crlfCount += 1;
    } else {
      lfCount += 1;
    }
  }
  return crlfCount > lfCount ? "CRLF" : "LF";
}
