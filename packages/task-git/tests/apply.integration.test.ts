/**
 * Task 3 step 5: three-way preflight and apply into the ORIGINAL workspace.
 * - baseline (default) mode: verify expected hashes, then reverse-apply the
 *   task increments; any mismatch writes nothing.
 * - isolated mode: compare base/current/incoming per file before writing the
 *   accepted patch; any divergence writes nothing.
 * After a successful apply the index must be byte-identical
 * (git ls-files -s + git diff --cached).
 * Also drives the flagship kill/restart -> continue -> final apply loop.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createGitAdapter, type ApplyJournalDto } from "../src/index.ts";
import {
  createGitFixture,
  fileExists,
  gitExec,
  indexSnapshot,
  readRepoFile,
  tempDir,
  track,
  trackDir,
  writeRepoFile,
} from "./fixtures.ts";

const sha256 = (content: string | Uint8Array): string =>
  createHash("sha256").update(content).digest("hex");
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Map-backed content reader port. */
function mapReader(entries: Record<string, string> = {}) {
  const store = new Map(Object.entries(entries));
  return {
    put: (hash: string, content: string) => store.set(hash, content),
    readContent: async (hash: string): Promise<Uint8Array> => {
      const content = store.get(hash);
      if (content === undefined) {
        throw new Error(`missing content for ${hash}`);
      }
      return enc(content);
    },
  };
}

