import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createGitAdapter, GitRecoveryError, sha256, type RecoverWorktreeInput } from "../src/index.ts";
import { createGitFixture, gitExec, readRepoFile, tempDir, track, trackDir, writeRepoFile } from "./fixtures.ts";

async function missing(parent: string, tree: string) {
  const expected = await fs.realpath(parent);
  const actual = await fs.realpath(tree);
  if (path.dirname(actual) !== expected || !(await fs.lstat(tree)).isDirectory()) throw new Error("Unsafe fixture");
  await fs.rm(actual, { recursive: true, force: true, maxRetries: 3 });
}

async function setup() {
  const repo = track(await createGitFixture({
    committed: { "outside.txt": "unrelated\n", "app/removed.md": "base\n", "app/edit.md": "base\n" },
    dirty: { "app/AGENTS.md": "baseline\n", "app/team.txt": "same\n" },
  }));
  const parent = trackDir(await tempDir("innocence-preserve-"));
  const adapter = createGitAdapter();
  const baseline = await adapter.captureBaseline(path.join(repo.root, "app"));
  const lease = await adapter.createWorktree({ root: repo.root, path: path.join(parent, "项目 route") });
  await adapter.overlayBaseline(lease, baseline);
  const checkpoint = Buffer.from("checkpoint\n");
  const readContent = vi.fn(async () => checkpoint);
  const input: RecoverWorktreeInput = {
    root: repo.root, path: lease.path, baseCommit: lease.baseCommit, baseline, preserveExisting: true,
    checkpointFiles: [
      { path: "AGENTS.md", hash: sha256(checkpoint) }, { path: "edit.md", hash: sha256(checkpoint) },
      { path: "removed.md", hash: sha256(checkpoint) }, { path: "new.md", hash: null },
    ],
    readContent,
  };
  return { parent, repo, tree: lease.path, input, readContent, adapter, recover: () => createGitAdapter().recoverWorktree(input) };
}

async function snapshot(file: string) {
  const { ino, dev, mode, mtimeNs, ctimeNs } = await fs.stat(file, { bigint: true });
  return { ino, dev, mode, mtimeNs, ctimeNs, bytes: await fs.readFile(file) };
}

