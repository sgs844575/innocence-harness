import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { bundleManifest, inspectPlugin, manifestCandidates, resolveManifest } from "../src/index";

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "manifest-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
async function write(file: string, body: string | object) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), typeof body === "string" ? body : JSON.stringify(body), "utf8");
}

describe("standard manifest selection", () => {
  it("keeps the documented candidate order", () => {
    expect(manifestCandidates).toEqual([".codex-plugin/plugin.json", ".claude-plugin/plugin.json", "plugin.json"]);
  });

  it("selects the sub-directory manifest and reports all ignored candidates without merging", async () => {
    await write("plugin.json", { name: "root-only", title: "root" });
    await write(".claude-plugin/plugin.json", { name: "second", title: "second" });
    await write(".codex-plugin/plugin.json", { name: "first", title: "first" });
    const selection = await resolveManifest(root);
    expect(selection).toEqual({ chosen: manifestCandidates[0], candidates: [...manifestCandidates], ignored: [...manifestCandidates.slice(1)], manifest: { name: "first", title: "first" } });
    expect(await bundleManifest(root)).toEqual(selection?.manifest);
  });

  it("keeps the sub-directory manifest ahead of a root manifest", async () => {
    await write(".claude-plugin/plugin.json", { name: "second" });
    await write("plugin.json", { name: "root" });
    expect(await resolveManifest(root)).toMatchObject({ chosen: ".claude-plugin/plugin.json", ignored: ["plugin.json"] });
  });

  it("recognizes a root-only bundle and exposes its relative paths", async () => {
    await write("plugin.json", { name: "root-bundle", version: "2.3.4", skills: "skills" });
    await write("skills/review/SKILL.md", "---\nname: review\ndescription: Review changes\n---\nReview.");
    expect(await resolveManifest(root)).toMatchObject({ chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] });
    expect(await inspectPlugin(root)).toMatchObject({
      format: "bundle", version: "2.3.4", installable: true,
      manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] },
      loadable: [{ kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" }],
    });
  });

  it("does not fall through when the chosen manifest is invalid", async () => {
    await write("plugin.json", { name: "root" });
    await write(".codex-plugin/plugin.json", "{ invalid json");
    await expect(resolveManifest(root)).rejects.toThrow();
    await expect(bundleManifest(root)).rejects.toThrow();
    await expect(inspectPlugin(root)).rejects.toThrow();
  });

  it("leaves a native package unchanged when no bundle manifest exists", async () => {
    await write("package.json", { name: "native-extension", version: "1.0.0" });
    await write("dist/index.js", "export default {};");
    expect(await resolveManifest(root)).toBeUndefined();
    expect(await inspectPlugin(root)).toEqual({
      name: "native-extension", title: "native-extension", description: "", version: "1.0.0", format: "native",
      components: ["runtime"], unsupported: [], installable: true,
      loadable: [{ kind: "runtime", file: "dist/index.js" }], skipped: [],
    });
  });
});
