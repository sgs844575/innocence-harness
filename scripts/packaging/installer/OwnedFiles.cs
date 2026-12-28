using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;

// 清单只列本次安装写入的相对路径。更新或删除时不会把现有目录的内容当作清单。
sealed class OwnedFiles {
    readonly Dictionary<string, long> files = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
    ICollection<string> Files { get { return files.Keys; } }
    public readonly HashSet<string> Dirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    public const string Application = "InnocenceHarness.exe";
    public const string Remover = "Uninstall InnocenceHarness.exe";
    public const string Archive = @"resources\app.asar";

    public OwnedFiles(byte[] compressed) {
        if (compressed.Length > 1024 * 1024) throw new InvalidDataException();
        using (var stream = new GZipStream(new MemoryStream(compressed), CompressionMode.Decompress))
        using (var reader = new StreamReader(stream, new UTF8Encoding(false, true))) {
            string line;
            while ((line = reader.ReadLine()) != null) {
                if (line.Length < 3 || line.Length > 285 || Files.Count + Dirs.Count >= 100000)
                    throw new InvalidDataException();
                var fields = line.Split('\t');
                string name = fields[fields.Length - 1];
                string parent = Path.GetDirectoryName(name);
                if (name.Split('\\').Any(part => !Paths.SafeSegment(part)) ||
                    (!String.IsNullOrEmpty(parent) && !Dirs.Contains(parent)) || Files.Contains(name) || Dirs.Contains(name))
                    throw new InvalidDataException();
                if (fields[0] == "F" && fields.Length == 3) {
                    long size = -1;
                    if (name == Remover || name == "uninstallerIcon.ico" || name == @"resources\elevate.exe") {
                        if (fields[1] != "+") throw new InvalidDataException();
                    } else if (!long.TryParse(fields[1], NumberStyles.None, CultureInfo.InvariantCulture, out size))
                        throw new InvalidDataException();
                    files.Add(name, size);
                } else if (fields[0] == "D" && fields.Length == 2) Dirs.Add(name);
                else throw new InvalidDataException();
            }
        }
        if (!Files.Contains(Application) || !Files.Contains(Remover) || !Files.Contains(Archive) ||
            !Files.Contains(@"resources\app-update.yml") || !Files.Contains(@"resources\elevate.exe") ||
            !Files.Contains("uninstallerIcon.ico")) throw new InvalidDataException();
    }

    void VerifyLength(string name, long length) {
        long expected = files[name];
        if (expected < 0 ? length == 0 : length != expected) throw new Blocked(13);
    }

    // 清单里的目录按层逐项检查，拒绝重解析点、类型变化和新版本与外来文件冲突。
    public void Validate(string root, OwnedFiles previous, bool requireFiles) {
        foreach (string name in Dirs.OrderBy(n => n.Length)) {
            string dir = Path.Combine(root, name);
            if (dir.Length >= 248) throw new PathTooLongException();
            if (Paths.Present(dir, true) && previous != null && !previous.Dirs.Contains(name)) throw new Blocked(10);
        }
        foreach (string name in Files) {
            string file = Path.Combine(root, name);
            if (file.Length >= 260) throw new PathTooLongException();
            if (!Paths.Present(file, false, !requireFiles)) {
                if (requireFiles) throw new InvalidDataException();
            } else if (requireFiles) VerifyLength(name, new FileInfo(file).Length);
            else if (previous != null && !previous.Files.Contains(name)) throw new Blocked(10);
        }
    }

    static bool TryCleanup(Action action) {
        try { action(); return true; }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (Blocked) { }
        return false;
    }

    static void RemoveEmpty(string dir) {
        TryCleanup(delegate {
            if (Paths.Present(dir, true) && !Directory.EnumerateFileSystemEntries(dir).Any()) Directory.Delete(dir);
        });
    }

