import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { collectOwnedFiles, compileGuard, prepareInstallerInclude } from "../../scripts/packaging/installer/prepare.ts";

const roots: string[] = [];
async function fixture() {
  const temp = process.platform === "win32" && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Temp") : os.tmpdir();
  await fs.mkdir(temp, { recursive: true });
  const work = await fs.mkdtemp(path.join(temp, "wizard-fixture-"));
  roots.push(work);
  const payload = path.join(work, "payload");
  await fs.mkdir(path.join(payload, "resources", "empty"), { recursive: true });
  await fs.writeFile(path.join(payload, "resources", "empty.dat"), "");
  for (const file of ["InnocenceHarness.exe", "resources/app.asar", "resources/app-update.yml", "resources/说明$.txt"]) {
    await fs.writeFile(path.join(payload, file), "fixture", "utf8");
  }
  return { work, payload };
}

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe("安装目录保护", () => {
  it("清单包含程序、空目录及安装时添加的文件，布局可重复生成", async () => {
    const { payload } = await fixture();
    const packed = await collectOwnedFiles(payload);
    const rows = gunzipSync(packed).toString("utf8").trim().split("\n");
    expect(rows).toContain("D\tresources\\empty");
    expect(rows).toContain("F\t7\tresources\\说明$.txt");
    expect(rows).toContain("F\t0\tresources\\empty.dat");
    expect(rows).toContain("F\t+\tresources\\elevate.exe");
    expect(rows).toContain("F\t+\tuninstallerIcon.ico");
    expect(rows).toContain("F\t+\tUninstall InnocenceHarness.exe");
    expect(new Set(rows).size).toBe(rows.length);
    expect(await collectOwnedFiles(payload)).toEqual(packed);
  });

  it("拒绝构建输入中的目录链接和数据目录", async () => {
    const { payload } = await fixture();
    const nested = path.join(payload, "resources", ".INNOCENCE");
    await fs.mkdir(nested);
    await expect(collectOwnedFiles(payload)).rejects.toThrow();
    await fs.rmdir(nested);
    await fs.symlink(path.join(payload, "resources"), path.join(payload, "alias"), "junction");
    await expect(collectOwnedFiles(payload)).rejects.toThrow();
  });

  it.each(["InnocenceHarness.exe", "resources/app-update.yml", "resources/app.asar"])("缺少关键文件 %s 不允许生成清单", async (file) => {
    const { payload } = await fixture();
    await fs.unlink(path.join(payload, file));
    await expect(collectOwnedFiles(payload)).rejects.toThrow();
  });

  it.runIf(process.platform === "win32")("用真实保护程序只读检查目录，私有模板覆盖静默、提权和卸载路径", async () => {
    const { payload, work } = await fixture();
    const include = await prepareInstallerInclude(payload, work);
    expect(path.isAbsolute(include)).toBe(true);
    const source = await fs.readFile(include, "utf8");
    expect(source).toContain("!macro customRemoveFiles");
    expect(source).toContain("!macro customCheckAppRunning");
    expect(source).toMatch(/!macro DeployApplication[\s\S]*?Call RequireDestination\s+SetOutPath "\$INSTDIR"/);
    expect(source).toContain("重选目录");
    expect(source).toContain("Change folder");
    expect(source).toContain("NSD_Edit_SetReadOnly");
    expect(source).toContain("NSD_KillTimer");
    expect(source).toContain("单击 [安装(I)]");
    expect(source).toContain("!insertmacro setInstallModePerAllUsers");
    expect(source).toContain("!insertmacro setInstallModePerUser");
    const template = (file: string) => fs.readFile(path.join(work, "templates", file), "utf8");
    expect(await template("assistedInstaller.nsh")).toContain("MUI_DIRECTORYPAGE_TEXT_TOP");
    expect(await template("common.nsh")).toContain("ShowInstDetails show");
    const install = await template("installSection.nsh");
    expect(install).not.toMatch(/uninstallOldVersion|taskkill|SetDetailsPrint none/i);
    expect(install).toContain("!insertmacro PrepareDestination");
    expect(install).toContain("!insertmacro DeployApplication");
    expect(install).toContain("!insertmacro AddOwnedShortcut");
    expect(await template("uninstaller.nsh")).toContain("!insertmacro RemoveOwnedShortcut");
    expect(await template("uninstaller.nsh")).not.toMatch(/RMDir\s+\/r|--delete-app-data/i);

    const check = (root: string) => {
      const result = spawnSync(path.join(work, "guard.exe"), ["check", "CurrentUser", "68de4df3-65c6-4bb3-8ac3-83ea6f4ab129"], {
        cwd: work, windowsHide: true, env: { ...process.env, IH_SETUP_ROOT: root },
      });
      if (result.error) throw result.error;
      return result.status;
    };
    const target = path.join(work, "目标 路径");
    expect(check(target)).toBe(0);
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.mkdir(target);
    expect(check(target)).toBe(0);
    expect(check(path.join(target, ".INNOCENCE", "nested"))).toBe(11);
    expect(check(path.parse(target).root)).not.toBe(0);
    const nested = path.join(target, "sub", ".innocence");
    await fs.mkdir(nested, { recursive: true });
    expect(check(target)).toBe(11);
    await fs.rmdir(nested);
    expect(check(target)).toBe(10);
    const alias = path.join(work, "alias");
    await fs.symlink(target, alias, "junction");
    expect(check(path.join(alias, "new"))).not.toBe(0);
    expect(check(payload)).toBe(10);
    const legacy = path.join(work, "legacy");
    await fs.mkdir(path.join(legacy, "packages"), { recursive: true });
    await fs.writeFile(path.join(legacy, "Update.exe"), "fixture", "utf8");
    expect(check(legacy)).toBe(10);
    expect(check(path.join(legacy, "nested"))).toBe(10);
    expect(await fs.readFile(path.join(payload, "InnocenceHarness.exe"), "utf8")).toBe("fixture");
  });

  it.runIf(process.platform === "win32")("单值安装凭据绑定卸载器和完整清单，拒绝数据损坏及卸载器不匹配", async () => {
    const { work, payload } = await fixture();
    await fs.writeFile(path.join(work, "owned.gz"), await collectOwnedFiles(payload));
    const entry = path.join(work, "Exercise.cs");
    await fs.writeFile(entry, [
      "using System; using System.IO; using System.Linq;",
      "class Exercise { static int Main() { try {",
      'byte[] data = File.ReadAllBytes("owned.gz");',
      'File.WriteAllText("remover", "actual"); File.WriteAllText("wrong", "different");',
      'var value = Guard.EncodeReceipt("remover", data);',
      'if (!Guard.DecodeReceipt("remover", value).SequenceEqual(data)) return 1;',
      'foreach (var index in new[] { 0, value.Length - 1 }) {',
      '  byte[] damaged = (byte[])value.Clone(); damaged[index] ^= 1;',
      '  try { Guard.DecodeReceipt("remover", damaged); return 2; } catch (Blocked) {}',
      '}',
      'try { Guard.DecodeReceipt("wrong", value); return 3; } catch (Blocked) {}',
      'try { Guard.DecodeReceipt("remover", new byte[8]); return 4; } catch (Blocked) {}',
      'int calls = 0; byte[] written = null;',
      'Guard.CommitReceipt(value, true, bytes => { calls++; written = bytes; }, () => false, () => calls++);',
      'if (calls != 1 || !written.SequenceEqual(value)) return 5;',
      'try { Guard.CommitReceipt(value, true, bytes => { throw new IOException(); }, () => false, () => calls++); }',
      'catch (IOException) { return calls == 1 ? 0 : 6; }',
      "return 7; } catch (Exception) {return 99;} } }",
    ].join("\n"), "utf8");
    const exercise = await compileGuard(work, entry);
    expect(spawnSync(exercise, [], { cwd: work, windowsHide: true }).status).toBe(0);
  });

  async function transactionFixture() {
    const { payload, work } = await fixture();
    const next = path.join(work, "replacement");
    await fs.cp(payload, next, { recursive: true });
    await fs.writeFile(path.join(payload, "resources/retired.js"), "old", "utf8");
    await fs.mkdir(path.join(next, "resources/new"));
    await fs.writeFile(path.join(next, "resources/new/file"), "new", "utf8");
    await fs.writeFile(path.join(next, "resources/app.asar"), "updated", "utf8");
    await fs.writeFile(path.join(work, "owned.gz"), await collectOwnedFiles(payload));
    await fs.writeFile(path.join(work, "next.gz"), await collectOwnedFiles(next));
    for (const dir of [payload, next]) {
      for (const extra of ["Uninstall InnocenceHarness.exe", "resources/elevate.exe", "uninstallerIcon.ico"]) {
        await fs.writeFile(path.join(dir, extra), "fixture", "utf8");
      }
    }
    const entry = path.join(work, "Exercise.cs");
    await fs.writeFile(entry, [
      "using System; using System.IO; using System.Linq;",
      "class Exercise { static int Main(string[] args) { try {",
      'string root = Paths.Root(Path.GetFullPath("target"));',
      'var old = new OwnedFiles(File.ReadAllBytes("owned.gz"));',
      'var next = new OwnedFiles(File.ReadAllBytes("next.gz"));',
      'Action done = delegate { File.AppendAllText("commits", "1"); };',
      'var receipt = Guard.EncodeReceipt(Path.Combine("payload", OwnedFiles.Remover), File.ReadAllBytes("owned.gz"));',
      'Action denied = delegate { Guard.CommitReceipt(receipt,',
      '  args[0] == "interrupted", bytes => { throw new Blocked(17); }, () => true, () => File.AppendAllText("cleaned", "1")); };',
      'if (args[0] == "interrupted") OwnedFiles.Apply(root, null, "payload", old, denied);',
      'if (args[0] == "first") OwnedFiles.Apply(root, null, "payload", old, done);',
      'if (args[0] == "locked") using (File.Open(Path.Combine(root, OwnedFiles.Archive), FileMode.Open, FileAccess.Read, FileShare.None))',
      '  OwnedFiles.Apply(root, old, "replacement", next, done);',
      'if (args[0] == "rollback") OwnedFiles.Apply(root, old, "replacement", next, denied);',
      'if (args[0] == "new-lock" || args[0] == "backup-lock") {',
      '  FileStream held = null;',
      '  try { OwnedFiles.Apply(root, old, "replacement", next, delegate {',
      '    if (args[0] == "new-lock") {',
      '      try { held = File.Open(Path.Combine(root, "resources/new/file"), FileMode.Open, FileAccess.Read, FileShare.None); }',
      '      catch (IOException) { File.WriteAllText("denied", "yes"); }',
      '    } else {',
      '      string backup = Directory.GetDirectories(root, ".setup-*").Single();',
      '      string retired = Directory.GetFiles(backup).Single(file => File.ReadAllText(file) == "old");',
      '      held = File.Open(retired, FileMode.Open, FileAccess.Read, FileShare.None);',
      '    }',
      '    throw new Blocked(19);',
      '  }); } finally { if (held != null) held.Dispose(); }',
      '}',
      'if (args[0] == "upgrade") OwnedFiles.Apply(root, old, "replacement", next, done);',
      'if (args[0] == "remove") OwnedFiles.Apply(root, next, null, null, done);',
      'if (args[0] == "late-lock") {',
      '  string separate = Paths.Root(Path.GetFullPath("cleanup"));',
      '  OwnedFiles.Apply(separate, null, "payload", old, done);',
      '  FileStream hold = null;',
      '  try { OwnedFiles.Apply(separate, old, "replacement", next, delegate {',
      '    string backup = Directory.GetDirectories(separate, ".setup-*")[0];',
      '    hold = File.Open(Directory.GetFiles(backup)[0], FileMode.Open, FileAccess.Read, FileShare.None);',
      '    done();',
      '  }); } finally { if (hold != null) hold.Dispose(); }',
      '}',
      "return 0; } catch (Blocked b) {return b.Code;} catch (Exception) {return 99;} } }",
    ].join("\n"), "utf8");
    const exercise = await compileGuard(work, entry);
    const run = (action: string) => spawnSync(exercise, [action], { cwd: work, windowsHide: true }).status;
    const root = path.join(work, "target");
    const read = (file: string) => fs.readFile(path.join(root, file), "utf8");
    const committed = () => fs.readFile(path.join(work, "commits"), "utf8");
    const readOnly = async (action: string, expected: string) => {
      const resource = path.join(root, "resources", "app.asar");
      const writes = await committed();
      await fs.chmod(resource, 0o444);
      try {
        expect(run(action)).toBe(13);
        expect(await committed()).toBe(writes);
        expect(await read("resources/app.asar")).toBe(expected);
        expect((await fs.readdir(root)).some((name) => name.startsWith(".setup-"))).toBe(false);
      } finally {
        await fs.chmod(resource, 0o666).catch(() => {});
      }
    };
    return { root, work, next, run, committed, readOnly, read };
  }

  it.runIf(process.platform === "win32")("隔离文件事务在首次和升级提交失败时回滚，旧文件锁和只读属性均会阻止升级", async () => {
    const { root, work, run, readOnly, read } = await transactionFixture();
    expect(run("interrupted")).toBe(17);
    expect(await fs.readFile(path.join(work, "cleaned"), "utf8")).toBe("1");
    expect(await fs.readdir(root)).toEqual([]);
    expect(run("first")).toBe(0);
    await readOnly("upgrade", "fixture");
    expect(run("locked")).toBe(12);
    expect(await read("resources/app.asar")).toBe("fixture");
    expect(run("rollback")).toBe(17);
    expect(await fs.readFile(path.join(work, "cleaned"), "utf8")).toBe("1");
    expect(await read("resources/app.asar")).toBe("fixture");
    await expect(fs.stat(path.join(root, "resources/new"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.runIf(process.platform === "win32")("截断的应用资源或空的生成文件不能覆盖旧安装", async () => {
    const { next, run, committed, read } = await transactionFixture();
    expect(run("first")).toBe(0);
    for (const name of ["resources/app.asar", "resources/elevate.exe", "uninstallerIcon.ico", "Uninstall InnocenceHarness.exe"]) {
      const file = path.join(next, name);
      const original = await fs.readFile(file);
      await fs.truncate(file, name.endsWith(".asar") ? 2 : 0);
      expect(run("upgrade")).toBe(13);
      expect(await committed()).toBe("1");
      expect(await read("resources/app.asar")).toBe("fixture");
      await fs.writeFile(file, original);
    }
  });

  it.runIf(process.platform === "win32")("回滚前阻止新文件被锁，备份被锁时仍恢复其他所有文件并记录未还原路径", async () => {
    const { root, work, run, read } = await transactionFixture();
    expect(run("first")).toBe(0);
    expect(run("new-lock")).toBe(19);
    expect(await fs.readFile(path.join(work, "denied"), "utf8")).toBe("yes");
    expect(await read("InnocenceHarness.exe")).toBe("fixture");
    expect(await read("resources/retired.js")).toBe("old");
    await expect(read("resources/new/file")).rejects.toMatchObject({ code: "ENOENT" });
    expect(run("backup-lock")).toBe(19);
    expect(await read("resources/app.asar")).toBe("fixture");
    expect(await read("InnocenceHarness.exe")).toBe("fixture");
    expect(await read("Uninstall InnocenceHarness.exe")).toBe("fixture");
    const backups = (await fs.readdir(root)).filter((name) => name.startsWith(".setup-"));
    expect(backups).toHaveLength(1);
    const backup = path.join(root, backups[0]!);
    const map = (await fs.readFile(path.join(backup, "restore.tsv"), "utf8")).trim();
    expect(map).toMatch(/^\d+\tresources\\retired\.js$/);
    const original = path.join(backup, map.split("\t")[0]!);
    expect(await fs.readFile(original, "utf8")).toBe("old");
    await fs.rename(original, path.join(root, "resources/retired.js"));
    await fs.unlink(path.join(backup, "restore.tsv"));
    await fs.rmdir(backup);
    expect(await read("resources/retired.js")).toBe("old");
    expect(run("late-lock")).toBe(0);
    expect(await fs.readFile(path.join(work, "cleanup/resources/app.asar"), "utf8")).toBe("updated");
  });

  it.runIf(process.platform === "win32")("升级和卸载保留外来文件，遇到只读资源和目录链接不继续卸载", async () => {
    const { root, next, run, readOnly, read } = await transactionFixture();
    expect(run("first")).toBe(0);
    await fs.writeFile(path.join(root, "resources/foreign.txt"), "keep", "utf8");
    expect(run("upgrade")).toBe(0);
    expect(await read("resources/app.asar")).toBe("updated");
    await readOnly("remove", "updated");
    await expect(read("resources/retired.js")).rejects.toMatchObject({ code: "ENOENT" });
    const empty = path.join(root, "resources/empty");
    await fs.rmdir(empty);
    await fs.symlink(next, empty, "junction");
    expect(run("remove")).toBe(13);
    expect(await read("resources/new/file")).toBe("new");
    await fs.unlink(empty);
    expect(run("remove")).toBe(0);
    expect(await read("resources/foreign.txt")).toBe("keep");
    expect(await fs.readdir(root)).toEqual(["resources"]);
    expect(await fs.readdir(path.join(root, "resources"))).toEqual(["foreign.txt"]);
  });
});
