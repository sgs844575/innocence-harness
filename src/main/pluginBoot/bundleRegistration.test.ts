import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { inspectPlugin } from "@innocenceharness/harness-plugin-catalog";
import { SkillsPlugin } from "@innocenceharness/harness-skills";
import { createEcosystemAdapterPlugin } from "./ecosystemAdapter";

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "bundle-registration-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function write(relative: string, body: string) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, "utf8");
}

async function register() {
  const ctx = new Context();
  const fiber = await ctx.plugin(SkillsPlugin);
  const warnings: Record<string, unknown>[] = [];
  try {
    await createEcosystemAdapterPlugin("bundle", root, (_level, _channel, detail) => warnings.push(detail)).apply(ctx);
    const entries = await Promise.all(ctx.skills.all().map(async (skill) => [skill.name, await skill.loadBody()]));
    return { entries, warnings };
  } finally { await fiber.dispose(); }
}

describe("bundle preview and session agreement", () => {
  it("keeps the first registered skill ahead of a bare command with the same name", async () => {
    await write("plugin.json", JSON.stringify({ name: "bundle" }));
    await write("skills/review/SKILL.md", "---\nname: review\ndescription: Review\n---\nSkill body.");
    await write("commands/review.md", "Command body.");
    expect(await inspectPlugin(root)).toMatchObject({
      components: ["skills"],
      loadable: [{ kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" }],
      skipped: [{ kind: "command", file: "commands/review.md", reason: "name-collision" }],
    });
    expect((await register()).entries).toEqual([["review", "Skill body."]]);
  });

  it.each([
    { skills: "removed", reason: "missing-component" },
    { skills: { path: "invalid" }, reason: "invalid-config" },
  ])("loads a valid command despite a $reason skill declaration", async ({ skills, reason }) => {
    await write("plugin.json", JSON.stringify({ name: "bundle", skills }));
    await write("commands/review.md", "Command body.");
    expect(await inspectPlugin(root)).toMatchObject({
      installable: true, components: ["commands"], loadable: [{ invocation: "/review" }],
      skipped: [{ kind: "skills", reason }],
    });
    const { entries, warnings } = await register();
    expect(entries).toEqual([["review", "Command body."]]);
    expect(warnings).toContainEqual(expect.objectContaining({ component: "skills", reason }));
  });

  it("preserves a valid command path in a list containing missing and malformed paths", async () => {
    await write("plugin.json", JSON.stringify({ name: "bundle", commands: ["removed", false, "extras"] }));
    await write("extras/check.md", "Check changes.");
    const preview = await inspectPlugin(root);
    expect(preview.loadable).toEqual([{ kind: "command", invocation: "/check", file: "extras/check.md" }]);
    expect(preview.skipped?.map((row) => row.reason).sort()).toEqual(["invalid-config", "missing-component"]);
    expect((await register()).entries).toEqual([["check", "Check changes."]]);
  });

  it("does not mask an unsafe path behind a missing declaration", async () => {
    await write("plugin.json", JSON.stringify({ name: "bundle", skills: ["removed", "../outside"] }));
    await write("commands/review.md", "Command body.");
    expect(await inspectPlugin(root)).toMatchObject({ installable: false, blocked: "unsafe-path" });
    await expect(register()).rejects.toThrow("Path leaves the plugin root.");
  });
});
