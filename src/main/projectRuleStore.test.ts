import { execFile } from "node:child_process";
import syncFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProjectRuleError,
  readProjectRules,
  updateProjectRule,
} from "./projectRuleStore";

const execFileAsync = promisify(execFile);
const active = (): boolean => true;
const roots: string[] = [];
const allowRead: Parameters<typeof updateProjectRule>[2] = { op: "add", kind: "allow", spec: "Read" };
const denyWrite: Parameters<typeof updateProjectRule>[2] = { op: "add", kind: "deny", spec: "Write(notes.md)" };

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-project-rules-"));
  roots.push(root);
  return root;
}

async function writeConfig(root: string, value: unknown): Promise<string> {
  const configPath = path.join(root, ".innocence", "config.json");
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, JSON.stringify(value, null, 2), "utf8");
  return configPath;
}

async function readConfig(root: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(path.join(root, ".innocence", "config.json"), "utf8")) as Record<string, unknown>;
}

function permissions(config: Record<string, unknown>): Record<string, unknown> {
  return config.permissions as Record<string, unknown>;
}

async function expectCode(promise: Promise<unknown>, code: ProjectRuleError["code"]): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(ProjectRuleError);
  await expect(promise).rejects.toMatchObject({ code });
}

function defer(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function symlinkOrSkip(target: string, link: string, kind: "file" | "dir" | "junction"): Promise<{ skipped: boolean }> {
  try {
    if (kind === "junction") await fs.symlink(target, link, "junction");
    else await fs.symlink(target, link, kind);
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      const result = { skipped: true };
      return result;
    }
    throw error;
  }
  return { skipped: false };
}

