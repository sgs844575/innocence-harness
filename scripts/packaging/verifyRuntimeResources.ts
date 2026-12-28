import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse, type DefaultTreeAdapterTypes } from "parse5";

const { extractFile, statFile, uncache } = createRequire(import.meta.url)("@electron/asar") as typeof import("@electron/asar");
const scope = "@innocenceharness";
const main = ".vite/build/main.js";

function safeSegment(value: string): boolean {
  return !!value && !/[\x00-\x1f<>:"/\\|?*]|[. ]$/.test(value)
    && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(value);
}

function safeName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9_][a-z0-9_.-]*$/i.test(value) && safeSegment(value);
}

function directory(file: string) {
  if (!lstatSync(file).isDirectory()) throw new Error("运行资源目录无效");
}

function compareNames(names: string[], actual: string[], label: string) {
  names.sort();
  actual.sort();
  if (names.length !== actual.length || names.some((name, index) => name !== actual[index])) {
    throw new Error("运行资源目录内容不一致 " + label);
  }
  if (!names.every(safeSegment) || new Set(names.map((name) => name.toLowerCase())).size !== names.length) {
    throw new Error("运行资源名称无效或冲突 " + label);
  }
  return names;
}

/** 外部依赖按原目录逐文件核对，允许空文件。只为项目运行包保留元数据和文件索引。 */
function compareTree(staged: string, packaged: string, folder: "plugins" | "node_modules") {
  const owned = folder === "plugins" ? "" : scope + "/";
  const files = new Map<string, Buffer>();
  const packages = new Set<string>();
  let externalFiles = 0;
  function walk(source: string, target: string, prefix: string) {
    directory(source);
    directory(target);
    const names = compareNames(readdirSync(source), readdirSync(target), path.join(folder, prefix));
    for (const name of names) {
      const from = path.join(source, name);
      const to = path.join(target, name);
      const key = prefix + name;
      const original = lstatSync(from);
      if (original.isDirectory()) {
        if (prefix === owned) packages.add(name);
        walk(from, to, key + "/");
        continue;
      }
      const copy = lstatSync(to);
      if (!original.isFile() || !copy.isFile() || original.size !== copy.size) {
        throw new Error("运行资源文件无效 " + path.join(folder, key));
      }
      const bytes = readFileSync(from);
      if (!bytes.equals(readFileSync(to))) throw new Error("运行资源内容不一致 " + path.join(folder, key));
      if (key.startsWith(owned)) {
        if (!bytes.length) throw new Error("项目运行文件为空 " + path.join(folder, key));
        files.set(key.slice(owned.length), bytes);
      } else externalFiles++;
    }
  }
  walk(path.join(staged, folder), path.join(packaged, folder), "");
  if (!packages.size) throw new Error("缺少运行包 " + folder);
  for (const id of packages) {
    const metadata = files.get(id + "/package.json");
    const pkg = metadata && JSON.parse(metadata.toString("utf8"));
    if (typeof pkg?.name !== "string" || !pkg.name.startsWith(scope + "/") || !safeName(pkg.name.slice(scope.length + 1))
        || (folder !== "plugins" && pkg.name !== scope + "/" + id) || pkg.type !== "module"
        || pkg.main !== "./dist/index.js" || pkg.exports?.["."] !== pkg.main || !files.has(id + "/dist/index.js")) {
      throw new Error("运行包入口无效 " + path.join(folder, id));
    }
  }
  return { files, packages, externalFiles };
}

/** 只有清单中的内置插件参与启用和客户端加载。其余服务插件也必须逐文件校验。 */
function verifyManifest({ packages, files }: ReturnType<typeof compareTree>) {
  const raw = files.get("manifest.json");
  const plugins = raw && JSON.parse(raw.toString("utf8"))?.plugins;
  if (!Array.isArray(plugins) || !plugins.length) throw new Error("缺少有效插件清单");
  const seen = new Set<string>();
  let clients = 0;
  for (const entry of plugins) {
    if (!safeName(entry?.id) || !packages.has(entry.id) || seen.has(entry.id)
        || typeof entry.title !== "string" || !entry.title.trim() || !Array.isArray(entry.dependencies)
        || entry.toggleable !== (entry.core !== true) || (entry.core !== undefined && typeof entry.core !== "boolean")
        || entry.client !== files.has(entry.id + "/dist/client.js")) {
      throw new Error("插件清单条目无效");
    }
    seen.add(entry.id);
    if (entry.client) clients++;
  }
  for (const entry of plugins) {
    if (entry.dependencies.some((id: string) => !seen.has(id))) throw new Error("插件清单依赖无效");
  }
  for (const id of packages) {
    if (!seen.has(id) && files.has(id + "/dist/client.js")) throw new Error("客户端未在清单中声明 " + id);
  }
  return clients;
}

