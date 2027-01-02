import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  SECURE_SUBDIRS,
  isSafeRelativePath,
  openSecureStorage,
  type ExecRunner,
} from "../src/private-path.ts";

const exec = promisify(execFile);
const systemDir = path.win32.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32");
const account = path.win32.join(systemDir, "whoami.exe");
const acl = path.win32.join(systemDir, "icacls.exe");
const shell = path.win32.join(systemDir, "WindowsPowerShell", "v1.0", "powershell.exe");

let base: string;

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-secstore-"));
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

const uniqueRoot = () => path.join(base, `root-${Math.random().toString(36).slice(2)}`);

describe("secure storage paths", () => {
  it("临时文件写稳后确认是否仍可安装，撤销时原件保持且临时文件清理", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: ["temp"] });
    await storage.writeFileAtomic("record", "old");
    let staged = false;
    await expect(storage.writeFileAtomic("record", "new", async () => {
      const [name] = await storage.listDir("temp");
      staged = await storage.readTextFile("temp/" + name) === "new" && await storage.readTextFile("record") === "old";
      throw new Error("Cancelled");
    })).rejects.toThrow("Cancelled");
    expect(staged).toBe(true);
    expect(await storage.listDir("temp")).toEqual([]);
    expect(await storage.readTextFile("record")).toBe("old");
  });

  it("creates the root and every canonical subpath under the given base dir", async () => {
    const storage = await openSecureStorage(uniqueRoot());
    for (const dir of SECURE_SUBDIRS) {
      const stat = await fs.stat(path.join(storage.root, ...dir.split("/")));
      expect(stat.isDirectory()).toBe(true);
    }
  });

  it("creates only the requested dirs when dirs is provided", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: ["locks", "locks/task"] });
    expect((await fs.stat(path.join(storage.root, "locks", "task"))).isDirectory()).toBe(true);
    await expect(fs.stat(path.join(storage.root, "objects"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resolve() rejects escapes, absolute paths and backslashes", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: [] });
    expect(() => storage.resolve("../escape")).toThrow();
    expect(() => storage.resolve("a/../../escape")).toThrow();
    expect(() => storage.resolve("/abs")).toThrow();
    expect(() => storage.resolve("C:/abs")).toThrow();
    expect(() => storage.resolve("a\\b")).toThrow();
    expect(() => storage.resolve("")).toThrow();
    expect(storage.resolve("locks/task")).toBe(path.join(storage.root, "locks", "task"));
  });

  it("isSafeRelativePath accepts normal relative paths only", () => {
    expect(isSafeRelativePath("a.txt")).toBe(true);
    expect(isSafeRelativePath("a/b/c.txt")).toBe(true);
    expect(isSafeRelativePath("..")).toBe(false);
    expect(isSafeRelativePath(".")).toBe(false);
    expect(isSafeRelativePath("a//b")).toBe(false);
    expect(isSafeRelativePath("")).toBe(false);
  });

  it("ensureDir creates nested secured directories and is idempotent", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: [] });
    const first = await storage.ensureDir("journal/2026/08");
    const second = await storage.ensureDir("journal/2026/08");
    expect(first).toBe(second);
    expect((await fs.stat(first)).isDirectory()).toBe(true);
  });
});

