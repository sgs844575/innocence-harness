import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { staticSpineSuite } from "@innocenceharness/harness-electron";
import type { PermissionMode, PolicyRule } from "@innocenceharness/harness-permissions";
import { sha256Bytes } from "@innocenceharness/task-workspace";
import { approvalChange, type ApprovalProofPorts } from "./pendingApprovalProof";
import { approvalDigest, approvalListReader, readApprovalCall } from "./pendingApprovalHistory";
import type { ApprovalDraft } from "./pendingInputStore";
import { workspaceIdentity } from "./pendingInputContext";
import { createSession, getSessionTranscriptPath, initSessionStore } from "./sessions";

let dir: string;
let root: string;
let record: ApprovalDraft;
let file: string;
let mode: PermissionMode;
let rules: PolicyRule[];
const args = { path: "notes.txt", content: "next\n" };
const planner = vi.fn((_name: string, data: Readonly<Record<string, unknown>>) => Buffer.from(data.content as string));
const ports: ApprovalProofPorts = {
  dataRoot: () => path.join(dir, "data"), permissions: async () => staticSpineSuite().permissions,
  rules: () => rules, mode: () => mode, planner: async () => planner,
};
const call = { type: "toolCall", id: "call1", invocationId: "inv-test", toolName: "Write", args };
const result = { type: "toolResult", toolCallId: call.id, invocationId: call.invocationId, content: "done" };

async function transcript(parts: unknown[], results: unknown[] = [], turnId = record.turnId) {
  const messages = [
    { role: "user", parts: [{ type: "text", text: "Update the notes." }] },
    { role: "assistant", parts },
    ...(results.length ? [{ role: "user", parts: results }] : []),
  ];
  await fs.appendFile(file, JSON.stringify({ type: "turn-v2", at: new Date().toISOString(), turnId, messages }) + "\n");
}

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "approval-evidence-")));
  root = path.join(dir, "project");
  await fs.mkdir(root);
  initSessionStore(ports.dataRoot());
  const session = createSession({ workspaceRoot: root });
  file = getSessionTranscriptPath(session.id)!;
  record = {
    origin: "main", taskId: "", routeId: "main", turnId: "msg_1", invocationId: call.invocationId, tool: "Write",
    sessionId: session.id, sessionCreatedAt: session.createdAt,
    workspaceRoot: root, workspaceId: workspaceIdentity(root),
    callDigest: approvalDigest(call.id), argsDigest: approvalDigest(args),
  };
  mode = "ask";
  rules = [];
  planner.mockClear();
});
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }); });

it("必须由原会话的唯一调用证明，其他同批次动作或结果不会被带入", async () => {
  const other = { ...call, invocationId: "inv-other", args: { ...args, content: "unrelated" } };
  await transcript([other, call], [{ ...result, invocationId: other.invocationId }]);
  expect(await readApprovalCall(ports.dataRoot(), record)).toEqual(args);
  expect(await readApprovalCall(ports.dataRoot(), { ...record, turnId: "msg_2" })).toBeNull();
  expect(await readApprovalCall(ports.dataRoot(), { ...record, sessionCreatedAt: 20 })).toBeNull();
  await transcript([call, call]);
  expect(await readApprovalCall(ports.dataRoot(), record)).toBeNull();
});

it("不凭拒绝文本猜测关机，有成功结果或重复结果均阻止审批", async () => {
  const error = { ...result, isError: true, content: "Permission denied" };
  await transcript([call], [error]);
  expect(await readApprovalCall(ports.dataRoot(), record)).toBeNull();
  const suspended = { ...record, suspended: true as const };
  expect(await readApprovalCall(ports.dataRoot(), suspended)).toEqual(args);
  await transcript([call], [result]);
  expect(await readApprovalCall(ports.dataRoot(), suspended)).toBeNull();
  await transcript([call], [error, error]);
  expect(await readApprovalCall(ports.dataRoot(), suspended)).toBeNull();
});

it("单份清单共用一份转录，后续核对与新清单必须读取新结果", async () => {
  await transcript([call]);
  const read = approvalListReader(ports.dataRoot(), record.sessionId);
  expect(await read(record)).toEqual(args);
  await transcript([call], [result]);
  expect(await read(record)).toEqual(args);
  expect(await read({ ...record, sessionId: "other" })).toBeNull();
  expect(await readApprovalCall(ports.dataRoot(), record)).toBeNull();
  expect(await approvalListReader(ports.dataRoot(), record.sessionId)(record)).toBeNull();
});

it("原参数、调用标识或工具发生变化，转录残行或归属缺失不向宿主提供原文", async () => {
  for (const entry of [{ ...call, args: { ...args, content: "changed" } }, { ...call, toolName: "Edit" }, { ...call, id: "other" }]) {
    await transcript([entry]);
    expect(await readApprovalCall(ports.dataRoot(), record)).toBeNull();
  }
  await transcript([call]);
  await fs.appendFile(file, '{"type":"turn-');
  expect(await readApprovalCall(ports.dataRoot(), record)).toBeNull();
});

it("预演生成完整字节差异，不触发实际修改，替换同名字节也会失效", async () => {
  const target = path.join(root, args.path);
  await fs.writeFile(target, "old\n");
  const change = await approvalChange(ports, record, args, "capture");
  expect(change.proof.beforeHash).toBe(sha256Bytes(Buffer.from("old\n")));
  expect(change.changes).toEqual([{ oldStart: 1, newStart: 1, before: "old\n", after: "next\n" }]);
  expect(await fs.readFile(target, "utf8")).toBe("old\n");
  const saved = { ...record, proof: change.proof };
  await fs.rename(target, target + ".old");
  await fs.writeFile(target, "old\n");
  await expect(approvalChange(ports, saved, args, "preview")).rejects.toThrow("conflict");
});

it("只信任原项目和原始参数，规则、运行模式、工具来源与拒绝约束都重新核验", async () => {
  const change = await approvalChange(ports, record, args, "capture");
  const saved = { ...record, proof: change.proof };
  expect(saved.proof.beforeHash).toBeNull();
  await expect(approvalChange(ports, saved, { ...args, content: "other" }, "approve")).rejects.toThrow();
  await expect(approvalChange({ ...ports, planner: async () => null }, saved, args, "approve")).rejects.toThrow();
  mode = "full";
  await expect(approvalChange(ports, saved, args, "approve")).rejects.toThrow("denied");
  mode = "ask";
  rules.push({ name: "custom", match: (request) => request.args.content === args.content ? "deny" : "skip" });
  await expect(approvalChange(ports, saved, args, "approve")).rejects.toThrow("denied");
  rules = [];
  await fs.mkdir(path.join(root, ".innocence"));
  await fs.writeFile(path.join(root, ".innocence/config.json"), JSON.stringify({ permissions: { deny: ["Write(notes.txt)"] } }));
  await expect(approvalChange(ports, saved, args, "approve")).rejects.toThrow("denied");
  expect(await fs.readdir(root)).toEqual([".innocence"]);
});

it.each([".env", "../data/file", ".git/HEAD", "node_modules/password.txt"])("排除受保护的路径 %s", async (name) => {
  const data = { ...args, path: name };
  await expect(approvalChange(ports, { ...record, argsDigest: approvalDigest(data) }, data, "capture")).rejects.toThrow();
  expect(planner).not.toHaveBeenCalled();
});
