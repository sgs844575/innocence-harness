import path from "node:path";
import { lstat, readFile, readdir } from "node:fs/promises";
import { validateSkillFile } from "@innocenceharness/harness-skills";
import { exists, json, record, safePath, string, within } from "./files";
import { resolveManifest } from "./manifest";
import type { InstallBlockReason, LoadableComponent, PluginMetadata, SkippedComponent } from "./protocol";
import { readBundleServers } from "./bundleServers";
import { readBundleAgents } from "./bundleAgents";
import { readBundleHooks } from "./bundleHooks";
import { readBundleLanguageServers } from "./bundleLanguageServers";

import { manifestCandidates as candidates } from "./manifest";
export { manifestCandidates, resolveManifest, type ManifestSelection } from "./manifest";

/** @deprecated 使用 manifestCandidates；保留旧导出以兼容既有宿主扫描。 */
export const bundleManifests = candidates;

export async function bundleManifest(root: string): Promise<Record<string, unknown> | undefined> {
  return (await resolveManifest(root))?.manifest;
}
/** 提供回调时，缺失或格式错误的声明逐项跳过。越界路径和链接仍须拒绝。 */
export async function componentFiles(
  root: string, kind: "skills" | "commands" | "agents", manifest?: Record<string, unknown>,
  onSkip?: (reason: "missing-component" | "invalid-config") => void,
): Promise<string[]> {
  const config = manifest?.[kind];
  const declarations: unknown[] = config === undefined ? [] : Array.isArray(config) ? config : [config];
  const configured = new Set<string>();
  for (const value of declarations) {
    if (typeof value !== "string" || !value.trim()) {
      if (!onSkip) throw new Error(`Invalid ${kind} component paths.`);
      onSkip("invalid-config");
      continue;
    }
    // 同一目录的隐式默认路径与显式 ./ 路径只扫描一次。
    if (path.isAbsolute(value)) throw new Error("Invalid relative path.");
    configured.add(path.relative(root, within(root, value)).split(path.sep).join("/") || ".");
  }
  if (declarations.length && !configured.size) return [];
  const paths = new Set<string>();
  const visit = async (relative: string): Promise<void> => {
    const file = within(root, relative);
    if (!await exists(file)) {
      if (relative === kind && !configured.has(kind)) return;
      if (!onSkip) throw new Error(`Missing ${kind} component: ${relative}`);
      onSkip("missing-component");
      return;
    }
    await safePath(root, relative);
    const info = await lstat(file);
    if (info.isSymbolicLink()) throw new Error("Component paths cannot contain symbolic links.");
    if (info.isFile()) {
      if (kind === "skills" ? path.basename(file) === "SKILL.md" : file.endsWith(".md")) paths.add(relative);
      return;
    }
    for (const entry of await readdir(file, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error("Component paths cannot contain symbolic links.");
      if (entry.isDirectory() || entry.isFile()) await visit(`${relative}/${entry.name}`);
    }
  };
  for (const relative of new Set([kind, ...configured])) await visit(relative);
  return [...paths];
}

function unsafePath(error: unknown): boolean {
  const detail = error instanceof Error ? error.message : String(error);
  return /relative path|leaves the plugin root|symbolic links/i.test(detail);
}

/** 预览保持只读：坏技能逐件跳过，路径与必需依赖只形成结构化原因。 */
export async function inspectPlugin(root: string, options?: { existingSkillNames?: ReadonlySet<string> }): Promise<PluginMetadata> {
  const selection = await resolveManifest(root);
  const manifest = selection?.manifest;
  const pkg = record(manifest ?? await json(path.join(root, "package.json")));
  if (!string(pkg.name)) throw new Error("No valid plugin manifest or package descriptor found.");
  const components: string[] = [];
  const unsupported: string[] = [];
  const loadable: LoadableComponent[] = [];
  const skipped: SkippedComponent[] = [];
  let blocked: InstallBlockReason | undefined;
  const componentIssue = (kind: string, file: string | undefined, error: unknown): void => {
    if (unsafePath(error)) {
      blocked = "unsafe-path";
      skipped.push({ kind, file, reason: "unsafe-path" });
    } else if (/^Missing /i.test(error instanceof Error ? error.message : String(error))) skipped.push({ kind, file, reason: "missing-component" });
    else skipped.push({ kind, file, reason: "invalid-config" });
  };
  if (manifest) {
    // 与会话注册顺序一致。坏文件不占用名称，先注册的技能优先于同名命令。
    const registered = new Set(options?.existingSkillNames);
    for (const kind of ["skills", "commands", "agents"] as const) {
      if (kind === "agents") {
        try {
          const agents = await readBundleAgents(root, manifest);
          if (agents.agents.length) {
            components.push(kind);
            for (const agent of agents.agents) loadable.push({ kind, file: `agents/${agent.id}.md` });
          }
          unsupported.push(...agents.issues.map((issue) => `agents: ${issue.detail}`));
        } catch (error) { componentIssue(kind, undefined, error); }
        continue;
      }
      let files: string[];
      try { files = await componentFiles(root, kind, manifest, (reason) => skipped.push({ kind, reason })); }
      catch (error) { componentIssue(kind, undefined, error); continue; }
      if (!files.length) continue;
      const singular = kind === "skills" ? "skill" : "command";
      for (const file of files) {
        let raw: string | null;
        try { raw = await readFile(await safePath(root, file), "utf8"); }
        catch (error) {
          componentIssue(singular, file, error);
          continue;
        }
        const result = validateSkillFile({
          raw, entryName: kind === "skills" ? path.basename(path.dirname(file)) : path.basename(file, ".md"),
          kind: kind === "skills" ? "directory" : "command",
        });
        // 与生态适配器一致：无开头围栏的命令按文件去扩展名注册，坏围栏不降级。
        const degraded = kind === "commands" && !raw.startsWith("---");
        const name = degraded ? path.basename(file, path.extname(file)) : result.facts.name;
        if (!name || (!degraded && !result.loadable)) {
          skipped.push({ kind: singular, file, reason: result.diagnostics.some((diagnostic) => diagnostic.code === "frontmatter-unparseable") ? "frontmatter-unparseable" : "required-empty" });
          continue;
        }
        if (registered.has(name)) {
          skipped.push({ kind: singular, file, reason: "name-collision" });
          continue;
        }
        registered.add(name);
        loadable.push({ kind: singular, file, invocation: `/${name}` });
      }
      if (loadable.some((entry) => entry.kind === singular)) components.push(kind);
    }
    const inspectAggregate = async <T extends { issues: { detail: string }[] }>(kind: LoadableComponent["kind"], read: () => Promise<T>, loaded: (result: T) => boolean): Promise<void> => {
      try {
        const result = await read();
        if (loaded(result)) { components.push(kind); loadable.push({ kind, file: "" }); }
        for (const issue of result.issues) unsupported.push(`${kind}: ${issue.detail}`);
      } catch (error) { componentIssue(kind, undefined, error); }
    };
    await inspectAggregate("mcpServers", () => readBundleServers(root, manifest), (result) => Object.keys(result.servers).length > 0);
    await inspectAggregate("hooks", () => readBundleHooks(root, manifest), (result) => result.hooks.length > 0);
    await inspectAggregate("lspServers", () => readBundleLanguageServers(root, manifest), (result) => Object.keys(result.servers).length > 0);
    for (const [key, fallback] of [["apps", ".app.json"], ["outputStyles", "output-styles"]]) {
      if (manifest[key] !== undefined || await exists(path.join(root, fallback))) unsupported.push(key);
    }
    if (Array.isArray(manifest.dependencies) && manifest.dependencies.length) unsupported.push("dependencies");
  } else {
    if (!await exists(path.join(root, "dist/index.js"))) unsupported.push("buildRequired");
    else {
      try { await safePath(root, "dist/index.js"); components.push("runtime"); loadable.push({ kind: "runtime", file: "dist/index.js" }); }
      catch (error) { componentIssue("runtime", "dist/index.js", error); }
    }
  }
  // 保留旧 components 顺序：技能、命令、钩子、语言服务器、服务、子代理。
  const order = ["skills", "commands", "hooks", "lspServers", "mcpServers", "agents"];
  components.sort((left, right) => order.indexOf(left) - order.indexOf(right));
  if (!blocked && !loadable.length) blocked = "no-components";
  if (Array.isArray(manifest?.dependencies) && manifest.dependencies.length && blocked !== "unsafe-path") blocked = "required-dependency";
  const ui = record(pkg.interface);
  return {
    name: string(pkg.name), title: string(ui.displayName) || string(pkg.name), description: string(ui.shortDescription) || string(pkg.description), version: string(pkg.version) || "unversioned", format: manifest ? "bundle" : "native",
    components, unsupported, installable: components.length > 0 && !unsupported.includes("dependencies") && !blocked,
    ...(selection && { manifest: { chosen: selection.chosen, candidates: selection.candidates, ignored: selection.ignored } }), loadable, skipped, ...(blocked && { blocked }),
  };
}
