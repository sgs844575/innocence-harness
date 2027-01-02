import { parse as parseYaml } from "yaml";

/** 技能名只在这里声明一次，调用正则与校验共享同一字符类。 */
const SKILL_NAME_PATTERN = "[a-zA-Z0-9_-]+";
export const SKILL_INVOCATION_RE = new RegExp(`^/(${SKILL_NAME_PATTERN})\\s*([\\s\\S]*)$`);

export interface ParsedSkillFile {
  name: string;
  description: string;
  body: string;
}

export type SkillFrontmatterResult =
  | { meta: Record<string, unknown>; body: string }
  | { failure: "frontmatter-unparseable" };

/**
 * Parses a SKILL.md file: `---`-delimited YAML frontmatter (name,
 * description), body after the closing fence. Malformed frontmatter
 * degrades to null — the entry is skipped, never fatal.
 */
export function parseSkillMarkdown(raw: string): ParsedSkillFile | null {
  const result = parseSkillFrontmatter(raw);
  if ("failure" in result) return null;
  const name = stringField(result.meta, "name");
  const description = stringField(result.meta, "description");
  if (!name || !description) return null;
  return { name, description, body: result.body.trim() };
}

/** 低层文件头解析：只报告围栏或 YAML 失败，必填字段由上层校验区分。 */
export function parseSkillFrontmatter(raw: string): SkillFrontmatterResult {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { failure: "frontmatter-unparseable" };
  let meta: unknown;
  try {
    meta = parseYaml(match[1]);
  } catch {
    return { failure: "frontmatter-unparseable" };
  }
  const fields = typeof meta === "object" && meta !== null ? meta as Record<string, unknown> : {};
  return { meta: fields, body: match[2] };
}

function stringField(meta: Record<string, unknown>, key: string): string | undefined {
  const value = meta[key];
  return typeof value === "string" ? value.trim() : undefined;
}

/** 名称能否按调用语法原样往返；不改变加载结论，只用于交互提示。 */
export function isSkillInvocable(name: string): boolean {
  const invocation = SKILL_INVOCATION_RE.exec(`/${name}`);
  return invocation?.[1] === name;
}
