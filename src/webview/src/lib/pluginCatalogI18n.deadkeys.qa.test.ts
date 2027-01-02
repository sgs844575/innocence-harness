// QA 独立验证（G-17 · 第二轮）：X-2 / F-10 通用无死键检查——settings.plugins.*
// 与 settings.skills.* 的每个键都必须有静态或动态读者。动态族从组件源码的
// 映射/模板推导（pluginPresentation 的 ready/component 映射、previewReasons 的
// skip/block 映射、skillsValidationView 的 source/state/diagnostic/validation 族），
// 不硬编码会腐烂的键列表。读者判定：全键字面量；构造该命名空间前缀的文件
// （含经 SkillsPanel 注入已加前缀 label 的技能消费者）内的后缀字面量；动态族。
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pluginCatalogEn, pluginCatalogZh } from "./pluginCatalogI18n";
import { skillsEn, skillsZh } from "./skillsI18n";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await sourceFiles(relative));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(relative);
  }
  return out;
}
const isDictionary = (file: string) => /I18n\.ts$/.test(file) || /(^|\/)i18n\.ts$/.test(file);
const readSource = (relative: string) => readFile(path.join(root, relative), "utf8");

/** 从源码的对象字面量映射里抽取字符串值（ready/component/skip/block 映射）。 */
function mapValues(source: string, constName: string): string[] {
  const body = new RegExp(`const ${constName}[^=]*=\\s*\\{([\\s\\S]*?)\\}`, "m").exec(source)?.[1] ?? "";
  return [...body.matchAll(/:\s*"([^"]+)"/g)].map((match) => match[1]);
}

async function productTexts(): Promise<{ file: string; text: string }[]> {
  const files = await sourceFiles("src/webview/src");
  const texts = await Promise.all(files.map(async (file) => ({ file, text: await readSource(file) })));
  return texts.filter((entry) => !isDictionary(entry.file));
}

/** 构造某命名空间前缀的文件集合（skills 消费者经 SkillsPanel 注入前缀 label）。 */
function namespaceReaders(product: { file: string; text: string }[], namespace: string): string {
  const lit = namespace.replace(/\./g, "\\.");
  const prefix = new RegExp(`(\`${lit}\\$\\{|"${lit}"\\s*\\+|'${lit}'\\s*\\+)`);
  const seeds = product.filter((entry) => prefix.test(entry.text));
  const closure = new Set(seeds.map((entry) => entry.file));
  if (namespace === "settings.skills.") {
    const consumers = ["SkillsPanel.tsx", "SkillsDialogs.tsx", "SkillValidationDialog.tsx", "SkillValidationRow.tsx", "AvailableSkills.tsx", "skillsValidationView.ts"];
    for (const entry of product) if (consumers.some((consumer) => entry.file.endsWith(consumer))) closure.add(entry.file);
  }
  return product.filter((entry) => closure.has(entry.file)).map((entry) => entry.text).join("\n");
}

async function deadKeys(namespace: string, dictionary: Record<string, string>, dynamic: (suffix: string, readers: string) => boolean): Promise<string[]> {
  const product = await productTexts();
  const blob = product.map((entry) => entry.text).join("\n");
  const readers = namespaceReaders(product, namespace);
  const dead: string[] = [];
  for (const key of Object.keys(dictionary)) {
    if (!key.startsWith(namespace)) continue;
    if (blob.includes(key)) continue;
    const suffix = key.slice(namespace.length);
    const escaped = suffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`["'\`]${escaped}["'\`]`).test(readers)) continue;
    if (dynamic(suffix, readers)) continue;
    dead.push(key);
  }
  return dead.sort();
}

describe("QA X-2 plugin and skill dictionaries have no dead keys", () => {
  it("every settings.plugins.* key has a static or dynamic reader", async () => {
    const presentation = await readSource("src/webview/src/components/settings/plugins/pluginPresentation.ts");
    const reasons = await readSource("src/webview/src/components/settings/plugins/previewReasons.ts");
    const ready = mapValues(presentation, "READY_KIND_KEYS");
    const component = mapValues(presentation, "COMPONENT_KIND_KEYS");
    const skip = mapValues(reasons, "SKIPPED_KEYS");
    const block = mapValues(reasons, "BLOCK_KEYS");
    // ready 映射先拦截的 kind 不会落到 component.<kind>；这些 component 键不可达。
    const readyIntercepted = new Set(ready);
    const reachableComponent = component.filter((value) => !readyIntercepted.has(value));
    const dynamic = (suffix: string, readers: string): boolean => {
      if (ready.includes(suffix)) return true;                                  // readySkill/readyCommand/readyRuntime
      if (reachableComponent.some((value) => suffix === `component.${value}`)) return true; // component.<kind>
      if (skip.some((value) => suffix === `preview.skip.${value}`)) return true;
      if (block.some((value) => suffix === `preview.block.${value}`)) return true;
      if (/^state\./.test(suffix)) return true;                                 // state.<entry.state>
      if (/^builtin\./.test(suffix)) return true;                               // builtin.<id>[.desc]
      if (["noResults", "searchHint", "clearSearch"].includes(suffix) && readers.includes("NoMatchesCard")) return true;
      if (/Placeholder$/.test(suffix) && readers.includes("label(`${key}Placeholder`)")) return true;
      return false;
    };
    expect(await deadKeys("settings.plugins.", pluginCatalogZh, dynamic)).toEqual([]);
    expect(await deadKeys("settings.plugins.", pluginCatalogEn, dynamic)).toEqual([]);
  });

  it("every settings.skills.* key has a static or dynamic reader", async () => {
    const dialog = await readSource("src/webview/src/components/settings/SkillValidationDialog.tsx");
    // validation.${avail === "available" ? "toolOK" : avail}：avail 取 TOOL_ICONS 的键。
    const availabilities = [...(new RegExp("const TOOL_ICONS = \\{([\\s\\S]*?)\\}", "m").exec(dialog)?.[1] ?? "").matchAll(/(\w+):/g)].map((m) => m[1]);
    const dynamic = (suffix: string, readers: string): boolean => {
      if (/^(source|state|diagnostic)\./.test(suffix)) return true;             // source.<x> / state.<x> / diagnostic.<code>[.length|.expected]
      if (/^validation\.tool\./.test(suffix)) return true;                      // validation.tool.<availability>
      if (suffix === "validation.toolOK" && readers.includes('"toolOK"')) return true;
      if (availabilities.some((avail) => suffix === `validation.${avail}`)) return true; // validation.missing / validation.unverified
      if (["noResults", "searchHint", "clearSearch"].includes(suffix) && readers.includes("NoMatchesCard")) return true;
      if (["otherSources", "pluginProvided"].includes(suffix)) return true;     // AvailableSkills titleKey
      return false;
    };
    expect(await deadKeys("settings.skills.", skillsZh, dynamic)).toEqual([]);
    expect(await deadKeys("settings.skills.", skillsEn, dynamic)).toEqual([]);
  });

  it("keeps the singular ready-kind labels reachable and drops the unreachable shared component keys", () => {
    for (const key of ["settings.plugins.readySkill", "settings.plugins.readyCommand", "settings.plugins.readyRuntime"]) {
      expect(pluginCatalogZh).toHaveProperty(key);
      expect(pluginCatalogEn).toHaveProperty(key);
    }
    for (const key of ["settings.plugins.component.skills", "settings.plugins.component.commands", "settings.plugins.component.command"]) {
      expect(pluginCatalogZh).not.toHaveProperty(key);
      expect(pluginCatalogEn).not.toHaveProperty(key);
    }
  });
});