describe("isolated mode apply", () => {
  it("applies accepted content into the original workspace and leaves the index untouched", async () => {
    const fixture = track(await createGitFixture({ committed: { "a.txt": "1\n" } }));
    const before = await indexSnapshot(fixture.root);
    const reader = mapReader();
    const incomingHash = sha256("2\n");
    reader.put(incomingHash, "2\n");

    const result = await createGitAdapter().applyAccepted({
      mode: "isolated",
      root: fixture.root,
      files: [{ path: "a.txt", baseHash: sha256("1\n"), incomingHash }],
      readContent: reader.readContent,
    });

    expect(result.conflicts).toEqual([]);
    expect(result.applied).toEqual(["a.txt"]);
    expect(await readRepoFile(fixture.root, "a.txt")).toBe("2\n");
    expect(await indexSnapshot(fixture.root)).toEqual(before);
  }, 60_000);

  it("writes new files as untracked without touching the index", async () => {
    const fixture = track(await createGitFixture({ committed: { "a.txt": "1\n" } }));
    const before = await indexSnapshot(fixture.root);
    const reader = mapReader();
    const createdHash = sha256("created\n");
    reader.put(createdHash, "created\n");

    const result = await createGitAdapter().applyAccepted({
      mode: "isolated",
      root: fixture.root,
      files: [{ path: "created.txt", baseHash: null, incomingHash: createdHash }],
      readContent: reader.readContent,
    });

    expect(result.applied).toEqual(["created.txt"]);
    expect(await readRepoFile(fixture.root, "created.txt")).toBe("created\n");
    const index = await gitExec(fixture.root, ["ls-files", "-s"]);
    expect(index.stdout).not.toContain("created.txt"); // still untracked
    expect(await indexSnapshot(fixture.root)).toEqual(before);
  }, 60_000);

  it("deletes files only in the worktree; the index keeps the entry", async () => {
    const fixture = track(await createGitFixture({ committed: { "a.txt": "1\n", "b.txt": "b\n" } }));
    const before = await indexSnapshot(fixture.root);

    const result = await createGitAdapter().applyAccepted({
      mode: "isolated",
      root: fixture.root,
      files: [
        { path: "a.txt", baseHash: sha256("1\n"), incomingHash: null },
        { path: "b.txt", baseHash: sha256("b\n"), incomingHash: sha256("b2\n") },
      ],
      readContent: async (hash) => {
        expect(hash).toBe(sha256("b2\n"));
        return enc("b2\n");
      },
    });

    expect(result.applied.sort()).toEqual(["a.txt", "b.txt"]);
    expect(await fileExists(path.join(fixture.root, "a.txt"))).toBe(false);
    expect(await readRepoFile(fixture.root, "b.txt")).toBe("b2\n");
    const index = await gitExec(fixture.root, ["ls-files", "-s"]);
    expect(index.stdout).toContain("a.txt"); // index untouched
    expect(await indexSnapshot(fixture.root)).toEqual(before);
  }, 60_000);

  it("applies onto a read-only dirty file in the original workspace", async () => {
    // the user's file carries the readonly bit; the accepted patch must
    // still replace its bytes and keep the readonly mode
    const fixture = track(await createGitFixture({ committed: { "a.txt": "1\n" } }));
    const target = path.join(fixture.root, "a.txt");
    await fs.chmod(target, 0o444);
    try {
      const result = await createGitAdapter().applyAccepted({
        mode: "isolated",
        root: fixture.root,
        files: [{ path: "a.txt", baseHash: sha256("1\n"), incomingHash: sha256("2\n") }],
        readContent: async () => enc("2\n"),
      });
      expect(result.conflicts).toEqual([]);
      expect(result.applied).toEqual(["a.txt"]);
      expect(await readRepoFile(fixture.root, "a.txt")).toBe("2\n");
      expect((await fs.lstat(target)).mode & 0o7777).toBe(0o444); // mode preserved
    } finally {
      await fs.chmod(target, 0o666).catch(() => undefined);
    }
  }, 60_000);

  it("conflicts on external concurrent modification and writes nothing", async () => {
    const fixture = track(await createGitFixture({ committed: { "a.txt": "1\n", "b.txt": "b\n" } }));
    const reader = mapReader();
    const hash2 = sha256("2\n");
    const hashB2 = sha256("b2\n");
    reader.put(hash2, "2\n");
    reader.put(hashB2, "b2\n");

    // external concurrent modification of a.txt AFTER the base was taken
    await writeRepoFile(fixture.root, "a.txt", "external edit\n");

    const result = await createGitAdapter().applyAccepted({
      mode: "isolated",
      root: fixture.root,
      files: [
        { path: "a.txt", baseHash: sha256("1\n"), incomingHash: hash2 },
        { path: "b.txt", baseHash: sha256("b\n"), incomingHash: hashB2 },
      ],
      readContent: reader.readContent,
    });

    expect(result.applied).toEqual([]);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]!.path).toBe("a.txt");
    expect(result.conflicts[0]!.expected).toBe(sha256("1\n"));
    expect(result.conflicts[0]!.actual).toBe(sha256("external edit\n"));
    // all-or-nothing: the clean b.txt write never happened either
    expect(await readRepoFile(fixture.root, "a.txt")).toBe("external edit\n");
    expect(await readRepoFile(fixture.root, "b.txt")).toBe("b\n");
  }, 60_000);

  it("treats a file that already matches the incoming content as clean", async () => {
    const fixture = track(await createGitFixture({ committed: { "a.txt": "1\n" } }));
    await writeRepoFile(fixture.root, "a.txt", "2\n"); // already applied externally
    const report = await createGitAdapter().preflightApply({
      mode: "isolated",
      root: fixture.root,
      files: [{ path: "a.txt", baseHash: sha256("1\n"), incomingHash: sha256("2\n") }],
      readContent: async () => enc("2\n"),
    });
    expect(report.clean).toBe(true);
    expect(report.conflicts).toEqual([]);
  }, 60_000);

  it("conflicts when the base says absent but the file now exists", async () => {
    const fixture = track(await createGitFixture({ committed: { "a.txt": "1\n" } }));
    await writeRepoFile(fixture.root, "new.txt", "appeared meanwhile\n");
    const report = await createGitAdapter().preflightApply({
      mode: "isolated",
      root: fixture.root,
      files: [{ path: "new.txt", baseHash: null, incomingHash: sha256("incoming\n") }],
      readContent: async () => enc("incoming\n"),
    });
    expect(report.clean).toBe(false);
    expect(report.conflicts[0]!.expected).toBeNull();
    expect(report.conflicts[0]!.actual).toBe(sha256("appeared meanwhile\n"));
  }, 60_000);
});