    // 新文件在提交前不允许其他进程打开。所有内容先刷出，再提交安装凭据。
    void CopyAndCommit(string source, string root, List<string> added, Action commit) {
        var outputs = new List<FileStream>(Files.Count);
        try {
            foreach (string name in Files) {
                string file = Path.Combine(root, name);
                using (var input = File.OpenRead(Path.Combine(source, name))) {
                    var output = new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                    outputs.Add(output);
                    added.Add(file);
                    input.CopyTo(output);
                    output.Flush();
                    if (output.Length != input.Length) throw new Blocked(13);
                    VerifyLength(name, output.Length);
                }
            }
            commit();
        } finally {
            foreach (var output in outputs) TryCleanup(output.Dispose);
        }
    }

    // 单个路径回滚受阻不能打断其他路径的恢复。仅记录未能原位还原的备份，便于解锁后找回。
    static void Restore(string root, string backup, Dictionary<string, string> moved, List<string> added) {
        foreach (string file in added) TryCleanup(() => File.Delete(file));
        var pending = new List<string>();
        foreach (var pair in moved) {
            if (!TryCleanup(() => File.Move(pair.Value, pair.Key))) {
                pending.Add(Path.GetFileName(pair.Value) + "\t" + pair.Key.Substring(root.Length + 1));
            }
        }
        if (pending.Count == 0) return;
        TryCleanup(delegate {
            using (var file = new FileStream(Path.Combine(backup, "restore.tsv"), FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (var writer = new StreamWriter(file, new UTF8Encoding(false))) {
                foreach (var row in pending) writer.WriteLine(row);
            }
        });
    }

    // 先将旧文件移到同盘独立目录，所有新文件只以独占新建方式写入。失败时按原路径还原。
    public static void Apply(string root, OwnedFiles previous, string source, OwnedFiles next, Action commit) {
        if (previous != null) previous.Validate(root, null, false);
        if (next != null) {
            next.Validate(source, null, true);
            next.Validate(root, previous, false);
        }
        string backup = Path.Combine(root, ".setup-" + Guid.NewGuid().ToString("N"));
        var moved = new Dictionary<string, string>();
        var added = new List<string>();
        var created = new List<string>();
        using (var locked = new LockedDirectories()) {
            locked.Ensure(root);
            if (previous != null) {
                foreach (string name in previous.Dirs.OrderBy(n => n.Length)) {
                    string dir = Path.Combine(root, name);
                    if (Paths.Present(dir, true)) locked.Hold(dir);
                }
                locked.Ensure(backup);
            }
            try {
                if (previous != null) {
                    foreach (string name in previous.Files) {
                        string from = Path.Combine(root, name);
                        if (!Paths.Present(from, false, true)) continue;
                        string saved = Path.Combine(backup, moved.Count.ToString());
                        try { File.Move(from, saved); }
                        catch (IOException) { throw new Blocked(12); }
                        moved.Add(from, saved);
                    }
                }
                if (next != null) {
                    foreach (string name in next.Dirs.OrderBy(n => n.Length)) {
                        string dir = Path.Combine(root, name);
                        if (!Paths.Present(dir, true)) created.Add(dir);
                        locked.Ensure(dir);
                    }
                    next.CopyAndCommit(source, root, added, commit);
                } else commit();
            } catch {
                Restore(root, backup, moved, added);
                foreach (string dir in created.OrderByDescending(n => n.Length)) {
                    locked.Release(dir);
                    RemoveEmpty(dir);
                }
                locked.Release(backup);
                RemoveEmpty(backup);
                throw;
            }
            if (previous == null) return;
            // 提交后的暂存清理若遇到新文件锁，保留被占用的备份，不能把已完成的替换报告为失败。
            foreach (string file in moved.Values) TryCleanup(() => File.Delete(file));
            locked.Release(backup);
            RemoveEmpty(backup);
            foreach (string name in previous.Dirs.OrderByDescending(n => n.Length)) {
                if (next == null || !next.Dirs.Contains(name)) {
                    string dir = Path.Combine(root, name);
                    locked.Release(dir);
                    RemoveEmpty(dir);
                }
            }
        }
    }
}