it("健康的原工作树原地重开，保留导入、手改、新建、删除、只读和暂存区，不接触未改动文件", async () => {
  const { tree, input, recover, readContent } = await setup();
  const file = (name: string) => path.join(tree, "app", name);
  await writeRepoFile(tree, "app/AGENTS.md", "baseline\nappended\n");
  await writeRepoFile(tree, "app/edit.md", "staged\n");
  await gitExec(tree, ["add", "app/edit.md"]);
  await writeRepoFile(tree, "app/edit.md", "manual\n");
  await writeRepoFile(tree, "app/new.md", "new\n");
  await fs.unlink(file("removed.md"));
  await fs.chmod(file("team.txt"), 0o444);
  try {
    const index = path.resolve(tree, (await gitExec(tree, ["rev-parse", "--git-path", "index"])).stdout.trim());
    const inspect = () => Promise.all([file("AGENTS.md"), file("team.txt"), file("edit.md"), file("new.md"), index].map(snapshot));
    const before = await inspect();
    await expect(recover()).resolves.toMatchObject({ path: tree, baseCommit: input.baseCommit });
    await expect(recover()).resolves.toMatchObject({ path: tree });
    expect(readContent).not.toHaveBeenCalled();
    expect(await inspect()).toEqual(before);
    await expect(fs.lstat(file("removed.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readRepoFile(tree, "outside.txt")).toBe("unrelated\n");
  } finally { await fs.chmod(file("team.txt"), 0o644); }
}, 60_000);

it.each(["pointer", "swapped", "attached", "base", "repo"] as const)(
  "登记或实际归属不明 (%s) 必须拒绝，普通目录与错误的分离工作树均不能重放", async mode => {
    const { tree, parent, input, adapter, recover, readContent } = await setup();
    const marker = path.join(tree, ".git");
    await writeRepoFile(tree, "app/AGENTS.md", "keep\n");
    if (mode === "pointer") await fs.unlink(marker);
    if (mode === "swapped") {
      const other = await adapter.createWorktree({ root: input.root, path: path.join(parent, "different") });
      await fs.copyFile(path.join(other.path, ".git"), marker);
    }
    if (mode === "attached") await gitExec(tree, ["switch", "-c", "manual-branch"]);
    if (mode === "base") input.baseCommit = "f".repeat(40);
    if (mode === "repo") input.baseline.root = parent;
    await expect(recover()).rejects.toBeInstanceOf(GitRecoveryError);
    expect(readContent).not.toHaveBeenCalled();
    expect(await readRepoFile(tree, "app/AGENTS.md")).toBe("keep\n");
  }, 60_000,
);

it("缺失时仍按原基准和子项目检查点恢复，保留另一个工作树的离线登记", async () => {
  const { tree, parent, input, adapter, recover, readContent } = await setup();
  const other = await adapter.createWorktree({ root: input.root, path: path.join(parent, "offline") });
  await missing(parent, other.path);
  await missing(parent, tree);
  await expect(recover()).resolves.toMatchObject({ path: tree });
  expect(readContent).toHaveBeenCalledTimes(3);
  expect(await readRepoFile(tree, "app/AGENTS.md")).toBe("checkpoint\n");
  expect(await readRepoFile(tree, "app/team.txt")).toBe("same\n");
  const registrations = (await gitExec(input.root, ["worktree", "list", "--porcelain"])).stdout;
  expect(registrations).toContain("/offline");
  await writeRepoFile(tree, "app/AGENTS.md", "new\n");
  await recover();
  expect(await readRepoFile(tree, "app/AGENTS.md")).toBe("new\n");
  expect(readContent).toHaveBeenCalledTimes(3);
}, 90_000);

it("重建中检查点失败，不能把半恢复目录当成健康工作树，也不能删用户之后新增的文件", async () => {
  const { tree, parent, input, recover, readContent } = await setup();
  await missing(parent, tree);
  let calls = 0;
  input.readContent = async () => {
    if (++calls === 2) {
      await writeRepoFile(tree, "app/manual.md", "new\n");
      return Buffer.from("wrong");
    }
    return readContent();
  };
  await expect(recover()).rejects.toBeInstanceOf(GitRecoveryError);
  await writeRepoFile(tree, "app/AGENTS.md", "manual\n");
  input.readContent = readContent;
  await expect(recover()).rejects.toBeInstanceOf(GitRecoveryError);
  expect(await readRepoFile(tree, "app/manual.md")).toBe("new\n");
  expect(await readRepoFile(tree, "app/AGENTS.md")).toBe("manual\n");
}, 90_000);

it.each(["folder", "changed", "created", "marker"] as const)(
  "重建读取期间 %s 被替换或新增时不覆盖、不清理现场", async mode => {
    const { tree, parent, input, recover, readContent } = await setup();
    await missing(parent, tree);
    const marker = path.join(parent, "." + path.basename(tree) + ".rebuilding");
    let first = true;
    input.readContent = async () => {
      if (first) {
        first = false;
        if (mode === "folder") await fs.rename(tree, path.join(parent, "prior"));
        if (mode === "marker") {
          await fs.rename(marker, marker + ".original");
          await fs.writeFile(marker, "replacement");
        } else {
          const file = mode === "created" ? "app/new.md" : "app/AGENTS.md";
          await writeRepoFile(tree, file, "manual\n");
        }
      }
      return readContent();
    };
    await expect(recover()).rejects.toBeInstanceOf(GitRecoveryError);
    if (mode === "marker") expect(await fs.readFile(marker, "utf8")).toBe("replacement");
    else expect(await readRepoFile(tree, mode === "created" ? "app/new.md" : "app/AGENTS.md")).toBe("manual\n");
    await expect(recover()).rejects.toThrow(/incomplete prior worktree recovery/);
  }, 90_000,
);

it("同名已有标记被保留，不接管也不清理", async () => {
  const { tree, parent, recover, readContent } = await setup();
  const marker = path.join(parent, "." + path.basename(tree) + ".rebuilding");
  await fs.writeFile(marker, "manual", { flag: "wx" });
  await expect(recover()).rejects.toThrow(/incomplete prior worktree recovery/);
  expect(readContent).not.toHaveBeenCalled();
  expect(await fs.readFile(marker, "utf8")).toBe("manual");
}, 60_000);

it("原项目也是分离工作树时只接管其独立子路由，不能把原项目本身当成目标", async () => {
  const { tree, parent, input, adapter } = await setup();
  const baseline = await adapter.captureBaseline(path.join(tree, "app"));
  const sibling = await adapter.createWorktree({ root: tree, path: path.join(parent, "alternate") });
  const route = { ...input, root: tree, path: sibling.path, baseline };
  await expect(adapter.recoverWorktree(route)).resolves.toMatchObject({ path: sibling.path });
  await expect(adapter.recoverWorktree({ ...route, path: tree })).rejects.toBeInstanceOf(GitRecoveryError);
}, 90_000);

it.each(["edit.md", "new.md", "AGENTS.md"])(
  "读取基线后半段期间用户保存 %s，检查点不能重新认可、覆盖或删除它", async name => {
    const { tree, parent, input, recover } = await setup();
    await missing(parent, tree);
    const trigger = path.join(input.baseline.root, "app", "team.txt");
    let changed = false;
    const originalRead = fs.readFile;
    const read = vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      if (!changed && args[0] === trigger) {
        changed = true;
        await writeRepoFile(tree, "app/" + name, "saved by user\n");
      }
      return originalRead(...args);
    });
    try {
      await expect(recover()).rejects.toBeInstanceOf(GitRecoveryError);
      expect(changed).toBe(true);
      expect(await readRepoFile(tree, "app/" + name)).toBe("saved by user\n");
      await expect(recover()).rejects.toThrow(/incomplete prior worktree recovery/);
    } finally { read.mockRestore(); }
  }, 90_000,
);

it("基线和检查点重叠的只读文件只发布一次，保留源模式", async () => {
  const { tree, parent, input, recover } = await setup();
  await missing(parent, tree);
  const source = path.join(input.baseline.root, "app", "AGENTS.md");
  const target = path.join(tree, "app", "AGENTS.md");
  await fs.chmod(source, 0o444);
  const rename = vi.spyOn(fs, "rename");
  try {
    await recover();
    expect(await readRepoFile(tree, "app/AGENTS.md")).toBe("checkpoint\n");
    expect(rename.mock.calls.filter(([, to]) => to === target)).toHaveLength(1);
    expect((await fs.stat(target)).mode & 0o777).toBe(0o444);
  } finally {
    rename.mockRestore();
    await fs.chmod(source, 0o644);
    await fs.chmod(target, 0o644).catch(() => {});
  }
}, 90_000);


it.each(["tracked", "ignored", "untracked"] as const)(
  "提取刚刚重建的工作树初始状态时发生的 %s 手改不能成为检查点覆盖的依据", async mode => {
    const { tree, parent, input, recover, readContent } = await setup();
    await missing(parent, tree);
    const name = mode === "tracked" ? "app/edit.md" : "app/new.md";
    if (mode === "ignored") await fs.appendFile(path.join(input.baseline.root, ".git/info/exclude"), "\n/app/new.md\n", "utf8");
    const trigger = path.join(tree, "app", "team.txt");
    const initial = fs.lstat;
    let changed = false;
    const listener = vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      if (!changed && args[0] === trigger) {
        changed = true;
        await writeRepoFile(tree, name, "saved before snapshot\n");
      }
      return initial(...args);
    });
    try {
      await expect(recover()).rejects.toBeInstanceOf(GitRecoveryError);
      expect(changed).toBe(true);
      expect(readContent).not.toHaveBeenCalled();
      expect(await readRepoFile(tree, name)).toBe("saved before snapshot\n");
      await expect(recover()).rejects.toThrow(/incomplete prior worktree recovery/);
    } finally { listener.mockRestore(); }
  }, 90_000,
);
