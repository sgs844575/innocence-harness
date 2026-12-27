import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSessionMeta, encodeTurnV2 } from "@innocenceharness/harness-electron";
import { readSessionMetaForRebuild } from "./sessionMetaRecovery";
import { createSession, getSessionTranscriptPath, initSessionStore, listMessages, listSessions } from "./sessions";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ic-rebuild-"));
  initSessionStore(dir);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function rebuildWith(transcript: (id: string) => string) {
  const { id } = createSession();
  writeFileSync(getSessionTranscriptPath(id)!, transcript(id), "utf8");
  rmSync(path.join(dir, "sessions.json"));
  initSessionStore(dir);
  return listSessions().find((session) => session.id === id)!;
}

const longTurn = (turnId: string) => encodeTurnV2(turnId, "t", [
  { role: "user", parts: [{ type: "text", text: "原始问题" }] },
  { role: "assistant", parts: [{ type: "text", text: "回答".repeat(100_000) }] },
]);

describe("缺失索引时恢复转录元数据", () => {
  it("旧分叉的首条自描述行夹在两个长轮次中，恢复项目、直接来源和创建时间", () => {
    const meta = {
      title: "父会话 · 分叉",
      createdAt: 123,
      workspaceRoot: "D:/项目",
      forkedFrom: { sessionId: "sess_parent", messageId: "cut" },
      aux: true,
    };
    const restored = rebuildWith((id) => longTurn("seed") + encodeSessionMeta({ id, ...meta }, "t1") + longTurn("next"));

    expect(restored).toMatchObject(meta);
    expect(listMessages(restored.id)).toHaveLength(4);
    initSessionStore(dir);
    expect(listSessions()[0]).toMatchObject(meta);
  });

  it("前缀已有旧标题时仍取最后一条完整、合法且属于本会话的记录", () => {
    const restored = rebuildWith((id) => {
      const meta = { id, title: "已更新", createdAt: 123, workspaceRoot: "D:/新目录" };
      return encodeSessionMeta({ ...meta, title: "旧标题" }, "t0")
        + longTurn("main")
        + encodeSessionMeta(meta, "t1").replace("\n", "\r\n")
        + '{"type":"session-meta",broken}\n'
        + JSON.stringify({ type: "session-meta", id, title: "缺少时间" }) + "\n"
        + encodeSessionMeta({ ...meta, id: "sess_other", title: "其他会话" }, "t2")
        + encodeSessionMeta({ ...meta, title: "缺少换行" }, "t3").trimEnd();
    });

    expect(restored).toMatchObject({ title: "已更新", workspaceRoot: "D:/新目录" });
  });

  it("旧转录只有长消息时保留从首问恢复标题的行为", () => {
    const restored = rebuildWith(() => longTurn("legacy"));
    expect(listMessages(restored.id)).toHaveLength(2);
    expect(listSessions()[0]?.title).toBe("原始问题");
  });

  it("自描述行的多字节字符跨块且整行超过一块时不截断", () => {
    const file = path.join(dir, "split.jsonl");
    const meta = { id: "sess_split", title: "跨块标题", createdAt: 123, workspaceRoot: "目录/".repeat(10_000) };
    const row = encodeSessionMeta(meta, "t");
    const padding = 64 * 1024 - 2 - Buffer.byteLength(row.slice(0, row.indexOf(meta.title)));
    writeFileSync(file, " ".repeat(padding) + "\n" + row, "utf8");

    expect(readSessionMetaForRebuild(file, meta.id)).toMatchObject(meta);
  });

  it("文件消失时返回空结果", () => {
    expect(readSessionMetaForRebuild(path.join(dir, "missing.jsonl"), "sess_missing")).toBeUndefined();
  });

  it("损坏的自描述行不阻止继续扫描，也不会覆盖其间的有效记录", () => {
    const file = path.join(dir, "corrupt.jsonl");
    const meta = { id: "sess_corrupt", title: "中间的有效记录", createdAt: 123 };
    const invalid = Buffer.from(encodeSessionMeta({ ...meta, title: "bad" }, "t0"));
    invalid[invalid.indexOf("bad")] = 0xff;
    writeFileSync(file, Buffer.concat([
      invalid,
      Buffer.from('{"type":"session-meta",broken}\n'),
      Buffer.from(encodeSessionMeta(meta, "t1")),
      invalid,
    ]));

    expect(readSessionMetaForRebuild(file, meta.id)).toMatchObject(meta);
  });
});