describe("project rule reads", () => {
  it("reads both rule arrays and gives missing and equivalent empty configs different content versions", async () => {
    const root = await fixture();
    const missing = await readProjectRules(root);
    expect(missing).toEqual({ version: expect.any(String), allow: [], deny: [] });

    await writeConfig(root, { permissions: { allow: [], deny: [] } });
    const empty = await readProjectRules(root);
    expect(empty).toEqual({ version: expect.any(String), allow: [], deny: [] });
    expect(empty.version).not.toBe(missing.version);

    await writeConfig(root, { permissions: { allow: ["Read(docs/guide.md)"], deny: ["Bash(npm test)"] } });
    expect(await readProjectRules(root)).toEqual({
      version: expect.any(String),
      allow: ["Read(docs/guide.md)"],
      deny: ["Bash(npm test)"],
    });
    await expect(fs.lstat(path.join(root, ".innocence", "config.json"))).resolves.toBeDefined();
  });

  it("does not invent a version or empty result for malformed JSON or invalid config shapes", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const original = await fs.readFile(configPath, "utf8");

    for (const invalid of [
      "{ not json",
      "null",
      "[]",
      JSON.stringify({ permissions: null }),
      JSON.stringify({ permissions: [] }),
      JSON.stringify({ permissions: { allow: "Read" } }),
      JSON.stringify({ permissions: { deny: [42] } }),
      JSON.stringify({ permissions: { allow: [""] } }),
      JSON.stringify({ permissions: { deny: ["Read("] } }),
    ]) {
      await fs.writeFile(configPath, invalid, "utf8");
      await expectCode(readProjectRules(root), "configInvalid");
      expect(await fs.readFile(configPath, "utf8")).toBe(invalid);
    }

    await fs.writeFile(configPath, original, "utf8");
    expect((await readProjectRules(root)).allow).toEqual(["Read"]);
  });

  it("distinguishes an unreadable file and an invalid config path from a missing file", async () => {
    const unreadableRoot = await fixture();
    await writeConfig(unreadableRoot, { permissions: { allow: ["Read"] } });
    const readFile = fs.readFile.bind(fs);
    const expectedConfigPath = await fs.realpath(path.join(unreadableRoot, ".innocence", "config.json"));
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      if (path.resolve(String(args[0])) === path.resolve(expectedConfigPath)) {
        throw Object.assign(new Error("simulated read failure"), { code: "EACCES" });
      }
      return readFile(...args);
    });
    await expectCode(readProjectRules(unreadableRoot), "readFailed");
    readSpy.mockRestore();

    const nonDirectoryRoot = await fixture();
    await fs.writeFile(path.join(nonDirectoryRoot, ".innocence"), "not a directory", "utf8");
    await expectCode(readProjectRules(nonDirectoryRoot), "readFailed");
    await expectCode(updateProjectRule(nonDirectoryRoot, "any", allowRead, active), "readFailed");
  });

  it("rejects a config-file link that would redirect config access", async () => {
    const linkedFileRoot = await fixture();
    const outside = await fixture();
    const outsideConfig = await writeConfig(outside, { permissions: { allow: ["Read"] } });
    const before = await fs.readFile(outsideConfig, "utf8");
    const linkedFilePath = path.join(await fs.realpath(linkedFileRoot), ".innocence", "config.json");
    await fs.mkdir(path.dirname(linkedFilePath), { recursive: true });
    const link = await symlinkOrSkip(outsideConfig, linkedFilePath, "file");
    if (link.skipped) {
      const lstat = fs.lstat.bind(fs);
      const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
        if (path.resolve(String(args[0])).toLowerCase() === path.resolve(linkedFilePath).toLowerCase()) {
          return { isSymbolicLink: () => true, isFile: () => false } as Awaited<ReturnType<typeof fs.lstat>>;
        }
        return lstat(...args);
      }) as typeof fs.lstat);
      await expectCode(readProjectRules(linkedFileRoot), "readFailed");
      await expectCode(updateProjectRule(linkedFileRoot, "any", allowRead, active), "readFailed");
      lstatSpy.mockRestore();
    } else {
      await expectCode(readProjectRules(linkedFileRoot), "readFailed");
      await expectCode(updateProjectRule(linkedFileRoot, "any", allowRead, active), "readFailed");
    }
    expect(await fs.readFile(outsideConfig, "utf8")).toBe(before);
  });

  it("rejects directory and junction links that would redirect config access", async (context) => {
    const outside = await fixture();
    const outsideConfig = await writeConfig(outside, { permissions: { allow: ["Read"] } });
    const before = await fs.readFile(outsideConfig, "utf8");
    const linkedDirectoryRoot = await fixture();
    const linkedDirectory = path.join(linkedDirectoryRoot, ".innocence");
    if ((await symlinkOrSkip(outside, linkedDirectory, "junction")).skipped) { context.skip(); return; }
    await expectCode(readProjectRules(linkedDirectoryRoot), "readFailed");
    await expectCode(updateProjectRule(linkedDirectoryRoot, "any", allowRead, active), "readFailed");
    expect(await fs.readFile(outsideConfig, "utf8")).toBe(before);

    if (process.platform !== "win32") {
      const linkedUnixDirectoryRoot = await fixture();
      const linkedUnixDirectory = path.join(linkedUnixDirectoryRoot, ".innocence");
      if ((await symlinkOrSkip(outside, linkedUnixDirectory, "dir")).skipped) { context.skip(); return; }
      await expectCode(readProjectRules(linkedUnixDirectoryRoot), "readFailed");
      await expectCode(updateProjectRule(linkedUnixDirectoryRoot, "any", allowRead, active), "readFailed");
      expect(await fs.readFile(outsideConfig, "utf8")).toBe(before);
    }
  });
});