describe("secure storage file primitives", () => {
  it("writes, reads, appends and deletes files through validated paths", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: ["objects"] });
    await storage.writeFile("objects/a.txt", "hello");
    expect(await storage.readTextFile("objects/a.txt")).toBe("hello");
    await storage.appendFile("objects/a.txt", "-world");
    expect(await storage.readTextFile("objects/a.txt")).toBe("hello-world");
    expect(Array.from(await storage.readFile("objects/a.txt"))).toEqual(
      Array.from(new TextEncoder().encode("hello-world")),
    );
    await storage.deleteFile("objects/a.txt");
    expect(await storage.fileExists("objects/a.txt")).toBe(false);
    // deleting a missing file is not an error
    await storage.deleteFile("objects/a.txt");
  });

  it("createFileExclusive is atomic: only the first creator wins", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: ["locks"] });
    const first = await storage.createFileExclusive("locks/a.lock", "owner-1");
    const second = await storage.createFileExclusive("locks/a.lock", "owner-2");
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(await storage.readTextFile("locks/a.lock")).toBe("owner-1");
  });

  it("createFileExclusive publishes complete content atomically (link, never an empty file)", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: ["locks"] });
    const lease = JSON.stringify({ pid: process.pid, token: "abc" });
    const result = await storage.createFileExclusive("locks/ws.lock", lease);
    // The target exists WITH its full content the moment it exists at all —
    // no contender can ever read an empty or partial lease.
    expect(result.created).toBe(true);
    expect(await fs.readFile(result.path, "utf8")).toBe(lease);
    // loser keeps the winner's bytes untouched
    const loser = await storage.createFileExclusive("locks/ws.lock", "other");
    expect(loser.created).toBe(false);
    expect(await fs.readFile(loser.path, "utf8")).toBe(lease);
    // no temp siblings are left behind after success or after EEXIST
    const siblings = (await fs.readdir(path.join(storage.root, "locks"))).filter((name) => name.endsWith(".tmp"));
    expect(siblings).toEqual([]);
  });

  it("writeFileAtomic replaces content and leaves no temp files behind", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: ["checkpoints"] });
    await storage.writeFileAtomic("checkpoints/cp.json", "v1");
    await storage.writeFileAtomic("checkpoints/cp.json", "v2");
    expect(await storage.readTextFile("checkpoints/cp.json")).toBe("v2");
    const temps = (await fs.readdir(path.join(storage.root, "temp"))).filter((name) => name.endsWith(".tmp"));
    expect(temps).toEqual([]);
  });

  it("凭据临时文件同步失败时撤回本次写入，保留原值", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: ["keys"] });
    await storage.writeFileAtomic("keys/a.key", "first");
    const open = fs.open;
    const failure = new Error("sync failed");
    const spy = vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, "sync").mockRejectedValueOnce(failure);
      return handle;
    });
    try {
      await expect(storage.writeFileAtomic("keys/a.key", "next")).rejects.toBe(failure);
      expect(await storage.readTextFile("keys/a.key")).toBe("first");
      expect(await storage.listDir("temp")).toEqual([]);
      expect(spy).toHaveBeenCalledWith(expect.any(String), "wx", 0o600);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("createTempDir returns a unique directory under temp", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: [] });
    const a = await storage.createTempDir("tx");
    const b = await storage.createTempDir("tx");
    expect(a).not.toBe(b);
    expect(path.dirname(a)).toBe(path.join(storage.root, "temp"));
    expect((await fs.stat(a)).isDirectory()).toBe(true);
  });

  it("listDir reads entries of a subdir and the root", async () => {
    const storage = await openSecureStorage(uniqueRoot(), { dirs: ["objects"] });
    await storage.writeFile("objects/k1", "x");
    expect(await storage.listDir("objects")).toEqual(["k1"]);
    expect(await storage.listDir()).toEqual(["objects"]);
  });
});

