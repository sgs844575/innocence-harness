import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertWritableGitPath, createGitAdapter, overlayBaselineAt, resolveProjectRoot, sha256,
} from "../src/index.ts";
import { createGitFixture, fileExists, gitExec, readRepoFile, tempDir, track, trackDir, writeRepoFile } from "./fixtures.ts";

describe("项目根与工作树登记根", () => {
  it("捕获和重放限制在子目录，检查点以项目为根，保留仓库的同名文件", async () => {
    const { root } = track(await createGitFixture({
      committed: { "file.txt": "original", "app/file.txt": "project", "app/remove.txt": "in project" },
      untracked: { "app/local.txt": "private", "application/local.txt": "outside" },
    }));
    await writeRepoFile(root, "file.txt", "outside draft");
    await writeRepoFile(root, "app/file.txt", "inside draft");
    const git = createGitAdapter();
    const baseline = await git.captureBaseline(path.join(root, "app"));
    expect(baseline.projectPath).toBe("app");
    expect(baseline.entries.map((entry) => entry.path)).toEqual(["app/file.txt", "app/local.txt"]);
    const lease = await git.createWorktree({ root, path: path.join(trackDir(await tempDir()), "tree") });
    await git.overlayBaseline(lease, baseline);
    expect(await readRepoFile(lease.path, "file.txt")).toBe("original");
    expect(await readRepoFile(lease.path, "app/file.txt")).toBe("inside draft");
    const checkpoint = new TextEncoder().encode("from checkpoint");
    const recovered = await git.recoverWorktree({
      root, path: lease.path, baseCommit: lease.baseCommit, baseline,
      checkpointFiles: [{ path: "file.txt", hash: sha256(checkpoint) }, { path: "remove.txt", hash: null }],
      readContent: async () => checkpoint,
    });
    expect(recovered.path).toBe(lease.path);
    expect(await readRepoFile(lease.path, "file.txt")).toBe("original");
    expect(await readRepoFile(lease.path, "app/file.txt")).toBe("from checkpoint");
    expect(await fileExists(path.join(lease.path, "app/remove.txt"))).toBe(false);
    await git.destroyWorktree(recovered);
  });

  it("只展开折叠未跟踪目录中属于项目的文件，空项目也可在工作树内创建", async () => {
    const { root } = track(await createGitFixture({
      committed: { "root.txt": "base" },
      untracked: { "new/deep/notes": "draft", "new/sibling/notes": "other" },
    }));
    const git = createGitAdapter();
    const baseline = await git.captureBaseline(path.join(root, "new/deep"));
    expect(baseline.entries.map((entry) => entry.path)).toEqual(["new/deep/notes"]);
    await fs.mkdir(path.join(root, "new/empty"));
    const empty = await git.captureBaseline(path.join(root, "new/empty"));
    expect(empty.entries).toEqual([]);
    const tree = trackDir(await tempDir());
    await overlayBaselineAt(tree, empty);
    expect(await fs.readdir(path.join(tree, "new/empty"))).toEqual([]);
  });

  it("已暂存重命名只重放项目内的移入和移出，项目外文件维持原提交", async () => {
    const { root } = track(await createGitFixture({
      committed: { "app/out": "outgoing", "outside": "incoming", "app/old": "renamed" },
      postSetup: async (repo) => {
        await gitExec(repo, ["mv", "app/out", "moved"]);
        await gitExec(repo, ["mv", "outside", "app/in"]);
        await gitExec(repo, ["mv", "app/old", "app/new"]);
      },
    }));
    const git = createGitAdapter();
    const baseline = await git.captureBaseline(path.join(root, "app"));
    expect(baseline.entries.map((entry) => entry.path)).toEqual(["app/in", "app/new", "app/old", "app/out"]);
    expect(baseline.entries.find((entry) => entry.path === "app/in")?.origPath).toBeNull();
    expect(baseline.entries.find((entry) => entry.path === "app/new")?.origPath).toBe("app/old");
    const lease = await git.createWorktree({ root, path: path.join(trackDir(await tempDir()), "tree") });
    await git.overlayBaseline(lease, baseline);
    expect((await fs.readdir(path.join(lease.path, "app"))).sort()).toEqual(["in", "new"]);
    expect(await readRepoFile(lease.path, "outside")).toBe("incoming");
    expect(await fileExists(path.join(lease.path, "moved"))).toBe(false);
    await git.destroyWorktree(lease);
  });

  it("拒绝项目根及中间目录的链接，不能借基线读取或删除外部文件", async () => {
    const { root } = track(await createGitFixture({ committed: { "app/inner/notes": "base" } }));
    const tree = trackDir(await tempDir());
    const outside = trackDir(await tempDir());
    await writeRepoFile(outside, "inner/notes", "protected");
    await fs.symlink(path.join(root, "app"), path.join(root, "alias"), "junction");
    await expect(createGitAdapter().captureBaseline(path.join(root, "alias/inner"))).rejects.toThrow();
    await fs.symlink(outside, path.join(tree, "app"), "junction");
    await expect(resolveProjectRoot(tree, "app/inner")).rejects.toThrow();
    await fs.rm(path.join(root, "app/inner/notes"));
    const baseline = await createGitAdapter().captureBaseline(path.join(root, "app/inner"));
    await expect(overlayBaselineAt(tree, baseline)).rejects.toThrow();
    expect(await readRepoFile(outside, "inner/notes")).toBe("protected");
  });

  it("捕获时忽略嵌套的元数据目录，保留正常的点文件", async () => {
    const { root } = track(await createGitFixture({
      committed: { "tracked": "base" },
      untracked: { "new/.git/private": "internal", "new/readme": "user", "new/deep/.gitignore": "" },
    }));
    const baseline = await createGitAdapter().captureBaseline(root);
    expect(baseline.entries.map((entry) => entry.path)).toEqual(["new/deep/.gitignore", "new/readme"]);
  });

  it.each([".git/index", "project/.GiT/data", "project/.GIT ./config", "dir/.git:stream", "../outside"])(
    "拒绝写入和重放 %s", async (relativePath) => {
      expect(() => assertWritableGitPath(relativePath)).toThrow();
      const root = trackDir(await tempDir());
      await expect(resolveProjectRoot(root, relativePath)).rejects.toThrow();
      await expect(overlayBaselineAt(root, {
        root, branch: null, headCommit: null, entries: [{
          path: relativePath, origPath: null, xy: "??", staged: false, dirty: false,
          untracked: true, hash: null, mode: null, indexMode: null,
        }],
      })).rejects.toThrow();
    },
  );
});