describe("project rule updates", () => {
  it("creates a missing config with one explicit allow rule and no extra rule", async () => {
    const root = await fixture();
    const missing = await readProjectRules(root);
    const saved = await updateProjectRule(root, missing.version, allowRead, active);

    expect(saved).toEqual({ version: expect.any(String), allow: ["Read"], deny: [] });
    expect(saved.version).not.toBe(missing.version);
    expect(await readConfig(root)).toEqual({ permissions: { allow: ["Read"] } });
    expect((await readProjectRules(root)).version).toBe(saved.version);

    await expectCode(updateProjectRule(root, missing.version, allowRead, active), "stale");
    expect((await readProjectRules(root)).allow).toEqual(["Read"]);
  });

  it("deduplicates only an exact same-kind spec and leaves existing duplicates and bytes intact", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read", "Read"], deny: ["Read(docs/guide.md)"] } });
    const before = await readProjectRules(root);
    const originalBytes = await fs.readFile(configPath);
    const originalStat = await fs.stat(configPath);
    const writeSpy = vi.spyOn(fs, "writeFile");
    const renameSpy = vi.spyOn(syncFs, "renameSync");
    const writeCalls = writeSpy.mock.calls.length;
    const renameCalls = renameSpy.mock.calls.length;

    const sameKind = await updateProjectRule(root, before.version, allowRead, active);
    expect(sameKind).toEqual(before);
    expect(await fs.readFile(configPath)).toEqual(originalBytes);
    expect((await fs.stat(configPath)).mtimeMs).toBe(originalStat.mtimeMs);
    expect((await fs.stat(configPath)).ino).toBe(originalStat.ino);
    expect(writeSpy).toHaveBeenCalledTimes(writeCalls);
    expect(renameSpy).toHaveBeenCalledTimes(renameCalls);

    const otherKind = await updateProjectRule(root, before.version, { op: "add", kind: "allow", spec: "Read(docs/guide.md)" }, active);
    expect(otherKind.allow).toEqual(["Read", "Read", "Read(docs/guide.md)"]);
    expect(otherKind.deny).toEqual(["Read(docs/guide.md)"]);
    expect(permissions(await readConfig(root)).allow).toEqual(otherKind.allow);
  });

  it("does not deduplicate a spec that differs from the existing rule text", async () => {
    const root = await fixture();
    await writeConfig(root, { permissions: { allow: ["Read(docs/guide.md)"] } });
    const before = await readProjectRules(root);
    const saved = await updateProjectRule(root, before.version, { op: "add", kind: "allow", spec: " Read(docs/guide.md) " }, active);
    expect(saved.allow).toEqual(["Read(docs/guide.md)", " Read(docs/guide.md) "]);
  });

  it("appends explicit deny rules in order without changing existing rules", async () => {
    const root = await fixture();
    await writeConfig(root, { permissions: { allow: ["Read"], deny: ["Write(notes.md)", "Write(notes.md)"] } });
    const before = await readProjectRules(root);
    const saved = await updateProjectRule(root, before.version, { op: "add", kind: "deny", spec: "Write(secrets.md)" }, active);

    expect(saved.deny).toEqual(["Write(notes.md)", "Write(notes.md)", "Write(secrets.md)"]);
    expect(permissions(await readConfig(root))).toMatchObject({ allow: ["Read"] });
  });

  it("rejects invalid rule additions without modifying the config", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    const originalBytes = await fs.readFile(configPath);
    for (const spec of ["", "Read("]) {
      await expectCode(updateProjectRule(root, before.version, { op: "add", kind: "allow", spec }, active), "configInvalid");
      expect(await fs.readFile(configPath)).toEqual(originalBytes);
    }
  });

  it("revokes only the exact indexed occurrence and preserves duplicates and neighbors", async () => {
    const root = await fixture();
    await writeConfig(root, { permissions: { allow: ["Read", "Edit(src/**)", "Read", "Write"] } });
    const before = await readProjectRules(root);
    const saved = await updateProjectRule(
      root,
      before.version,
      { op: "remove", kind: "allow", spec: "Read", index: 2 },
      active,
    );

    expect(saved.allow).toEqual(["Read", "Edit(src/**)", "Write"]);
    expect(permissions(await readConfig(root)).allow).toEqual(saved.allow);
    expect(permissions(await readConfig(root)).deny).toBeUndefined();
  });

  it("rejects revocation without an exact index and preserves the original config", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read", "Read", "Edit(src/**)"] } });
    const before = await readProjectRules(root);
    const originalBytes = await fs.readFile(configPath);

    for (const change of [
      { op: "remove", kind: "allow", spec: "Read" },
      { op: "remove", kind: "allow", spec: "Read", index: -1 },
      { op: "remove", kind: "allow", spec: "Read", index: 3 },
      { op: "remove", kind: "allow", spec: "Read", index: 1.5 },
      { op: "remove", kind: "allow", spec: "Read", index: 0.5 as number },
      { op: "remove", kind: "allow", spec: "Edit(src/**)", index: 0 },
      { op: "remove", kind: "deny", spec: "Read", index: 0 },
    ] satisfies Parameters<typeof updateProjectRule>[2][]) {
      await expectCode(updateProjectRule(root, before.version, change, active), "configInvalid");
      expect(await fs.readFile(configPath)).toEqual(originalBytes);
    }
  });

  it("preserves unknown config, permissions, rule order, and tool service fields", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, {
      theme: "user-choice",
      custom: { nested: [1, { keep: true }] },
      permissions: {
        allow: ["Read(docs/guide.md)"],
        deny: ["Write(secrets.md)"],
        futurePermissionOption: { keep: "unchanged" },
      },
      mcpServers: { local: { command: "run", args: ["--flag"], env: { KEEP: "yes" } } },
    });
    const before = await readProjectRules(root);
    const saved = await updateProjectRule(
      root,
      before.version,
      { op: "add", kind: "allow", spec: "Edit(docs/guide.md)" },
      active,
    );
    const config = await readConfig(root);

    expect(config).toEqual({
      theme: "user-choice",
      custom: { nested: [1, { keep: true }] },
      permissions: {
        allow: ["Read(docs/guide.md)", "Edit(docs/guide.md)"],
        deny: ["Write(secrets.md)"],
        futurePermissionOption: { keep: "unchanged" },
      },
      mcpServers: { local: { command: "run", args: ["--flag"], env: { KEEP: "yes" } } },
    });
    expect(saved.allow).toEqual(["Read(docs/guide.md)", "Edit(docs/guide.md)"]);
    expect((await fs.lstat(configPath)).isFile()).toBe(true);
  });

  it("serializes concurrent canonical-equivalent updates with exactly one version winner", async () => {
    const root = await fixture();
    const missing = await readProjectRules(root);
    const expectedDeny = ["Write(one.md)", "Write(two.md)", "Write(three.md)"];
    const updates = expectedDeny.map((spec) => updateProjectRule(root, missing.version, { op: "add", kind: "deny", spec }, active));
    const outcomesPromise = Promise.allSettled(updates);
    const outcomes = await outcomesPromise;
    const winner = outcomes.find((outcome) => outcome.status === "fulfilled");
    const staleOutcomes = outcomes.filter((outcome) => outcome.status === "rejected");

    expect(winner).toMatchObject({ status: "fulfilled", value: { deny: [expect.any(String)] } });
    expect(staleOutcomes).toHaveLength(2);
    expect(staleOutcomes.every((outcome) => outcome.status === "rejected" && outcome.reason instanceof ProjectRuleError && outcome.reason.code === "stale")).toBe(true);
    expect((await readProjectRules(root)).deny).toEqual(winner!.value.deny);
    expect(permissions(await readConfig(root)).deny).toEqual(winner!.value.deny);
    expect(expectedDeny).toContain(winner!.value.deny[0]);
    expect((await fs.readdir(path.join(root, ".innocence"))).sort()).toEqual(["config.json"]);
  });

  it("uses the canonical project as the serialization key with either spelling winning", async (context) => {
    if (process.platform !== "win32") { context.skip(); return; }
    for (const variantFirst of [false, true]) {
      const root = await fixture();
      const missing = await readProjectRules(root);
      const canonicalRoot = await fs.realpath(root);
      const firstRoot = variantFirst ? `${root.toUpperCase()}${path.sep}.` : root;
      const secondRoot = variantFirst ? root : `${root.toUpperCase()}${path.sep}.`;
      const firstInQueue = defer();
      const releaseFirstRead = defer();
      const lstat = fs.lstat.bind(fs);
      let observed = false;
      const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
        if (!observed && path.resolve(String(args[0])).toLowerCase() === path.join(canonicalRoot, ".innocence", "config.json").toLowerCase()) {
          observed = true;
          firstInQueue.resolve();
          await releaseFirstRead.promise;
        }
        return lstat(...args);
      }) as typeof fs.lstat);
      try {
        const first = updateProjectRule(firstRoot, missing.version, { op: "add", kind: "deny", spec: variantFirst ? "Write(variant.md)" : "Write(canonical.md)" }, active);
        await firstInQueue.promise;
        const second = updateProjectRule(secondRoot, missing.version, { op: "add", kind: "deny", spec: variantFirst ? "Write(canonical.md)" : "Write(variant.md)" }, active);
        const observedBoth = Promise.allSettled([first, second]);
        releaseFirstRead.resolve();
        const outcomes = await observedBoth;
        const winners = outcomes.filter((outcome) => outcome.status === "fulfilled");
        const losers = outcomes.filter((outcome) => outcome.status === "rejected");

        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(losers[0]).toMatchObject({ status: "rejected", reason: { code: "stale" } });
        const winningSpec = variantFirst ? "Write(variant.md)" : "Write(canonical.md)";
        expect(winners[0]).toMatchObject({ status: "fulfilled", value: { deny: [winningSpec] } });
        expect(permissions(await readConfig(root)).deny).toEqual([winningSpec]);
        expect((await fs.readdir(path.join(canonicalRoot, ".innocence"))).sort()).toEqual(["config.json"]);
      } finally {
        releaseFirstRead.resolve();
        lstatSpy.mockRestore();
      }
    }
  });

  it("changes the content version when only an unknown config field changes", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    await writeConfig(root, { permissions: { allow: ["Read"] }, custom: { changed: true } });
    await expectCode(updateProjectRule(root, before.version, denyWrite, active), "stale");
    expect(await readConfig(root)).toEqual({ permissions: { allow: ["Read"] }, custom: { changed: true } });
    await expect(fs.lstat(configPath)).resolves.toBeDefined();
  });

  it("rejects a stale no-op before deduplication can return without a write", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    await fs.writeFile(configPath, JSON.stringify({ permissions: { allow: ["Read", "Edit"] } }, null, 2), "utf8");
    const externalBytes = await fs.readFile(configPath);
    await expectCode(updateProjectRule(root, before.version, allowRead, active), "stale");
    expect(await fs.readFile(configPath)).toEqual(externalBytes);
  });

  it("读取后若外部已移除重复规则，不发布失效的成功回执", async () => {
    const root = await fixture();
    const file = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    const external = JSON.stringify({ permissions: { allow: ["Edit"] } }, null, 2);
    const read = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementationOnce(async (...args: Parameters<typeof fs.readFile>) => {
      const result = await read(...args);
      await fs.writeFile(file, external, "utf8");
      return result;
    });
    await expectCode(updateProjectRule(root, before.version, allowRead, active), "stale");
    expect(await fs.readFile(file, "utf8")).toBe(external);
    expect(await fs.readdir(path.dirname(file))).toEqual(["config.json"]);
  });

  it("rejects an expired no-op before deduplication can return without a write", async () => {
    const root = await fixture();
    await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    await expectCode(updateProjectRule(root, before.version, allowRead, () => false), "expired");
  });

  it("rejects a stale version after an external same-length, same-mtime edit", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    const stat = await fs.stat(configPath);
    await fs.writeFile(configPath, JSON.stringify({ permissions: { allow: ["Edit"] } }, null, 2), "utf8");
    await fs.utimes(configPath, stat.atime, stat.mtime);
    const originalBytes = await fs.readFile(configPath);

    await expectCode(updateProjectRule(root, before.version, denyWrite, active), "stale");
    expect(await fs.readFile(configPath)).toEqual(originalBytes);
  });

  it.each(["edit", "create", "edit-and-chmod"])("拒绝最后一次异步检查期间的外部变更（%s）", async (operation) => {
    const root = await fixture();
    const file = path.join(await fs.realpath(root), ".innocence", "config.json");
    const original = { permissions: { allow: ["Read"] }, other: "old" };
    if (operation !== "create") await writeConfig(root, original);
    const snapshot = await readProjectRules(root);
    const external = JSON.stringify({ ...original, other: "new" }, null, 2);
    const lstat = fs.lstat.bind(fs);
    let tempChecks = 0;
    let changed = false;
    vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const name = String(args[0]);
      if (name.endsWith(".tmp")) tempChecks++;
      if (name !== file || changed || tempChecks < 2) return lstat(...args);
      // 先取得旧的检查结果，在调用方收到结果前让另一写入者完成。
      const prior = await lstat(file).catch(() => undefined);
      await fs.writeFile(file, external, "utf8");
      if (prior) await fs.utimes(file, prior.atime, prior.mtime);
      if (operation === "edit-and-chmod") await fs.chmod(file, 0o444);
      changed = true;
      if (!prior) throw Object.assign(new Error("previously missing"), { code: "ENOENT" });
      return prior;
    }) as typeof fs.lstat);

    try {
      await expectCode(updateProjectRule(root, snapshot.version, denyWrite, active), "stale");
    } finally {
      if (operation === "edit-and-chmod") await fs.chmod(file, 0o644);
    }
    expect(changed).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe(external);
    expect(await fs.readdir(path.dirname(file))).toEqual(["config.json"]);
    const current = await readProjectRules(root);
    expect((await updateProjectRule(root, current.version, denyWrite, active)).deny).toEqual(["Write(notes.md)"]);
    expect((await readConfig(root)).other).toBe("new");
  });

  it("首次写入时若外部刚创建文件则不覆盖", async () => {
    const root = await fixture();
    const missing = await readProjectRules(root);
    const file = path.join(await fs.realpath(root), ".innocence", "config.json");
    const external = '{"other":"created elsewhere"}';
    const link = syncFs.linkSync;
    const publish = vi.spyOn(syncFs, "linkSync").mockImplementationOnce((source, target) => {
      syncFs.writeFileSync(file, external, { encoding: "utf8", flag: "wx" });
      link(source, target);
    });
    await expectCode(updateProjectRule(root, missing.version, allowRead, active), "stale");
    expect(publish).toHaveBeenCalledOnce();
    expect(await fs.readFile(file, "utf8")).toBe(external);
    expect(await fs.readdir(path.dirname(file))).toEqual(["config.json"]);
  });

  it("rechecks the version immediately before commit and does not overwrite an external edit", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    const reachedTempWrite = defer();
    const releaseTempWrite = defer();
    const writeFile = fs.writeFile.bind(fs);
    const canonicalDirectory = path.join(await fs.realpath(root), ".innocence");
    let intercepted = false;
    const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => {
      const result = await writeFile(...args);
      if (!intercepted && path.dirname(String(args[0])) === canonicalDirectory) {
        intercepted = true;
        reachedTempWrite.resolve();
        await releaseTempWrite.promise;
      }
      return result;
    });
    const pending = updateProjectRule(root, before.version, denyWrite, active);
    const observed = expectCode(pending, "stale");
    try {
      await reachedTempWrite.promise;
      await fs.writeFile(configPath, JSON.stringify({ permissions: { allow: ["Read"], deny: ["Write(external.md)"] } }, null, 2), "utf8");
      const externalBytes = await fs.readFile(configPath);
      releaseTempWrite.resolve();
      await observed;
      expect(await fs.readFile(configPath)).toEqual(externalBytes);
      expect((await fs.readdir(path.join(root, ".innocence"))).sort()).toEqual(["config.json"]);
    } finally {
      releaseTempWrite.resolve();
      writeSpy.mockRestore();
      await pending.catch(() => undefined);
    }
  });

  it("does not begin a write for an already expired request", async () => {
    const root = await fixture();
    const before = await readProjectRules(root);
    const writeSpy = vi.spyOn(fs, "writeFile");
    await expectCode(updateProjectRule(root, before.version, allowRead, () => false), "expired");
    expect(writeSpy).not.toHaveBeenCalled();
    await expect(fs.lstat(path.join(root, ".innocence", "config.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rechecks cancellation after serialized work starts but before the first write", async () => {
    const root = await fixture();
    const missing = await readProjectRules(root);
    let running = true;
    const firstReachedWrite = defer();
    const releaseFirstWrite = defer();
    const secondReachedRead = defer();
    const releaseSecondRead = defer();
    const writeFile = fs.writeFile.bind(fs);
    const readFile = fs.readFile.bind(fs);
    let firstWriteBlocked = false;
    let secondReadBlocked = false;
    const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => {
      if (!firstWriteBlocked) {
        firstWriteBlocked = true;
        firstReachedWrite.resolve();
        await releaseFirstWrite.promise;
      }
      return writeFile(...args);
    });
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      if (firstWriteBlocked && !secondReadBlocked) {
        secondReadBlocked = true;
        secondReachedRead.resolve();
        await releaseSecondRead.promise;
      }
      return readFile(...args);
    });
    const first = updateProjectRule(root, missing.version, { op: "add", kind: "deny", spec: "Write(first.md)" }, () => true);
    const observed = first.then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    await firstReachedWrite.promise;
    const second = updateProjectRule(root, missing.version, allowRead, () => running);
    const secondReached = second.then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    const observedBoth = Promise.allSettled([first, second]);
    try {
      releaseFirstWrite.resolve();
      await secondReachedRead.promise;
      running = false;
      releaseSecondRead.resolve();
      expect(await observedBoth).toEqual([
        { status: "fulfilled", value: { version: expect.any(String), allow: [], deny: ["Write(first.md)"] } },
        { status: "rejected", reason: expect.objectContaining({ code: "expired" }) },
      ]);
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(readSpy).toHaveBeenCalled();
      expect((await readProjectRules(root)).allow).toEqual([]);
      expect((await readProjectRules(root)).deny).toEqual(["Write(first.md)"]);
    } finally {
      releaseFirstWrite.resolve();
      releaseSecondRead.resolve();
      running = true;
      writeSpy.mockRestore();
      readSpy.mockRestore();
      await observed;
      await secondReached;
    }
  });

  it.each(["existing", "missing"])("does not yield between the final active check and publishing a %s config", async (kind) => {
    const root = await fixture();
    if (kind === "existing") await writeConfig(root, {});
    const before = await readProjectRules(root);
    let requestActive = true;
    let canceledInMicrotask = false;
    let renameObservedCancellation = true;
    let armed = false;
    const reachedTempWrite = defer();
    const releaseTempWrite = defer();
    const microtaskScheduled = defer();
    const writeFile = fs.writeFile.bind(fs);
    const canonicalDirectory = path.join(await fs.realpath(root), ".innocence");
    let intercepted = false;
    const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => {
      const result = await writeFile(...args);
      if (!intercepted && path.dirname(String(args[0])) === canonicalDirectory) {
        intercepted = true;
        armed = true;
        reachedTempWrite.resolve();
        await releaseTempWrite.promise;
      }
      return result;
    });
    const method = kind === "existing" ? "renameSync" : "linkSync";
    const publish = syncFs[method];
    const renameSpy = vi.spyOn(syncFs, method).mockImplementation((from, to) => {
      renameObservedCancellation = canceledInMicrotask;
      publish(from, to);
    });
    const pending = updateProjectRule(root, before.version, allowRead, () => {
      if (!armed) return requestActive;
      const stillActive = requestActive;
      if (stillActive) {
        requestActive = false;
        queueMicrotask(() => {
          canceledInMicrotask = true;
          microtaskScheduled.resolve();
        });
      }
      return stillActive;
    });
    try {
      await reachedTempWrite.promise;
      releaseTempWrite.resolve();
      const saved = await pending;
      await microtaskScheduled.promise;

      expect(saved.allow).toEqual(["Read"]);
      expect(canceledInMicrotask).toBe(true);
      expect(renameObservedCancellation).toBe(false);
    } finally {
      releaseTempWrite.resolve();
      writeSpy.mockRestore();
      renameSpy.mockRestore();
    }
  });

  it("rechecks a long-lived request immediately before commit and cleans its temporary file", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    let requestActive = true;
    const reachedTempWrite = defer();
    const releaseTempWrite = defer();
    const writeFile = fs.writeFile.bind(fs);
    const canonicalDirectory = path.join(await fs.realpath(root), ".innocence");
    let intercepted = false;
    const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => {
      const result = await writeFile(...args);
      if (!intercepted && path.dirname(String(args[0])) === canonicalDirectory) {
        intercepted = true;
        reachedTempWrite.resolve();
        await releaseTempWrite.promise;
      }
      return result;
    });
    const pending = updateProjectRule(root, before.version, denyWrite, () => requestActive);
    const observed = expectCode(pending, "expired");
    const originalBytes = await fs.readFile(configPath);
    try {
      await reachedTempWrite.promise;
      requestActive = false;
      releaseTempWrite.resolve();
      await observed;
      expect(intercepted).toBe(true);
      expect(await fs.readFile(configPath)).toEqual(originalBytes);
      expect((await fs.readdir(path.join(root, ".innocence"))).sort()).toEqual(["config.json"]);
    } finally {
      releaseTempWrite.resolve();
      requestActive = true;
      writeSpy.mockRestore();
      await pending.catch(() => undefined);
    }
  });

  it("keeps the original rules and removes temporary files after a temporary write failure", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    const originalBytes = await fs.readFile(configPath);
    const writeFile = fs.writeFile.bind(fs);
    const writePaths: string[] = [];
    const canonicalDirectory = path.join(await fs.realpath(root), ".innocence");
    const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => {
      writePaths.push(String(args[0]));
      await writeFile(...args);
      throw new Error("simulated temporary write failure");
    });
    await expectCode(updateProjectRule(root, before.version, denyWrite, active), "writeFailed");
    writeSpy.mockRestore();

    expect(writePaths).toHaveLength(1);
    expect(path.dirname(writePaths[0]!)).toBe(canonicalDirectory);
    expect(path.basename(writePaths[0]!)).not.toBe("config.json");
    expect(await fs.readFile(configPath)).toEqual(originalBytes);
    expect((await readdir(root, ".innocence")).sort()).toEqual(["config.json"]);
    expect((await readProjectRules(root)).version).toBe(before.version);
  });

  it("preserves an existing config file's Unix permission mode", async (context) => {
    if (process.platform === "win32") { context.skip(); return; }
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    await fs.chmod(configPath, 0o640);
    const before = await readProjectRules(root);
    await updateProjectRule(root, before.version, denyWrite, active);
    expect((await fs.stat(configPath)).mode & 0o777).toBe(0o640);
  });

  it("keeps the original rules and removes temporary files after a replacement failure", async () => {
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    const originalBytes = await fs.readFile(configPath);
    const renameSpy = vi.spyOn(syncFs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("simulated replacement failure"), { code: "EACCES" });
    });
    await expectCode(updateProjectRule(root, before.version, denyWrite, active), "writeFailed");
    renameSpy.mockRestore();

    expect(await fs.readFile(configPath)).toEqual(originalBytes);
    expect((await readProjectRules(root)).version).toBe(before.version);
    expect((await readdir(root, ".innocence")).sort()).toEqual(["config.json"]);
  });

  it("refuses to replace a config file that became a link before commit", async (context) => {
    if (process.platform === "win32") { context.skip(); return; }
    const root = await fixture();
    const configPath = await writeConfig(root, { permissions: { allow: ["Read"] } });
    const before = await readProjectRules(root);
    const outside = await fixture();
    const outsideConfig = await writeConfig(outside, { permissions: { allow: ["Outside"] } });
    const outsideBytes = await fs.readFile(outsideConfig);
    const reachedTempWrite = defer();
    const releaseTempWrite = defer();
    const writeFile = fs.writeFile.bind(fs);
    const canonicalDirectory = path.join(await fs.realpath(root), ".innocence");
    let intercepted = false;
    const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => {
      const result = await writeFile(...args);
      if (!intercepted && path.dirname(String(args[0])) === canonicalDirectory) {
        intercepted = true;
        reachedTempWrite.resolve();
        await releaseTempWrite.promise;
      }
      return result;
    });
    const pending = updateProjectRule(root, before.version, denyWrite, active);
    const observed = pending.then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    let skipped = false;
    try {
      await reachedTempWrite.promise;
      await fs.rm(configPath);
      const link = await symlinkOrSkip(outsideConfig, configPath, "file");
      if (link.skipped) {
        skipped = true;
        context.skip();
        return;
      }
      releaseTempWrite.resolve();
      expect(await observed).toMatchObject({ status: "rejected", error: { code: "readFailed" } });
      expect(await fs.readFile(outsideConfig)).toEqual(outsideBytes);
      expect((await fs.readdir(path.join(root, ".innocence"))).sort()).toEqual(["config.json"]);
    } finally {
      releaseTempWrite.resolve();
      writeSpy.mockRestore();
      if (!skipped) await observed;
    }
  });

  it("preserves an existing Git index byte-for-byte while changing project rules", async (context) => {
    const git = await execFileAsync("git", ["--version"]).then(() => true).catch(() => false);
    if (!git) { context.skip(); return; }
    const root = await fixture();
    // 新仓库暂存一个文件就有真实索引，无需配置身份或创建提交。
    const runGit = (...args: string[]) => execFileAsync("git", ["-C", root, ...args], { cwd: root });
    await runGit("init", "--quiet");
    await fs.writeFile(path.join(root, "tracked.txt"), "staged change\n", "utf8");
    await runGit("add", "tracked.txt");
    await fs.writeFile(path.join(root, "untracked.txt"), "leave me alone\n", "utf8");
    const indexStat = await fs.stat(path.join(root, ".git", "index"));
    const indexBytes = await fs.readFile(path.join(root, ".git", "index"));
    await writeConfig(root, { permissions: { allow: ["Read"] }, mcpServers: { keep: { command: "run" } } });
    const before = await readProjectRules(root);

    const saved = await updateProjectRule(
      root,
      before.version,
      { op: "remove", kind: "allow", spec: "Read", index: 0 },
      active,
    );

    expect(saved.allow).toEqual([]);
    expect(await fs.readFile(path.join(root, ".git", "index"))).toEqual(indexBytes);
    expect((await fs.stat(path.join(root, ".git", "index"))).mtimeMs).toBe(indexStat.mtimeMs);
    expect(await fs.readFile(path.join(root, "untracked.txt"), "utf8")).toBe("leave me alone\n");
    expect((await runGit("diff", "--cached", "--name-only")).stdout.trim()).toBe("tracked.txt");
  });
});

async function readdir(root: string, directory: string): Promise<string[]> {
  return fs.readdir(path.join(root, directory));
}