describe("baseline mode reverse apply", () => {
  it("原子替换失败后关闭未落盘的单文件事务，避免重启误回滚", async () => {
    const root = trackDir(await tempDir());
    await fs.writeFile(path.join(root, "a.txt"), "current");
    await fs.chmod(path.join(root, "a.txt"), 0o444);
    const records: ApplyJournalDto[] = [];
    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(Object.assign(new Error("write failed"), { code: "EIO" }));
    try {
      await expect(createGitAdapter().applyAccepted({
        mode: "baseline", root,
        files: [{ path: "a.txt", expectedHash: sha256("current"), restoreHash: sha256("old") }],
        readContent: async () => enc("old"),
        journal: {
          backup: async (_file, bytes) => sha256(bytes),
          write: async (record) => { records.push(structuredClone(record)); },
        },
      })).rejects.toThrow("write failed");
      expect((await fs.stat(path.join(root, "a.txt"))).mode & 0o222).toBe(0);
    } finally {
      rename.mockRestore();
      await fs.chmod(path.join(root, "a.txt"), 0o666);
    }
    expect(await readRepoFile(root, "a.txt")).toBe("current");
    expect(records.at(-1)).toMatchObject({ committed: true, entries: [] });
  });

  it("已删除文件的父目录被替换为目录链接时拒绝还原", async () => {
    const root = trackDir(await tempDir());
    const outside = trackDir(await tempDir());
    await fs.symlink(outside, path.join(root, "sub"), process.platform === "win32" ? "junction" : "dir");
    await expect(createGitAdapter().applyAccepted({
      mode: "baseline", root,
      files: [{ path: "sub/gone.txt", expectedHash: null, restoreHash: sha256("previous") }],
      readContent: async () => enc("previous"),
    })).rejects.toThrow(/unsafe/i);
    expect(await fs.readdir(outside)).toEqual([]);
  });
  it("以子目录工作区为预检、还原和日志的共同根，仓库顶层的同名文件不变", async () => {
    const { root } = track(await createGitFixture({
      untracked: { "a.txt": "change", "sub/a.txt": "change" },
    }));
    const sub = path.join(root, "sub");
    const records: ApplyJournalDto[] = [];
    const input = {
      mode: "baseline" as const,
      root: sub,
      files: [{ path: "a.txt", expectedHash: sha256("change"), restoreHash: sha256("old") }],
      readContent: async () => enc("old"),
      journal: {
        backup: async (_file: string, bytes: Uint8Array) => sha256(bytes),
        write: async (record: ApplyJournalDto) => { records.push(structuredClone(record)); },
      },
    };
    const adapter = createGitAdapter();
    expect(await adapter.applyAccepted(input)).toEqual({ applied: ["a.txt"], conflicts: [] });
    expect(await readRepoFile(sub, "a.txt")).toBe("old");
    expect(await readRepoFile(root, "a.txt")).toBe("change");
    expect(records.at(-1)).toMatchObject({ root: await fs.realpath(sub), committed: true });
    expect(await adapter.preflightApply(input)).toEqual({
      clean: false,
      conflicts: [{ path: "a.txt", expected: sha256("change"), actual: sha256("old") }],
    });
  }, 60_000);

  it.each([
    { step: "read", before: "change", desired: "old", external: "edit" },
    { step: "read", before: "change", desired: "old", external: null },
    { step: "backup", before: "change", desired: "old", external: "edit" },
    { step: "journal", before: "change", desired: "old", external: "edit" },
    { step: "journal", before: "change", desired: "old", external: "old" },
    { step: "journal", before: null, desired: "old", external: "created" },
    { step: "journal", before: "new", desired: null, external: "edit" },
    { step: "journal", before: "new", desired: null, external: null },
  ])("还原在 $step 期间检测到外部修改 $before → $external 后，拒绝写入 $desired", async ({
    step, before, desired, external,
  }) => {
    const { root } = track(await createGitFixture({ staged: { "staged.txt": "keep" } }));
    const target = path.join(root, "a.txt");
    if (before !== null) await fs.writeFile(target, before);
    const index = await fs.readFile(path.join(root, ".git", "index"));
    const records: ApplyJournalDto[] = [];
    const edit = async () => {
      if (external === null) await fs.unlink(target);
      else await fs.writeFile(target, external);
    };
    const expectedHash = before === null ? null : sha256(before);
    const restoreHash = desired === null ? null : sha256(desired);
    const result = await createGitAdapter().applyAccepted({
      mode: "baseline",
      root,
      files: [{ path: "a.txt", expectedHash, restoreHash }],
      readContent: async () => {
        if (step === "read") await edit();
        return enc(desired!);
      },
      journal: {
        backup: async (_file, bytes) => {
          expect(sha256(bytes)).toBe(expectedHash);
          if (step === "backup") await edit();
          return sha256(bytes);
        },
        write: async (record) => {
          records.push(structuredClone(record));
          if (step === "journal" && records.length === 1) await edit();
        },
      },
    });
    expect(result).toEqual({
      applied: [],
      conflicts: [{ path: "a.txt", expected: expectedHash, actual: external === null ? null : sha256(external) }],
    });
    if (external === null) expect(await fileExists(target)).toBe(false);
    else expect(await readRepoFile(root, "a.txt")).toBe(external);
    if (records.length > 0) {
      expect(records.at(-1)).toMatchObject({ transactionId: records[0]!.transactionId, committed: true, entries: [] });
    }
    expect(await fs.readFile(path.join(root, ".git", "index"))).toEqual(index);
    expect((await fs.readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  }, 60_000);

  it("重试原子替换前仍会复查文件，保留占用期间的外部修改", async () => {
    const { root } = track(await createGitFixture({ untracked: { "a.txt": "change" } }));
    const target = path.join(root, "a.txt");
    const rename = vi.spyOn(fs, "rename").mockImplementationOnce(async () => {
      await fs.writeFile(target, "late edit");
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    try {
      const result = await createGitAdapter().applyAccepted({
        mode: "baseline",
        root,
        files: [{ path: "a.txt", expectedHash: sha256("change"), restoreHash: sha256("old") }],
        readContent: async () => enc("old"),
      });
      expect(rename).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        applied: [],
        conflicts: [{ path: "a.txt", expected: sha256("change"), actual: sha256("late edit") }],
      });
      expect(await readRepoFile(root, "a.txt")).toBe("late edit");
    } finally {
      rename.mockRestore();
    }
  }, 60_000);

  it("restores task increments to the checkpoint state after verifying expected hashes", async () => {
    const fixture = track(await createGitFixture({ committed: { "a.txt": "checkpoint\n" } }));
    const before = await indexSnapshot(fixture.root);
    // task increments: modified a.txt and created task.txt
    await writeRepoFile(fixture.root, "a.txt", "increment\n");
    await writeRepoFile(fixture.root, "task.txt", "scratch\n");

    const result = await createGitAdapter().applyAccepted({
      mode: "baseline",
      root: fixture.root,
      files: [
        { path: "a.txt", expectedHash: sha256("increment\n"), restoreHash: sha256("checkpoint\n") },
        { path: "task.txt", expectedHash: sha256("scratch\n"), restoreHash: null },
      ],
      readContent: async (hash) => {
        expect(hash).toBe(sha256("checkpoint\n"));
        return enc("checkpoint\n");
      },
    });

    expect(result.conflicts).toEqual([]);
    expect(result.applied.sort()).toEqual(["a.txt", "task.txt"]);
    expect(await readRepoFile(fixture.root, "a.txt")).toBe("checkpoint\n");
    expect(await fileExists(path.join(fixture.root, "task.txt"))).toBe(false);
    expect(await indexSnapshot(fixture.root)).toEqual(before);
  }, 60_000);

  it("writes nothing when any expected hash mismatches", async () => {
    const fixture = track(await createGitFixture({ committed: { "a.txt": "checkpoint\n" } }));
    await writeRepoFile(fixture.root, "a.txt", "increment\n");
    await writeRepoFile(fixture.root, "task.txt", "scratch\n");
    // external tampering AFTER the increments were recorded
    await writeRepoFile(fixture.root, "a.txt", "TAMPER\n");

    const result = await createGitAdapter().applyAccepted({
      mode: "baseline",
      root: fixture.root,
      files: [
        { path: "a.txt", expectedHash: sha256("increment\n"), restoreHash: sha256("checkpoint\n") },
        { path: "task.txt", expectedHash: sha256("scratch\n"), restoreHash: null },
      ],
      readContent: async () => enc("checkpoint\n"),
    });

    expect(result.applied).toEqual([]);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]!.path).toBe("a.txt");
    expect(result.conflicts[0]!.actual).toBe(sha256("TAMPER\n"));
    // nothing was touched: tampered file AND the untouched increment survive
    expect(await readRepoFile(fixture.root, "a.txt")).toBe("TAMPER\n");
    expect(await readRepoFile(fixture.root, "task.txt")).toBe("scratch\n");
  }, 60_000);
});

