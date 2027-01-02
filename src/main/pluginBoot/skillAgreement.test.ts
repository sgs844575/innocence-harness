import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSession, DEFAULT_SETTINGS, type HarnessSettings } from "@innocenceharness/harness-electron";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { createSessionComposition } from "./sessionComposition";
import { stagingBootPaths } from "../staging-paths";
import { createSkillValidationHost } from "../skillValidationHost";
import { projectSkillCatalog } from "./sessionComposition";
import { builtinSkills } from "@innocenceharness/plugin-builtin-skills";
import { scanSkillCatalog } from "@innocenceharness/plugin-skills";

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "skill-agreement-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe.skipIf(!existsSync(stagingBootPaths().kernelPath))("root bundle skill agreement", () => {
  it("registers in a new session, disappears when toggled off, and is shadowed by the project copy", async () => {
    const workspace = path.join(root, "workspace");
    const userPlugins = path.join(root, "plugins");
    const plugin = path.join(userPlugins, "installed-example");
    await mkdir(path.join(plugin, "skills", "review"), { recursive: true });
    await mkdir(path.join(plugin, "skills", "plugin-only"), { recursive: true });
    await writeFile(path.join(plugin, "plugin.json"), JSON.stringify({ name: "standard-bundle" }), "utf8");
    await writeFile(path.join(plugin, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Plugin review\n---\nPlugin review body.", "utf8");
    await writeFile(path.join(plugin, "skills", "plugin-only", "SKILL.md"), "---\nname: plugin-only\ndescription: Plugin only\n---\nPlugin only body.", "utf8");
    const projectSkill = path.join(workspace, ".innocence", "skills", "review");
    await mkdir(projectSkill, { recursive: true });
    await writeFile(path.join(projectSkill, "SKILL.md"), "---\nname: review\ndescription: Project review\n---\nProject review body.", "utf8");

    const composition = createSessionComposition({
      resolvePaths: stagingBootPaths,
      getWorkspaceRoot: () => workspace,
      getUserPluginRoot: () => userPlugins,
      getMemoryUserRoot: () => path.join(root, "state"),
      getPluginDataRoot: () => path.join(root, "data"),
      enableHmrWatcher: false,
      log: () => {},
    });
    const settings: HarnessSettings = {
      ...DEFAULT_SETTINGS, workspaceRoot: workspace, computerEnabled: false,
      profiles: [], activeProfileId: "__mock__", activeModel: "mock", pluginToggles: {},
    };
    const validation = createSkillValidationHost({
      workspaceRoot: () => workspace,
      userDataRoot: () => path.join(root, "state"),
      builtinRoot: () => stagingBootPaths().builtinRoot,
      pluginRoot: () => userPlugins,
      settings: () => settings,
      inventory: () => composition.pluginInventory({ workspaceRoot: workspace, userToggles: settings.pluginToggles }),
    });
    const observe = async (prompt: string) => {
      const chats: unknown[] = [];
      const boot = await composition.ensureBoot();
      const session = await AgentSession.create({
        scope: boot.createSessionScope(), spine: boot.spine,
        plugins: await composition.composePlugins(workspace, settings.pluginToggles, settings),
        provider: createMockProvider({ turns: [{ text: "done" }], onChat: (request) => chats.push(request) }),
        workspaceRoot: workspace, permission: { mode: "auto", decider: { ask: async () => "deny" } }, logger: () => {},
      });
      try {
        await session.run(prompt);
        return JSON.stringify(chats);
      } finally { await session.dispose(); }
    };
    try {
      const enabled = await observe("/plugin-only");
      expect(enabled).toContain("Plugin only body.");
      const shadowed = await observe("/review");
      expect(shadowed).toContain("Project review body.");
      expect(shadowed).not.toContain("Plugin review body.");
      const names = await validation.names();
      expect(names).toContain("plugin-only");
      expect(names).toContain("review");
      expect(names).not.toContain("computer-control");

      settings.pluginToggles = { "installed-example": false };
      const disabled = await observe("/plugin-only");
      expect(disabled).not.toContain("Plugin only body.");
      const disabledNames = await validation.names();
      expect(disabledNames).not.toContain("plugin-only");
      expect(disabledNames).toContain("review");

      settings.pluginToggles = {};
      await expect(validation.names()).resolves.toContain("plugin-only");
      await rm(plugin, { recursive: true });
      const uninstalled = await observe("/plugin-only");
      expect(uninstalled).not.toContain("Plugin only body.");
      expect(await validation.names()).not.toContain("plugin-only");
      const catalog = async () => projectSkillCatalog(builtinSkills, await scanSkillCatalog([
        path.join(workspace, ".innocence", "skills"), path.join(root, "state", "skills"),
        path.join(workspace, ".innocence", "commands"), path.join(root, "state", "commands"),
      ]));
      expect((await catalog()).some((row) => row.name === "plugin-only")).toBe(false);
    } finally { await composition.disposePluginBoot(); }
  }, 60_000);
});
