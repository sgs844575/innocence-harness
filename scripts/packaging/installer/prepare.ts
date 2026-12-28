import { execFile } from "node:child_process";
import { cp, lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

const here = fileURLToPath(new URL(".", import.meta.url));
const generated = ["resources\\elevate.exe", "uninstallerIcon.ico", "Uninstall InnocenceHarness.exe"];
const required = ["InnocenceHarness.exe", "resources\\app.asar", "resources\\app-update.yml"];

/** 仅枚举真实文件和目录。清单作为二进制资源嵌入，不把文件名拼入安装脚本。 */
export async function collectOwnedFiles(payload: string): Promise<Buffer> {
  const rows: string[] = [];
  const seen = new Set<string>();
  function add(relative: string, length?: number | "+") {
    const id = relative.toLowerCase();
    if (seen.has(id)) throw new Error("安装包中存在重名项");
    seen.add(id);
    rows.push((length === undefined ? "D\t" : "F\t" + length + "\t") + relative);
  }
  async function walk(folder: string, prefix: string) {
    const entries = await readdir(folder, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const name = entry.name;
      if (/[\x00-\x1f<>:"/\\|?*]|[. ]$/.test(name) || name.toLowerCase() === ".innocence"
          || /^(con|aux|prn|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(name)) {
        throw new Error("安装包内存在不安全的文件名");
      }
      const relative = prefix + name;
      if (entry.isDirectory()) {
        add(relative);
        await walk(path.join(folder, name), relative + "\\");
      } else if (entry.isFile()) {
        const { size } = await lstat(path.join(folder, name));
        if (required.includes(relative) && !size) throw new Error("安装入口为空 " + relative);
        add(relative, relative === generated[0] ? "+" : size);
      } else throw new Error("安装包内不允许链接或特殊文件");
    }
  }
  if (!(await lstat(payload)).isDirectory()) throw new Error("应用源目录无效");
  await walk(payload, "");
  for (const name of required) {
    if (!rows.some((row) => row.startsWith("F\t") && row.endsWith("\t" + name))) throw new Error("缺少安装入口 " + name);
  }
  for (const name of generated) {
    if (name === generated[0] && rows.includes("F\t+\t" + name)) continue;
    add(name, "+");
  }
  return gzipSync(Buffer.from(rows.join("\n") + "\n", "utf8"));
}

/** 修改独立副本。上游模板结构发生变化时停止构建，不能悄悄回落到默认的整目录清理。 */
async function privateTemplates(work: string) {
  const require = createRequire(import.meta.url);
  const source = path.resolve(path.dirname(require.resolve("app-builder-lib/package.json")), "templates/nsis");
  const dest = path.join(work, "templates");
  await cp(source, dest, { recursive: true, force: false, errorOnExist: true });
  async function patch(file: string, edits: [RegExp, string][]) {
    const target = path.join(dest, file);
    let text = (await readFile(target, "utf8")).replaceAll("\r\n", "\n");
    for (const [pattern, replacement] of edits) {
      if (text.match(new RegExp(pattern.source, "g"))?.length !== 1) throw new Error("不兼容的安装模板 " + file);
      text = text.replace(pattern, () => replacement);
    }
    await writeFile(target, text, "utf8");
  }
  await patch("common.nsh", [
    [/ShowInstDetails nevershow/, "ShowInstDetails show"],
    [/ShowUninstDetails nevershow/, "ShowUninstDetails show"],
    // 链接名称只使用编译时确定的名称，禁止用可变的注册表值拼接删除路径。
    [/!macro setLinkVars[\s\S]*?!macroend/, "!macro setLinkVars\n  !insertmacro FixedShortcutPaths\n!macroend"],
  ]);
  await patch("installer.nsi", [
    [/SetOutPath \$INSTDIR/, "SetOutPath $TEMP"],
    [/!include "installUtil\.nsh"/, "; 使用已校验的同范围安装记录"],
  ]);
  await patch("assistedInstaller.nsh", [
    [/!include StrContains\.nsh[\s\S]*?Function instFilesPre[\s\S]*?FunctionEnd/,
      "!insertmacro skipPageIfUpdated\n    !define MUI_DIRECTORYPAGE_TEXT_TOP \"$(IhDirectoryText)\"\n" +
      "    !define MUI_PAGE_CUSTOMFUNCTION_SHOW DirectoryButtons\n    !insertmacro MUI_PAGE_DIRECTORY"],
  ]);
  await patch("multiUser.nsh", [
    [/StrCpy \$\{outVar\} \$R9/, "!insertmacro CleanDirectoryParameter\n  StrCpy ${outVar} $R9"],
  ]);
  await patch("installSection.nsh", [
    [/InitPluginsDir[\s\S]*?!insertmacro registryAddInstallInfo/,
      "InitPluginsDir\nSetDetailsPrint both\n!insertmacro PrepareDestination\n!insertmacro DeployApplication\n!insertmacro registryAddInstallInfo"],
    [/!insertmacro addStartMenuLink \$keepShortcuts/, "!insertmacro AddOwnedShortcut addStartMenuLink $newStartMenuLink MenuHash"],
    [/!insertmacro addDesktopLink \$keepShortcuts/, "!insertmacro AddOwnedShortcut addDesktopLink $newDesktopLink DesktopHash"],
  ]);
  await patch("uninstaller.nsh", [
    [/SetOutPath \$INSTDIR/, "SetOutPath $TEMP"],
    [/Function un\.atomicRMDir[\s\S]*?!ifndef UNINSTALL_SECTION_NAME/, "!ifndef UNINSTALL_SECTION_NAME"],
    [/!ifmacrodef customRemoveFiles[\s\S]*?\$\{ifNot\} \$\{isKeepShortcuts\}/,
      "!insertmacro customRemoveFiles\n\n  ${ifNot} ${isKeepShortcuts}"],
    [/!ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT[\s\S]*?!ifndef DO_NOT_CREATE_START_MENU_SHORTCUT[\s\S]*?!endif/,
      "!insertmacro RemoveOwnedShortcut $oldDesktopLink DesktopHash\n    !insertmacro RemoveOwnedShortcut $oldStartMenuLink MenuHash"],
    [/Var \/GLOBAL isDeleteAppData[\s\S]*?DeleteRegKey SHELL_CONTEXT/, "DeleteRegKey SHELL_CONTEXT"],
  ]);
}

export async function compileGuard(work: string, fixtureEntry?: string): Promise<string> {
  const compiler = path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const target = path.join(work, fixtureEntry ? "exercise.exe" : "guard.exe");
  const files = ["Guard.cs", "OwnedFiles.cs", "Paths.cs"].map((name) => path.join(here, name));
  await promisify(execFile)(compiler, [
    "/nologo", "/codepage:65001", "/platform:x64", "/target:winexe", "/optimize+",
    "/out:" + target, "/resource:" + path.join(work, "owned.gz") + ",Owned",
    ...files, ...(fixtureEntry ? ["/main:Exercise", fixtureEntry] : []),
  ], { cwd: work, windowsHide: true });
  return target;
}

export async function prepareInstallerInclude(payload: string, work: string): Promise<string> {
  await writeFile(path.join(work, "owned.gz"), await collectOwnedFiles(payload), { flag: "wx" });
  await privateTemplates(work);
  await compileGuard(work);
  const include = path.resolve(work, "wizard.nsh");
  const source = await readFile(path.join(here, "installer.nsh"), "utf8");
  await writeFile(include, "\ufeff" + source, { encoding: "utf8", flag: "wx" });
  return include;
}
