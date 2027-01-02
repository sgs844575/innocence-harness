import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveSkillPriority } from "@innocenceharness/harness-skills";
import { scanSkillDiagnostics } from "../src/validationScan";

const markdown = (meta: string, body = "body") => `---\n${meta}\n---\n${body}`;
let root = "";
let projectDir = "";
let userDir = "";
let commandDir = "";

async function writeSkill(dir: string, entry: string, meta: string, file = "SKILL.md"): Promise<void> {
  const target = path.join(dir, entry);
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, file), markdown(meta), "utf8");
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-skill-validation-"));
  projectDir = path.join(root, "project");
  userDir = path.join(root, "user");
  commandDir = path.join(root, "commands");
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(userDir, { recursive: true });
  await fs.mkdir(commandDir, { recursive: true });
  await writeSkill(projectDir, "review", "name: review\ndescription: Project review");
  await writeSkill(userDir, "review", "name: review\ndescription: User review");
  await writeSkill(projectDir, "broken", "name: [");
  await writeSkill(projectDir, "off", "name: off\ndescription: Disabled skill");
  await fs.writeFile(path.join(projectDir, "off", ".disabled"), "", "utf8");
  await fs.mkdir(path.join(projectDir, "missing-skill"));
  await fs.writeFile(path.join(projectDir, "single.md"), markdown("name: single\ndescription: Single file"), "utf8");
  await fs.writeFile(path.join(projectDir, "ignored.txt"), "not a skill", "utf8");
  await writeSkill(commandDir, "review", "name: review\ndescription: Command review", "SKILL.md");
  await fs.symlink(userDir, path.join(projectDir, "linked"), "junction");
  await writeSkill(projectDir, "requirements", [
    "name: requirements",
    "description: Requirements fixture",
    "compatibility: Requires a project folder",
    "allowed-tools: Read, docs / lookup, absent",
  ].join("\n"));
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("scanSkillDiagnostics", () => {
  it("keeps one layer per root in the supplied priority order", async () => {
    const layers = await scanSkillDiagnostics([
      { dir: projectDir, source: "project" },
      { dir: userDir, source: "user" },
    ]);
    expect(layers).toHaveLength(2);
    expect(layers[0].find((row) => row.name === "review")?.description).toBe("Project review");
    expect(layers[1].find((row) => row.name === "review")?.description).toBe("User review");
    const resolved = resolveSkillPriority(layers);
    expect(resolved.find((row) => row.id === "user:review/SKILL.md")?.state).toBe("shadowed");
  });

  it("returns an empty layer for a missing root without throwing", async () => {
    expect(await scanSkillDiagnostics([{ dir: path.join(root, "missing"), source: "user" }])).toEqual([[]]);
  });

  it("retains blocked, disabled, unreadable, and non-standard entries with diagnostics", async () => {
    const [layer] = await scanSkillDiagnostics([{ dir: projectDir, source: "project" }]);
    expect(layer.find((row) => row.name === "broken")).toMatchObject({
      loadable: false, enabled: true,
      diagnostics: [expect.objectContaining({ code: "frontmatter-unparseable", severity: "error" })],
    });
    expect(layer.find((row) => row.name === "missing-skill")).toMatchObject({ loadable: false });
    expect(layer.find((row) => row.name === "missing-skill")?.managedId).toBeUndefined();
    expect(layer.find((row) => row.name === "off")).toMatchObject({ loadable: true, enabled: false });
    expect(layer.find((row) => row.file === "single.md")).toMatchObject({ loadable: true, enabled: true });
    expect(layer.some((row) => row.file === "ignored.txt")).toBe(false);
  });

  it("keeps display file paths root-relative and ids stable", async () => {
    const [layer] = await scanSkillDiagnostics([{ dir: projectDir, source: "project" }]);
    for (const row of layer) {
      expect(path.isAbsolute(row.file)).toBe(false);
      expect(row.id).toBe(`project:${row.file}`);
      expect(row.file).not.toContain(root);
    }
  });

  it("exempts command and single-file entries from directory-name mismatch", async () => {
    const [commands] = await scanSkillDiagnostics([{ dir: commandDir, source: "command" }]);
    expect(commands[0].diagnostics).toEqual([]);
    const [project] = await scanSkillDiagnostics([{ dir: projectDir, source: "project" }]);
    expect(project.find((row) => row.name === "single")?.diagnostics).toEqual([]);
  });

  it("re-resolves a disabled winner so the lower layer takes over", async () => {
    const disabledProject = path.join(root, "disabled-project");
    await writeSkill(disabledProject, "review", "name: review\ndescription: Disabled winner");
    await fs.writeFile(path.join(disabledProject, "review", ".disabled"), "", "utf8");
    const layers = await scanSkillDiagnostics([
      { dir: disabledProject, source: "project" },
      { dir: userDir, source: "user" },
    ]);
    const resolved = resolveSkillPriority(layers);
    expect(resolved.map((row) => row.state)).toEqual(["disabled", "active"]);
  });

  it("marks only direct owned directories with the IPC management id", async () => {
    const [project] = await scanSkillDiagnostics([{ dir: projectDir, source: "project" }]);
    expect(project.find((row) => row.name === "review")?.managedId).toBe("review");
    expect(project.find((row) => row.name === "off")?.managedId).toBe("off");
    expect(project.find((row) => row.file === "single.md")?.managedId).toBeUndefined();
    expect(project.find((row) => row.file === path.posix.join("linked", "SKILL.md"))?.managedId).toBeUndefined();
    const [user] = await scanSkillDiagnostics([{ dir: userDir, source: "user" }]);
    expect(user.find((row) => row.name === "review")?.managedId).toBe("review");
    const [commands] = await scanSkillDiagnostics([{ dir: commandDir, source: "command" }]);
    expect(commands[0].managedId).toBeUndefined();
  });

  it("classifies declared tools and passes compatibility through with environment facts", async () => {
    const [project] = await scanSkillDiagnostics([{ dir: projectDir, source: "project" }], {
      knownTools: ["Read"], declaredServices: ["docs"],
    });
    expect(project.find((row) => row.name === "requirements")).toMatchObject({
      compatibility: "Requires a project folder",
      allowedTools: [
        { name: "Read", availability: "available" },
        { name: "docs / lookup", availability: "unverified" },
        { name: "absent", availability: "missing" },
      ],
    });
  });

  it("marks every declared tool unverified when environment facts are unavailable", async () => {
    const [project] = await scanSkillDiagnostics([{ dir: projectDir, source: "project" }]);
    expect(project.find((row) => row.name === "requirements")?.allowedTools).toEqual([
      { name: "Read", availability: "unverified" },
      { name: "docs / lookup", availability: "unverified" },
      { name: "absent", availability: "unverified" },
    ]);
  });

  it("namespaces same-source roots and resolves the correct shadow winner", async () => {
    const otherCommands = path.join(root, "other-commands");
    await writeSkill(otherCommands, "review", "name: review\ndescription: Other command review");
    const layers = await scanSkillDiagnostics([
      { dir: commandDir, source: "command", key: "project-command" },
      { dir: otherCommands, source: "command", key: "user-command" },
    ]);
    expect(layers[0][0].id).toBe("project-command:review/SKILL.md");
    expect(layers[1][0].id).toBe("user-command:review/SKILL.md");
    expect(resolveSkillPriority(layers)[1]).toMatchObject({
      id: "user-command:review/SKILL.md", state: "shadowed", shadowedBy: "project-command:review/SKILL.md",
    });
    const [defaultKey] = await scanSkillDiagnostics([{ dir: commandDir, source: "command" }]);
    expect(defaultKey[0].id).toBe("command:review/SKILL.md");
  });
});