describe("preflightApply", () => {
  it("reports exactly what applyAccepted would conflict on, without writing", async () => {
    const fixture = track(await createGitFixture({ committed: { "a.txt": "1\n" } }));
    await writeRepoFile(fixture.root, "a.txt", "external edit\n");
    const input = {
      mode: "isolated" as const,
      root: fixture.root,
      files: [{ path: "a.txt", baseHash: sha256("1\n"), incomingHash: sha256("2\n") }],
      readContent: async () => enc("2\n"),
    };
    const report = await createGitAdapter().preflightApply(input);
    expect(report.clean).toBe(false);
    expect(report.conflicts[0]!.path).toBe("a.txt");
    // no writes happened
    expect(await readRepoFile(fixture.root, "a.txt")).toBe("external edit\n");
  }, 60_000);

  it("rejects applying outside a Git repository", async () => {
    const dir = trackDir(await tempDir());
    await expect(
      createGitAdapter().preflightApply({
        mode: "isolated",
        root: dir,
        files: [{ path: "a.txt", baseHash: null, incomingHash: sha256("x\n") }],
        readContent: async () => enc("x\n"),
      }),
    ).rejects.toThrow(/not a Git repository/i);
  }, 30_000);

  it("refuses writes that target .git", async () => {
    const fixture = track(await createGitFixture({ committed: { "a.txt": "1\n" } }));
    await expect(
      createGitAdapter().applyAccepted({
        mode: "isolated",
        root: fixture.root,
        files: [{ path: ".git/index", baseHash: null, incomingHash: sha256("evil\n") }],
        readContent: async () => enc("evil\n"),
      }),
    ).rejects.toThrow(/\.git/);
    expect(await indexSnapshot(fixture.root)).toContain("--cached--"); // repo still healthy
  }, 30_000);
});

