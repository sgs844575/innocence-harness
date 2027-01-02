// QA 独立验证（G-17 · 第二轮）：F-4 一致性——同一 bundle 由目录 inspectPlugin
// 检查得到的可加载名，与运行时生态适配器实际注册的技能名逐一相同。
// 覆盖：无文件头命令降级可加载、有围栏但坏文件头跳过、仅裸命令的 bundle 可安装。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspectPlugin } from "@innocenceharness/harness-plugin-catalog";
import { createEcosystemAdapterPlugin } from "./ecosystemAdapter";

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "skill-command-agreement-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const write = async (relative: string, value: string) => {
  const file = path.join(root, relative); await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, value, "utf8");
};
async function registeredNames(): Promise<string[]> {
  const names: string[] = [];
  await createEcosystemAdapterPlugin("agreement", root, () => {}).apply({ skills: { register: (skill: { name: string }) => names.push(skill.name) } } as never);
  return names.sort();
}
const loadableNames = async () => (await inspectPlugin(root)).loadable?.filter((c) => c.kind === "skill" || c.kind === "command").map((c) => c.invocation!.slice(1)).sort() ?? [];

describe("QA F-4 catalog inspection agrees with runtime registration", () => {
  it("degrades a bare command to a filename skill in both catalog and runtime", async () => {
    await write("plugin.json", JSON.stringify({ name: "bare-cmd", commands: "commands" }));
    await write("commands/release.md", "Run the release command.");
    expect(await loadableNames()).toEqual(["release"]);
    expect(await registeredNames()).toEqual(["release"]);
  });

  it("skips a fenced-but-malformed command in both catalog and runtime", async () => {
    await write("plugin.json", JSON.stringify({ name: "bad-fence", commands: "commands" }));
    await write("commands/broken.md", "---\nname: [unterminated\n---\nBroken.");
    const inspected = await inspectPlugin(root);
    expect(inspected.loadable ?? []).toEqual([]);
    expect(inspected.skipped).toEqual([{ kind: "command", file: "commands/broken.md", reason: "frontmatter-unparseable" }]);
    expect(inspected.blocked).toBe("no-components");
    expect(await registeredNames()).toEqual([]);
  });

  it("agrees on a mixed bundle of good skill, named command, bare command and broken fence", async () => {
    await write("plugin.json", JSON.stringify({ name: "mixed", skills: "skills", commands: "commands" }));
    await write("skills/good/SKILL.md", "---\nname: good\ndescription: Good skill\n---\nGood.");
    await write("commands/named.md", "---\nname: custom-name\ndescription: Named command\n---\nNamed body.");
    await write("commands/bare.command.md", "Bare command body.");
    await write("commands/broken.md", "---\nname: [unterminated\n---\nBroken.");
    const catalog = await loadableNames();
    const runtime = await registeredNames();
    expect(catalog).toEqual(["bare.command", "custom-name", "good"]);
    expect(runtime).toEqual(catalog);
  });

  it("keeps a bare-command-only bundle installable in the catalog", async () => {
    await write("plugin.json", JSON.stringify({ name: "bare-only", commands: "commands" }));
    await write("commands/only.md", "Only command body.");
    const inspected = await inspectPlugin(root);
    expect(inspected).toMatchObject({ components: ["commands"], installable: true });
    expect(inspected.blocked).toBeUndefined();
    expect(await registeredNames()).toEqual(["only"]);
  });

  it("does not degrade a skill file without frontmatter in either path", async () => {
    await write("plugin.json", JSON.stringify({ name: "bare-skill", skills: "skills" }));
    await write("skills/review/SKILL.md", "Review the current changes.");
    const inspected = await inspectPlugin(root);
    expect(inspected.loadable ?? []).toEqual([]);
    expect(inspected.skipped).toEqual([{ kind: "skill", file: "skills/review/SKILL.md", reason: "frontmatter-unparseable" }]);
    expect(await registeredNames()).toEqual([]);
  });
});
