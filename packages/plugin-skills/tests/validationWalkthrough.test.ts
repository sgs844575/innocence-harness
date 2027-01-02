// QA 独立验证（G-17）：用真实临时根走查 AC-1 的同名接管，并核对
// managedId 指向的目录与启停 IPC 实际操作的是同一份文件。
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveSkillPriority, type ResolvedSkillRow } from "@innocenceharness/harness-skills";
import { scanSkillCatalog } from "../src";
import { setSkillEnabled, removeManagedSkill } from "../src/management";
import { scanSkillDiagnostics, type SkillScanRoot } from "../src/validationScan";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });

async function tree() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-import-walkthrough-"));
  roots.push(root);
  const project = path.join(root, "workspace", ".innocence", "skills");
  const user = path.join(root, "user", "skills");
  for (const [dir, description] of [[project, "Project review body"], [user, "User review body"]] as const) {
    await fs.mkdir(path.join(dir, "review"), { recursive: true });
    await fs.writeFile(path.join(dir, "review", "SKILL.md"), `---\nname: review\ndescription: ${description}\n---\n${description}.`, "utf8");
  }
  const scanRoots: SkillScanRoot[] = [{ dir: project, source: "project" }, { dir: user, source: "user" }];
  return { root, project, user, scanRoots };
}
const report = async (scanRoots: readonly SkillScanRoot[]) => resolveSkillPriority(await scanSkillDiagnostics(scanRoots));
const row = (rows: ResolvedSkillRow[], id: string) => rows.find((entry) => entry.id === id)!;

describe("AC-1 same-name walkthrough with real roots", () => {
  it("keeps the project copy effective and the user copy present with its own source", async () => {
    const { scanRoots } = await tree();
    const rows = await report(scanRoots);
    expect(rows.map((entry) => [entry.id, entry.source, entry.state])).toEqual([
      ["project:review/SKILL.md", "project", "active"],
      ["user:review/SKILL.md", "user", "shadowed"],
    ]);
    expect(row(rows, "user:review/SKILL.md")).toMatchObject({ shadowedBy: "project:review/SKILL.md", description: "User review body" });
    expect(rows.map((entry) => entry.managedId)).toEqual(["review", "review"]);
    // 运行时的注册结论与报表一致：加载器只注册先到的项目副本。
    expect(await scanSkillCatalog(scanRoots.map((entry) => entry.dir))).toEqual([{ name: "review", description: "Project review body" }]);
  });

  it("hands over to the user copy after the project managedId is disabled, keeping the project row and its source", async () => {
    const { project, user, scanRoots } = await tree();
    const before = await report(scanRoots);
    // 界面只发 managedId；这里用既有启停 IPC 的实现作用于项目根。
    await setSkillEnabled(project, row(before, "project:review/SKILL.md").managedId!, false);
    const after = await report(scanRoots);
    expect(after.map((entry) => [entry.id, entry.source, entry.state])).toEqual([
      ["project:review/SKILL.md", "project", "disabled"],
      ["user:review/SKILL.md", "user", "active"],
    ]);
    expect(row(after, "project:review/SKILL.md")).toMatchObject({ description: "Project review body", managedId: "review" });
    expect(row(after, "project:review/SKILL.md").shadowedBy).toBeUndefined();
    expect(await fs.stat(path.join(user, "review", ".disabled")).catch(() => null)).toBeNull();
    expect(await scanSkillCatalog(scanRoots.map((entry) => entry.dir))).toEqual([{ name: "review", description: "User review body" }]);
  });

  it("restores the project winner on re-enable without touching the user copy", async () => {
    const { project, user, scanRoots } = await tree();
    await setSkillEnabled(project, "review", false);
    await setSkillEnabled(project, "review", true);
    expect((await report(scanRoots)).map((entry) => entry.state)).toEqual(["active", "shadowed"]);
    expect(await fs.readFile(path.join(user, "review", "SKILL.md"), "utf8")).toContain("User review body");
    expect(await scanSkillCatalog(scanRoots.map((entry) => entry.dir))).toEqual([{ name: "review", description: "Project review body" }]);
  });

  it("removes only the addressed managed copy and leaves the same-name sibling intact", async () => {
    const { project, user, scanRoots } = await tree();
    await removeManagedSkill(project, "review");
    const rows = await report(scanRoots);
    expect(rows.map((entry) => [entry.id, entry.state])).toEqual([["user:review/SKILL.md", "active"]]);
    expect(await fs.readFile(path.join(user, "review", "SKILL.md"), "utf8")).toContain("User review body");
  });
});
