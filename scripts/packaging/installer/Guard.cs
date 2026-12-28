using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

static class Guard {
    const string Product = "InnocenceHarness";
    const string Receipt = "OwnedPayloadV1";
    const string Registration = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\";
    static readonly string Scratch = AppDomain.CurrentDomain.BaseDirectory;

    static byte[] Manifest() {
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Owned"))
        using (var buffer = new MemoryStream()) {
            stream.CopyTo(buffer);
            return buffer.ToArray();
        }
    }

    // 单个二进制值保存摘要与压缩清单，摘要同时覆盖实际卸载器与清单。
    internal static byte[] EncodeReceipt(string remover, byte[] files) {
        using (var input = File.OpenRead(remover)) return EncodeReceipt(input, files);
    }

    static byte[] EncodeReceipt(Stream input, byte[] files) {
        using (var sha = SHA256.Create()) {
            var digest = sha.ComputeHash(input);
            return sha.ComputeHash(digest.Concat(files).ToArray()).Concat(files).ToArray();
        }
    }

    internal static byte[] DecodeReceipt(string remover, byte[] value) {
        const int digestLength = 32;
        if (value == null || value.Length <= digestLength || value.Length > digestLength + 1024 * 1024)
            throw new Blocked(10);
        var files = value.Skip(digestLength).ToArray();
        if (!value.SequenceEqual(EncodeReceipt(remover, files))) throw new Blocked(10);
        return files;
    }

    internal static void CommitReceipt(byte[] value, bool created, Action<byte[]> write, Func<bool> empty, Action cleanup) {
        try { write(value); }
        catch {
            if (created && empty()) cleanup();
            throw;
        }
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    static extern int RegCreateKeyEx(SafeRegistryHandle hive, string path, int reserved, string type,
        int options, int rights, IntPtr security, out SafeRegistryHandle result, out int disposition);

    static RegistryKey CreateNewKey(RegistryKey hive, string path) {
        // 只有原子创建返回的新键才可清理。同名键已由其他进程创建时终止本次安装。
        SafeRegistryHandle handle;
        int disposition;
        const int readAndSet64 = 0x20019 | 0x2 | 0x100;
        if (RegCreateKeyEx(hive.Handle, path, 0, null, 0, readAndSet64, IntPtr.Zero, out handle, out disposition) != 0)
            throw new Blocked(13);
        if (disposition != 1) {
            handle.Dispose();
            throw new Blocked(13);
        }
        return RegistryKey.FromHandle(handle, RegistryView.Registry64);
    }

    static void Publish(RegistryKey hive, string id, bool fresh, byte[] value) {
        string path = @"Software\" + id;
        using (var key = fresh ? CreateNewKey(hive, path) : hive.OpenSubKey(path, true)) {
            if (key == null) throw new Blocked(13);
            CommitReceipt(value, fresh, bytes => key.SetValue(Receipt, bytes, RegistryValueKind.Binary),
                () => key.ValueCount == 0 && key.SubKeyCount == 0, () => hive.DeleteSubKey(path, false));
        }
    }

    static bool Same(string left, string right) {
        return String.Equals(left, right, StringComparison.OrdinalIgnoreCase);
    }

    // 旧安装只认同一范围的安装记录、卸载命令、实际卸载器和所属清单，不执行注册表中的命令。
    static byte[] Registered(RegistryKey hive, string id, string root, bool all) {
        using (var install = hive.OpenSubKey(@"Software\" + id))
        using (var entry = hive.OpenSubKey(Registration + id)) {
            if (install == null && entry == null) return null;
            string remove = Path.Combine(root, OwnedFiles.Remover);
            string command = "\"" + remove + "\" " + (all ? "/allusers" : "/currentuser");
            if (install == null || entry == null || !Same(install.GetValue("InstallLocation") as string, root) ||
                !Same(entry.GetValue("InstallLocation") as string, root) ||
                !Same(install.GetValue("ShortcutName") as string, Product) ||
                !Same(entry.GetValue("UninstallString") as string, command) ||
                !Paths.Present(Path.Combine(root, OwnedFiles.Application), false) ||
                !Paths.Present(remove, false))
                throw new Blocked(10);
            return DecodeReceipt(remove, install.GetValue(Receipt) as byte[]);
        }
    }

    // 不终止任何进程。只检查选中目录中的程序和资源，其他目录里的同名程序不受影响。
    static void CheckRunning(string root) {
        string app = Path.Combine(root, OwnedFiles.Application);
        foreach (var process in Process.GetProcessesByName(Product)) {
            using (process) {
                try { if (Same(process.MainModule.FileName, app)) throw new Blocked(12); }
                catch (System.ComponentModel.Win32Exception) { }
                catch (InvalidOperationException) { }
            }
        }
        try {
            using (File.Open(app, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { }
        } catch (IOException) { throw new Blocked(12); }
    }

    static int Run(string[] args) {
        Guid guid;
        if (args.Length != 3 || !Guid.TryParseExact(args[2], "D", out guid)) return 13;
        bool all = args[1] == "all";
        if (!all && args[1] != "CurrentUser") return 13;
        string mode = args[0];
        string root = Paths.Root(Environment.GetEnvironmentVariable("IH_SETUP_ROOT"));
        byte[] data = Manifest();
        var layout = new OwnedFiles(data);
        using (var hive = RegistryKey.OpenBaseKey(all ? RegistryHive.LocalMachine : RegistryHive.CurrentUser, RegistryView.Registry64)) {
            byte[] previous = Registered(hive, args[2], root, all);
            bool occupied = mode != "remove" && Paths.Occupied(root, previous != null);
            if (previous == null && (occupied || mode == "remove" || mode == "upgrade" || mode == "update")) return 10;
            var old = previous == null ? null : new OwnedFiles(previous);
            if (old != null) {
                old.Validate(root, null, false);
                CheckRunning(root);
            }
            if (mode == "remove") {
                if (!data.SequenceEqual(previous)) return 13;
                OwnedFiles.Apply(root, layout, null, null, delegate {});
                return 0;
            }
            layout.Validate(root, old, false);
            if (mode == "check" || mode == "upgrade") return 0;
            if (mode != "deploy" && mode != "update") return 13;
            string source = Path.Combine(Scratch, "payload");
            string remover = Path.Combine(source, OwnedFiles.Remover);
            if (!Paths.Present(source, true) || !Paths.Present(remover, false)) return 13;
            // 保持源卸载器只读共享，生成凭据后复制的仍是同一文件。提交时不再打开目标文件。
            using (var input = File.OpenRead(remover)) {
                byte[] value = EncodeReceipt(input, data);
                OwnedFiles.Apply(root, old, source, layout, delegate { Publish(hive, args[2], old == null, value); });
            }
        }
        return 0;
    }

    static int Main(string[] args) {
        try { return Run(args); }
        catch (Blocked blocked) {
            if (blocked.DataPath != null) {
                try {
                    using (var output = new FileStream(Path.Combine(Scratch, "blocked.txt"), FileMode.CreateNew)) {
                        byte[] bytes = Encoding.Unicode.GetBytes(blocked.DataPath);
                        output.Write(bytes, 0, bytes.Length);
                    }
                } catch { }
            }
            return blocked.Code;
        } catch { return 13; }
    }
}