describe("platform hardening branches", () => {
  it("passes root and identity as data, then protects newly created children", async () => {
    const calls: Array<{ file: string; args: readonly string[]; env?: Readonly<Record<string, string>> }> = [];
    const fakeExec: ExecRunner = async (file, args, env) => {
      calls.push({ file, args, env });
      return { stdout: "", stderr: "" };
    };
    const storage = await openSecureStorage(uniqueRoot(), {
      dirs: [],
      platform: "win32",
      execFile: fakeExec,
      windowsSid: "S-1-5-21-test",
    });
    await storage.ensureDir("extra");
    expect(calls[0].env).toEqual({ IH_STORAGE_ROOT: storage.root, IH_STORAGE_SID: "S-1-5-21-test" });
    expect(calls[0].args).toContain("-NonInteractive");
    expect(calls[0].args.join(" ")).not.toContain(storage.root);
    expect(calls[0].args.join(" ")).not.toContain("S-1-5-21-test");
    expect(calls.map((call) => call.file)).toEqual([shell, acl]);
    const icaclsCalls = calls.filter((call) => call.file === acl);
    expect(icaclsCalls.length).toBeGreaterThan(0);
    for (const call of icaclsCalls) {
      expect(call.args).toContain("/inheritance:r");
      expect(call.args.some((arg) => arg.startsWith("*S-1-5-21-test:(OI)(CI)(F)"))).toBe(true);
    }
    // whoami must not run when the SID was injected
    expect(calls.some((call) => call.file === account)).toBe(false);
  });

  it("stops before creating children if root protection fails", async () => {
    const root = uniqueRoot();
    const error = new Error("access denied");
    await expect(openSecureStorage(root, {
      platform: "win32", windowsSid: "S-1-5-21-test", dirs: ["keys"],
      execFile: async () => { throw error; },
    })).rejects.toBe(error);
    await expect(fs.stat(path.join(root, "keys"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("posix branch never shells out and keeps modes where the OS supports them", async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const fakeExec: ExecRunner = async (file, args) => {
      calls.push({ file, args });
      return { stdout: "", stderr: "" };
    };
    const storage = await openSecureStorage(uniqueRoot(), {
      dirs: ["objects"],
      platform: "linux",
      execFile: fakeExec,
    });
    await storage.writeFile("objects/f.txt", "data");
    expect(calls).toEqual([]); // no ACL tooling on the POSIX branch
    if (process.platform !== "win32") {
      const dirStat = await fs.stat(path.join(storage.root, "objects"));
      expect(dirStat.mode & 0o777).toBe(0o700);
      const fileStat = await fs.stat(path.join(storage.root, "objects", "f.txt"));
      expect(fileStat.mode & 0o777).toBe(0o600);
    }
  });
});

describe.runIf(process.platform === "win32")("real Windows ACL hardening", () => {
  // 文本描述可能把本地管理员的 SID 写成 LA。先核对原始单条规则，避免规则合并
  // 掩盖重复授权。只有遇到别名时才请系统解析身份，同一个别名只需解析一次。
  async function expectPrivateAccess(sid: string, descriptors: string[]) {
    const accounts = new Set<string>();
    for (const descriptor of descriptors) {
      const match = /^D:P(?:AI)?\(A;OICI;FA;;;([A-Za-z0-9-]+)\)$/.exec(descriptor);
      expect(match, descriptor).not.toBeNull();
      if (match) accounts.add(match[1]);
    }
    for (const account of accounts) {
      if (account === sid) continue;
      const { stdout } = await exec(shell, [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
        "[System.Security.AccessControl.RawSecurityDescriptor]::new($env:IH_TEST_DACL).DiscretionaryAcl[0].SecurityIdentifier.Value",
      ], { windowsHide: true, env: { ...process.env, IH_TEST_DACL: `D:P(A;OICI;FA;;;${account})` } });
      expect(stdout.trim()).toBe(sid);
    }
  }

  async function currentSid() {
    const sid = (await exec(account, ["/user", "/fo", "csv", "/nh"])).stdout.match(/S-1-\d+(?:-\d+)*/)?.[0];
    if (!sid) throw new Error("missing current account SID");
    return sid;
  }

  async function access(directory: string) {
    const aclFile = uniqueRoot() + ".acl";
    await exec(acl, [directory, "/save", aclFile]);
    return (await fs.readFile(aclFile, "utf16le")).split(/\r?\n/)[1];
  }

  it("首次打开凭据库不依赖启动目录或 PATH 中的系统工具", async () => {
    const cwd = uniqueRoot() + " [启动]";
    await fs.mkdir(cwd);
    // 单独启动，避免进程缓存的账户标识掩盖首次查询失败。父进程环境不变。
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
    const entry = new URL("../src/private-path.ts", import.meta.url).href;
    await exec(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", [
      "const { openSecureStorage } = await import(process.argv[1]);",
      "const store = await openSecureStorage('provider-credentials', { dirs: ['keys'] });",
      "await store.writeFileAtomic('keys/test.key', 'sample');",
    ].join("\n"), entry], { cwd, env: { ...env, Path: cwd }, windowsHide: true });
    const root = path.join(cwd, "provider-credentials");
    const keys = path.join(root, "keys");
    expect(await fs.readFile(path.join(keys, "test.key"), "utf8")).toBe("sample");
    await expectPrivateAccess(await currentSid(), [await access(root), await access(keys)]);
  });

  it("removes unrelated explicit grants on reopen and keeps existing content", async () => {
    const root = uniqueRoot() + " [存储] & 'private'";
    await fs.mkdir(root);
    const sid = await currentSid();
    await exec(acl, [root, "/grant", "*S-1-5-18:(OI)(CI)(F)", "*S-1-5-32-544:(OI)(CI)(F)"]);
    expect(await access(root)).toContain(";;;BA)");
    const storage = await openSecureStorage(root, { dirs: ["objects"] });
    await storage.writeFile("objects/data", "kept");
    const initial = await access(root);
    const child = await access(storage.resolve("objects"));
    await exec(acl, [root, "/grant", "*S-1-5-32-545:(OI)(CI)(R)"]);
    expect(await access(root)).toContain(";;;BU)");
    const reopened = await openSecureStorage(root, { dirs: [] });
    await expectPrivateAccess(sid, [initial, child, await access(root)]);
    expect(await reopened.readTextFile("objects/data")).toBe("kept");
  });

  it("restricts the storage root to the current user only", async () => {
    const root = uniqueRoot();
    const storage = await openSecureStorage(root, { dirs: ["objects"] });
    const [{ stdout: whoamiOut }, { stdout: aclOut }] = await Promise.all([
      exec(account),
      exec(acl, [root]),
    ]);
    const currentUser = whoamiOut.trim().toLowerCase();
    expect(aclOut.toLowerCase()).toContain(currentUser);
    expect(aclOut.toLowerCase()).not.toContain("everyone");
    expect(aclOut.toLowerCase()).not.toContain("builtin\\");
    // newly created subdirs inherit the same restricted ACL
    const child = await exec(acl, [path.join(storage.root, "objects")]);
    expect(child.stdout.toLowerCase()).not.toContain("everyone");
  });
});