/** 检查实际页面引用的脚本和样式，文件名由构建生成。 */
function verifyPage(html: string, read: (name: string) => Buffer) {
  let script = false;
  let stylesheet = false;
  let root = false;
  function visit(node: DefaultTreeAdapterTypes.Node) {
    if ("tagName" in node) {
      const attr = (name: string) => node.attrs.find((item) => item.name === name)?.value;
      if (attr("id") === "root") root = true;
      const module = node.tagName === "script" && attr("type") === "module";
      const rel = node.tagName === "link" ? attr("rel") : undefined;
      if (module || rel === "stylesheet" || rel === "modulepreload") {
        const ref = attr(module ? "src" : "href");
        const name = ref?.match(/^(?:\.\/)?assets\/([^/]+)$/)?.[1];
        if (!safeName(name) || !name.endsWith(rel === "stylesheet" ? ".css" : ".js")) {
          throw new Error("页面资源路径无效");
        }
        read(".vite/renderer/assets/" + name);
        if (module) script = true;
        if (rel === "stylesheet") stylesheet = true;
      }
    }
    if ("childNodes" in node) node.childNodes.forEach(visit);
  }
  visit(parse(html));
  if (!script || !stylesheet || !root) throw new Error("页面入口不完整");
}

/** 包内构建文件逐一对照本次保留产物，包含按需加载的脚本。根目录的本地开发缓存不参与。 */
function verifyBundles(archive: string, root: string, read: (name: string) => Buffer) {
  let files = 0;
  function walk(entry: ReturnType<typeof statFile>, source: string, key: string) {
    if (!("files" in entry) || entry.unpacked) throw new Error("归档目录无效 " + key);
    directory(source);
    const actual = Object.keys(entry.files);
    const expected = key === ".vite"
      ? readdirSync(source).filter((name) => name === "build" || name === "renderer" || actual.includes(name))
      : readdirSync(source);
    for (const name of compareNames(expected, actual, key)) {
      const child = entry.files[name]!;
      const from = path.join(source, name);
      const relative = key + "/" + name;
      if ("files" in child) walk(child, from, relative);
      else {
        if (!lstatSync(from).isFile() || !read(relative).equals(readFileSync(from))) {
          throw new Error("归档与构建内容不一致 " + relative);
        }
        files++;
      }
    }
  }
  walk(statFile(archive, ".vite", false), root, ".vite");
  return files;
}

export function verifyAppArchive(archive: string, bundles = path.resolve(".vite")) {
  const info = lstatSync(archive);
  if (!info.isFile() || info.size < 8) throw new Error("应用归档无效");
  // 归档读取器按头部声明分配内存，先排除头长度已越过文件边界的损坏产物。
  const header = Buffer.alloc(8);
  const fd = openSync(archive, "r");
  try {
    if (readSync(fd, header) !== header.length || header.readUInt32LE(4) > info.size - 8) {
      throw new Error("应用归档头无效");
    }
  } finally {
    closeSync(fd);
  }
  function read(entry: string) {
    const name = path.normalize(entry);
    const item = statFile(archive, name, false);
    if (!("size" in item) || item.unpacked || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > info.size) {
      throw new Error("归档入口无效 " + entry);
    }
    const bytes = extractFile(archive, name, false);
    if (item.integrity?.algorithm !== "SHA256" || createHash("sha256").update(bytes).digest("hex") !== item.integrity.hash) {
      throw new Error("归档入口内容损坏 " + entry);
    }
    return bytes;
  }
  uncache(archive);
  try {
    if (JSON.parse(read("package.json").toString("utf8"))?.main !== main) throw new Error("应用主入口不匹配");
    for (const entry of [main, ".vite/build/preload.js", ".vite/build/computerActivityPreload.js", ".vite/build/smoke.js"]) {
      read(entry);
    }
    verifyPage(read(".vite/renderer/index.html").toString("utf8"), read);
    return verifyBundles(archive, bundles, read);
  } finally {
    uncache(archive);
  }
}

export function verifyRuntimeResources(
  staged = path.resolve("build/dist/resources"),
  packaged = path.resolve("out/InnocenceHarness-win32-x64/resources"),
  bundles = path.resolve(".vite"),
) {
  directory(staged);
  directory(packaged);
  const bundleCount = verifyAppArchive(path.join(packaged, "app.asar"), bundles);
  const plugins = compareTree(staged, packaged, "plugins");
  const libraries = compareTree(staged, packaged, "node_modules");
  return {
    plugins: plugins.packages.size,
    clients: verifyManifest(plugins),
    libraries: libraries.packages.size,
    files: plugins.files.size + libraries.files.size,
    externalFiles: libraries.externalFiles,
    bundles: bundleCount,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log("发布资源校验通过", verifyRuntimeResources());
}
