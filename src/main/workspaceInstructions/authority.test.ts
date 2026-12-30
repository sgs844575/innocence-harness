import { expect, it } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { encodeSessionMeta } from "@innocenceharness/harness-electron";
import { createInstructionAuthority } from "./authority";
import { createInstructionHost } from "./host";
import { inspectInstructions } from "@innocenceharness/plugin-instructions";
import * as sessions from "../sessions";

async function fixture() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "instruction-owner-"));
  const dir = await fs.realpath(temp);
  const root = path.join(dir, "project");
  const stale = path.join(dir, "project-b");
  const data = path.join(dir, "data");
  await fs.mkdir(root);
  await fs.mkdir(stale);
  sessions.initSessionStore(data);
  const { id, createdAt } = sessions.createSession({ title: "one", workspaceRoot: root });
  const ref = { sessionId: id, createdAt };
  const file = sessions.getSessionTranscriptPath(id)!;
  const host = createInstructionHost({
    dataRoot: () => data, inspector: async () => inspectInstructions, session: sessions.readableSession,
    verified: createInstructionAuthority(sessions.getSessionTranscriptPath), sessions: sessions.listSessions,
    transcript: sessions.runtimeTranscriptFileFor, ready: () => true, persistedTask: () => false, task: () => undefined,
    worktreeDir: () => path.join(data, "tasks", "worktrees"), blocked: () => false,
    binding: () => undefined, fallback: () => root,
  });
  const client = { document: {}, current: () => true, pick: async () => null };
  const show = () => host.read(client, ref, "preview");
  const cleanup = async () => {
    await host.dispose();
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  };
  return { host, id, root, data, file, stale, client, ref, show, cleanup };
}

it("即使大小与修改时间已有核验，选中会话的索引指向异处也不得读取或写入", async () => {
  const f = await fixture();
  try {
    sessions.initSessionStore(f.data);
    const index = path.join(f.data, "sessions.json");
    const [row] = JSON.parse(await fs.readFile(index, "utf8"));
    expect(row.verified.size).toBe((await fs.stat(f.file)).size);
    const unchanged = await fs.readFile(f.file);
    await fs.writeFile(index, JSON.stringify([{ ...row, workspaceRoot: f.stale }]), "utf8");
    const indexBytes = await fs.readFile(index);
    sessions.initSessionStore(f.data);
    expect(sessions.getSession(f.id)?.workspaceRoot).toBe(f.stale);
    expect(await f.show()).toEqual({ state: "unavailable" });
    expect(await fs.readFile(f.file)).toEqual(unchanged);
    expect(await fs.readFile(index)).toEqual(indexBytes);
    expect(sessions.getSession(f.id)?.messagesLoaded).toBe(false);
    sessions.listMessages(f.id);
    expect(await f.show()).toMatchObject({ state: "preview", report: { root: f.root } });
  } finally { await f.cleanup(); }
});

it.each(["metadata", "deleting"])("预览后会话失效立即停止文件访问 %s", async mode => {
  const f = await fixture();
  try {
    const preview = await f.show();
    if (preview.state !== "preview") throw new Error("no preview");
    const verify = async () => {
      expect(await f.host.sources(f.client, preview.previewId)).toEqual({ ok: false, reason: "expired" });
      expect(await f.show()).toEqual({ state: "unavailable" });
    };
    if (mode === "metadata") {
      await fs.appendFile(f.file, encodeSessionMeta({ id: f.id, title: "other", createdAt: f.ref.createdAt,
        workspaceRoot: f.stale }, new Date().toISOString()), "utf8");
      await verify();
    } else {
      await sessions.deleteAfterDispose(f.id, verify);
    }
  } finally { await f.cleanup(); }
});


it("未完成历史任务扫描时，识别当次新建和分叉，不误认重新恢复的同名会话", async () => {
  const f = await fixture();
  try {
    expect(sessions.createdInCurrentStore(f.id)).toBe(true);
    const fork = await sessions.forkSession(f.id);
    expect(sessions.createdInCurrentStore(fork!.id)).toBe(true);
    sessions.initSessionStore(f.data);
    expect(sessions.createdInCurrentStore(f.id)).toBe(false);
    expect(sessions.createdInCurrentStore(fork!.id)).toBe(false);
  } finally { await f.cleanup(); }
});