describe("kill/restart loop (subroute round, crash, continue, final apply)", () => {
  it("survives an abandoned lease, keeps running, and finally applies into the original workspace", async () => {
    const fixture = track(
      await createGitFixture({
        committed: { "app.ts": "v1\n", "user.md": "user base\n" },
        dirty: { "user.md": "user notes\n" },
        untracked: { "scratch.txt": "scratch\n" },
      }),
    );
    const adapter = createGitAdapter();
    const baseline = await adapter.captureBaseline(fixture.root);
    const parent = trackDir(await tempDir("innocence-worktree-"));
    const worktreePath = path.join(parent, "wt");

    // open the isolated task workspace
    const lease = await adapter.createWorktree({ root: fixture.root, path: worktreePath });
    await adapter.overlayBaseline(lease, baseline);

    // subroute round 1 inside the worktree
    await writeRepoFile(lease.path, "app.ts", "v2\n");
    await writeRepoFile(lease.path, "feature.ts", "feature one\n");
    const reader = mapReader();
    reader.put(sha256("v2\n"), "v2\n");
    reader.put(sha256("feature one\n"), "feature one\n");
    reader.put(sha256("v3\n"), "v3\n");
    const checkpoint1 = [
      { path: "app.ts", hash: sha256("v2\n") },
      { path: "feature.ts", hash: sha256("feature one\n") },
    ];

    // KILL: the lease is abandoned (no closeLease, worktree dir lost entirely)
    await fs.rm(worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    // RESTART with a fresh adapter instance; recovery rebuilds and replays checkpoint 1
    const adapter2 = createGitAdapter();
    const recovered = await adapter2.recoverWorktree({
      root: fixture.root,
      path: worktreePath,
      baseCommit: lease.baseCommit,
      baseline,
      checkpointFiles: checkpoint1,
      readContent: reader.readContent,
    });
    expect(await readRepoFile(recovered.path, "app.ts")).toBe("v2\n");
    expect(await readRepoFile(recovered.path, "feature.ts")).toBe("feature one\n");
    expect(await readRepoFile(recovered.path, "user.md")).toBe("user notes\n");

    // continue running: round 2 produces a new checkpoint
    await writeRepoFile(recovered.path, "app.ts", "v3\n");
    const checkpoint2 = [
      { path: "app.ts", hash: sha256("v3\n") },
      { path: "feature.ts", hash: sha256("feature one\n") },
    ];
    // a second kill, this time the directory survives but the process died
    const adapter3 = createGitAdapter();
    const recovered2 = await adapter3.recoverWorktree({
      root: fixture.root,
      path: worktreePath,
      baseCommit: lease.baseCommit,
      baseline,
      checkpointFiles: checkpoint2,
      readContent: reader.readContent,
    });
    expect(await readRepoFile(recovered2.path, "app.ts")).toBe("v3\n");

    // FINAL APPLY: accepted content lands in the ORIGINAL workspace, whose
    // files are still at their baseline state.
    const indexBefore = await indexSnapshot(fixture.root);
    const result = await adapter3.applyAccepted({
      mode: "isolated",
      root: fixture.root,
      files: [
        { path: "app.ts", baseHash: sha256("v1\n"), incomingHash: sha256("v3\n") },
        { path: "feature.ts", baseHash: null, incomingHash: sha256("feature one\n") },
      ],
      readContent: reader.readContent,
    });
    expect(result.conflicts).toEqual([]);
    expect(result.applied.sort()).toEqual(["app.ts", "feature.ts"]);
    expect(await readRepoFile(fixture.root, "app.ts")).toBe("v3\n");
    expect(await readRepoFile(fixture.root, "feature.ts")).toBe("feature one\n");
    // user's own uncommitted work survived and the index never moved
    expect(await readRepoFile(fixture.root, "user.md")).toBe("user notes\n");
    expect(await readRepoFile(fixture.root, "scratch.txt")).toBe("scratch\n");
    expect(await indexSnapshot(fixture.root)).toBe(indexBefore); // index identical despite worktree changes

    // teardown: only explicit task deletion destroys the worktree
    await adapter3.destroyWorktree(recovered2);
    expect(await fileExists(worktreePath)).toBe(false);
  }, 180_000);
});
