using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

sealed class Blocked : Exception {
    public readonly int Code;
    public readonly string DataPath;
    public Blocked(int code, string path = null) { Code = code; DataPath = path; }
}

static class Paths {
    static readonly Regex device = new Regex(@"^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)", RegexOptions.IgnoreCase);
    static bool Data(string part) { return String.Equals(part, ".innocence", StringComparison.OrdinalIgnoreCase); }
    public static bool SafeSegment(string part) {
        return part.Length > 0 && !Data(part) && !part.EndsWith(".") && !part.EndsWith(" ") &&
            part.IndexOfAny(Path.GetInvalidFileNameChars()) < 0 && !device.IsMatch(part);
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetLongPathName(string input, StringBuilder output, uint size);

    public static bool Present(string path, bool directory, bool requireWritable = false) {
        FileAttributes attributes;
        try { attributes = File.GetAttributes(path); }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        if ((attributes & FileAttributes.ReparsePoint) != 0 ||
            (requireWritable && (attributes & FileAttributes.ReadOnly) != 0) ||
            ((attributes & FileAttributes.Directory) != 0) != directory) throw new Blocked(13);
        return true;
    }

    // 只接受本机盘符下的规范路径。逐层检查，短名称不能绕过数据目录与链接检查。
    public static string Root(string input) {
        if (String.IsNullOrEmpty(input)) throw new Blocked(13);
        string root = input.TrimEnd('\\');
        if (!Regex.IsMatch(root, @"^[a-zA-Z]:\\.") || root.Length >= 220 ||
            !String.Equals(Path.GetFullPath(root), root, StringComparison.OrdinalIgnoreCase)) throw new Blocked(13);
        string path = root.Substring(0, 3);
        foreach (string part in root.Substring(3).Split('\\')) {
            path = Path.Combine(path, part);
            if (Data(part)) throw new Blocked(11, path);
            if (!SafeSegment(part)) throw new Blocked(13);
            if (!Present(path, true)) continue;
            var expanded = new StringBuilder(260);
            uint length = GetLongPathName(path, expanded, 260);
            if (length == 0 || length >= 260 || !String.Equals(path, expanded.ToString(), StringComparison.OrdinalIgnoreCase))
                throw new Blocked(13);
            if (File.Exists(Path.Combine(path, "Update.exe")) && Directory.Exists(Path.Combine(path, "packages")))
                throw new Blocked(10);
        }
        string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".innocence");
        if (data.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase)) throw new Blocked(11, data);
        foreach (var location in new[] { Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolder.ApplicationData }) {
            string prior = Path.Combine(Environment.GetFolderPath(location), "InnocenceHarness");
            if ((root + "\\").StartsWith(prior + "\\", StringComparison.OrdinalIgnoreCase)) throw new Blocked(10);
        }
        return root;
    }

    public static bool Occupied(string root, bool managed) {
        if (!Present(root, true)) return false;
        int count = 0;
        var pending = new Queue<string>();
        pending.Enqueue(root);
        while (pending.Count != 0) {
            var folder = pending.Dequeue();
            if (!Present(folder, true)) throw new Blocked(13);
            foreach (var item in Directory.EnumerateFileSystemEntries(folder)) {
                if (Data(Path.GetFileName(item))) throw new Blocked(11, item);
                var attributes = File.GetAttributes(item);
                if ((attributes & FileAttributes.ReparsePoint) != 0) throw new Blocked(13);
                if ((attributes & FileAttributes.Directory) != 0) pending.Enqueue(item);
                // 新目标只需判定非空。有限探查用于区分嵌套数据目录，超限也一律拦截。
                if (++count > (managed ? 100000 : 512)) throw new Blocked(10);
            }
        }
        return count > 0;
    }
}

// 操作期间不共享删除权限，避免已检查的目录被更换成链接。
sealed class LockedDirectories : IDisposable {
    readonly Dictionary<string, SafeFileHandle> handles = new Dictionary<string, SafeFileHandle>(StringComparer.OrdinalIgnoreCase);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    public void Hold(string path) {
        if (handles.ContainsKey(path)) return;
        var handle = CreateFile(path, 0, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        if (handle.IsInvalid) { handle.Dispose(); throw new Blocked(13); }
        handles.Add(path, handle);
        if (!Paths.Present(path, true)) throw new Blocked(13);
    }
    public void Ensure(string path) {
        if (path.Length <= 3 || handles.ContainsKey(path)) return;
        Ensure(Path.GetDirectoryName(path));
        if (!Paths.Present(path, true)) Directory.CreateDirectory(path);
        Hold(path);
    }
    public void Release(string path) {
        SafeFileHandle handle;
        if (handles.TryGetValue(path, out handle)) {
            handle.Dispose();
            handles.Remove(path);
        }
    }
    public void Dispose() {
        foreach (var handle in handles.Values) handle.Dispose();
        handles.Clear();
    }
}
