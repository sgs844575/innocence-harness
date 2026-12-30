import io from "node:fs";
import * as sessions from "../sessions";
import { expect, it, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import {
  decodeTranscript, encodeSessionMeta, encodeTurnV2, encodeTurnV3, type DecodedMessage,
} from "@innocenceharness/harness-electron";
import { inspectInstructions } from "@innocenceharness/plugin-instructions";
import { createInstructionEvidence, firstInstructionInput } from "./evidence";
import { instructionHistory } from "./history";
import { bindPromptTurn, bindSessionTurn, prefixAtPrompt, promptTurnId, sessionTurnId } from "../sessionTurnIdentity";
import { replaceSessionTranscript } from "../sessionTranscriptSnapshot";
import type { ChatMessage } from "../../shared/ipc";

const ref = { sessionId: "s", routeId: "main", taskId: "", createdAt: 12 };
const turn = { ...ref, turnId: "turn" };
const header = { id: "s", createdAt: 12, title: "sample" };
const input = { type: "text" as const, text: "Read it." };
const at = new Date(15).toISOString();

async function scenario(work: (parent: string, root: string) => Promise<void>) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "instruction-evidence-"));
  try {
    const root = path.join(parent, "directory");
    await fs.mkdir(root);
    await fs.mkdir(path.join(parent, ".git"));
    await fs.writeFile(path.join(parent, "AGENTS.md"), "Keep the higher rule.", "utf8");
    await fs.writeFile(path.join(root, "AGENT.md"), "Prefer the nearest rule.", "utf8");
    await work(parent, root);
  } finally { await fs.rm(parent, { recursive: true, force: true, maxRetries: 3 }); }
}
async function prepare(root: string, route = ref) {
  const evidence = createInstructionEvidence();
  const { report, envelope } = await inspectInstructions(root);
  const text = { type: "text" as const, text: envelope! };
  const raw = { role: "user" as const, parts: [input, text] };
  const project = () => evidence.record.receipt({ ...turn, ...route }, raw);
  expect(project()).toBeUndefined();
  evidence.capture(route, root, route.taskId ? "task" : "bound", () => turn.turnId)(text, report);
  const proof = project()!;
  const message: DecodedMessage = { ...raw, preservedParts: [{ ...proof, type: evidence.record.type }] };
  return { evidence, text, raw, proof, message, report };
}

it("只有同期原对象入账产生回执，提示仿写、同文本副本和漂移身份均不成立", () => scenario(async (_, root) => {
  const { evidence, text, raw, proof, message } = await prepare(root);
  expect(JSON.stringify(proof)).not.toMatch(/Prefer|higher rule/);
  for (const patch of [{ turnId: "new" }, { routeId: "other" }, { sessionId: "b" }, { taskId: "task" }])
    expect(evidence.record.receipt({ ...turn, ...patch }, raw)).toBeUndefined();
  expect(evidence.record.receipt(turn, structuredClone(raw))).toBeUndefined();
  const read = (item: DecodedMessage) =>
    firstInstructionInput(decodeTranscript(encodeTurnV2("turn", at, [item])), ref)?.view.state;
  expect(read(raw)).toBe("unknown");
  expect(read(message)).toBe("actual");
  expect(read({ ...message, preservedParts: [...message.preservedParts!, ...message.preservedParts!] })).toBe("unknown");
  const broken = structuredClone(message);
  (broken.preservedParts![0].report as typeof proof.report & { layers: unknown[] }).layers.pop();
  expect(read(broken)).toBe("partial");
  text.text = "altered";
  expect(read(message)).toBe("unknown");
  expect(evidence.record.receipt(turn, raw)).toBeUndefined();
}));

it("记录脱离当前磁盘。原工作区移走、规则改动和应用重启都不追认新内容", () => scenario(async (parent, root) => {
  const { message, report } = await prepare(root);
  const file = path.join(parent, "history.jsonl");
  await fs.writeFile(file, encodeSessionMeta(header, at) + encodeTurnV2("turn", at, [message]), "utf8");
  await fs.rename(root, root + "-old");
  expect(await instructionHistory(ref, file, true)).toEqual({ state: "actual", rootKind: "bound", report });
  expect(await instructionHistory({ ...ref, createdAt: 13 }, file, true)).toEqual({ state: "unknown" });
  const original = await fs.readFile(file, "utf8");
  await fs.writeFile(file, original + encodeTurnV2("turn", at, [{ role: "user", parts: [input] }]), "utf8");
  expect(await instructionHistory(ref, file, true)).toEqual({ state: "unknown" });
}));

it("主路由和任务分支使用同号轮次也分别认领原始输入", () => scenario(async (parent, root) => {
  const route = { ...ref, taskId: "t", routeId: "branch" };
  const { message, report } = await prepare(root, route);
  const file = path.join(parent, "branch.jsonl");
  const persisted = encodeTurnV3({
    at, eventId: "evt", routeId: "branch", turnId: "turn", parentTurnId: null, checkpointId: "p", messages: [message],
  });
  await fs.writeFile(file, encodeTurnV2("turn", at, [{ role: "user", parts: [input] }]) + persisted, "utf8");
  expect(await instructionHistory(route, file, true)).toEqual({ state: "actual", rootKind: "task", report });
  expect(await instructionHistory(ref, file, true)).toEqual({ state: "unknown" });
  expect(await instructionHistory({ ...route, taskId: "other" }, file, true)).toEqual({ state: "unknown" });
  expect(await instructionHistory({ ...route, routeId: "missing" }, file, true)).toEqual({ state: "unstarted" });
}));

it("保留首轮的重发带回原始注入和证据，清空重发或分叉不会拷贝", () => scenario(async (parent, root) => {
  const { message, report } = await prepare(root);
  const file = path.join(parent, "history.jsonl");
  await fs.writeFile(file, encodeSessionMeta(header, at) + encodeTurnV2("turn", at, [message]), "utf8");
  const messages: ChatMessage[] = [
    { role: "user", id: "u", parts: [input], createdAt: 13 },
    { role: "assistant", id: "a", parts: [{ type: "text", text: "Done." }], createdAt: 14 },
  ];
  bindSessionTurn(messages[1], "turn");
  replaceSessionTranscript(file, header, messages, "rewind");
  expect(await instructionHistory(ref, file, true)).toMatchObject({ state: "actual", report });
  const fork = path.join(parent, "fork.jsonl");
  replaceSessionTranscript(fork, { ...header, id: "fork", forkedFrom: { sessionId: ref.sessionId } }, messages, "fork");
  expect(await fs.readFile(fork, "utf8")).not.toMatch(/higher rule|workspace-instructions/);
  expect(await instructionHistory({ ...ref, sessionId: "fork" }, fork, true)).toEqual({ state: "unstarted" });
  replaceSessionTranscript(file, header, [], "rewind");
  expect(await instructionHistory(ref, file, false)).toEqual({ state: "unstarted" });
}));

it.each(["interrupted", "steer", "fork", "skill"])("真实重启水合后重写保留前缀，不丢插话或真实指令 %s", mode =>
  scenario(async (parent, root) => {
    const { message, report } = await prepare(root);
    const user = (text: string): DecodedMessage => ({ role: "user", parts: [{ type: "text", text }] });
    const answer = (text: string): DecodedMessage => ({ role: "assistant", parts: [{ type: "text", text }] });
    const file = path.join(parent, "sessions/2026/02/03/s.jsonl");
    await fs.mkdir(path.dirname(file), { recursive: true });
    const inherited = mode === "fork";
    const rows = [encodeSessionMeta({ ...header, workspaceRoot: root,
      ...(inherited && { forkedFrom: { sessionId: "parent" } }) }, at)];
    if (inherited) rows.push(encodeTurnV2("fork_prior", at, [user("old1"), user("old2")]));
    const first = [message];
    if (mode === "steer") first.push(answer("First part."), user("Extra input."), answer("Last part."));
    else if (mode !== "interrupted") first.push(answer("Confirmed."));
    rows.push(encodeTurnV2("turn", at, first));
    rows.push(encodeTurnV2("replace", at, [user("Replace."), answer("Latest.")]));
    await fs.writeFile(file, rows.join(""), "utf8");
    sessions.initSessionStore(parent);
    const list = sessions.listMessages("s");
    expect(list.length).toBeGreaterThan(1);
    if (mode === "skill") list[0].parts = [{ type: "text", text: "/report" }];
    expect(sessions.truncateMessagesFrom("s", list.at(-2)!.id)).toBeDefined();
    if (mode === "steer") {
      const original = list[0];
      const previous = promptTurnId(original);
      const fileBefore = await fs.readFile(file, "utf8");
      const next: ChatMessage = { role: "user", id: "repeat", parts: [input], createdAt: 16 };
      sessions.appendMessage("s", next);
      const fail = vi.spyOn(io, "renameSync").mockImplementationOnce(() => { throw new Error("busy"); });
      try {
        expect(() => sessions.truncateMessagesFrom("s", next.id)).toThrow("busy");
      } finally { fail.mockRestore(); }
      expect(promptTurnId(original)).toBe(previous);
      expect(await fs.readFile(file, "utf8")).toBe(fileBefore);
      expect(sessions.truncateMessagesFrom("s", next.id)).toBeDefined();
    }
    const rewritten = decodeTranscript(await fs.readFile(file, "utf8"));
    const inputs = rewritten.history.filter(m => m.role === "user").map(m => m.parts[0]);
    const values = inputs.map(i => i.type === "text" ? i.text : undefined);
    expect(values).toEqual([...(inherited ? ["old1", "old2"] : []), input.text, ...(mode === "steer" ? ["Extra input."] : [])]);
    expect(firstInstructionInput(rewritten, ref)?.view).toEqual({ state: "actual", rootKind: "bound", report });
    sessions.initSessionStore(parent);
    expect(sessions.listMessages("s").filter(item => item.role === "user").length).toBe(values.length);
    expect((await instructionHistory(ref, file, true)).state).toBe("actual");
  }));

it("已水合再遇不可读或短读时原子放弃重写", () => scenario(async (parent, root) => {
  const { message } = await prepare(root);
  const file = path.join(parent, "history.jsonl");
  const original = encodeSessionMeta(header, at) + encodeTurnV2("turn", at, [message]);
  await fs.writeFile(file, original, "utf8");
  for (const outcome of ["busy", "short"]) {
    const stub = vi.spyOn(io, "readFileSync").mockImplementationOnce(() => {
      if (outcome === "busy") throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return Buffer.from(original.slice(0, 40));
    });
    try {
      expect(() => replaceSessionTranscript(file, header, [
        { role: "user", id: "u", parts: [input], createdAt: 12 },
      ], "rewind")).toThrow();
    } finally { stub.mockRestore(); }
    expect(await fs.readFile(file, "utf8")).toBe(original);
  }
}));


it("内存多了一条未入账的失败输入时，不能按位置用第一条凭据覆盖它", () => scenario(async (parent, root) => {
  const { message } = await prepare(root);
  const file = path.join(parent, "history.jsonl");
  const original = encodeSessionMeta(header, at) + encodeTurnV2("turn", at, [message]);
  await fs.writeFile(file, original, "utf8");
  const failed: ChatMessage = { role: "user", id: "u0", parts: [{ type: "text", text: "Other." }], createdAt: 13 };
  const first: ChatMessage = { role: "user", id: "u1", parts: [input], createdAt: 15 };
  const answer: ChatMessage = { role: "assistant", id: "a1", parts: [{ type: "text", text: "Done." }], createdAt: 16 };
  const error: ChatMessage = { role: "assistant", id: "a0", parts: [], createdAt: 14 };
  bindSessionTurn(error, "failed");
  bindSessionTurn(answer, "turn");
  for (const extra of [[failed, error], [failed]]) {
    expect(() => replaceSessionTranscript(file, header, [...extra, first, answer], "rewind")).toThrow("Input identity changed");
    expect(await fs.readFile(file, "utf8")).toBe(original);
  }
  replaceSessionTranscript(file, header, [first, answer], "rewind");
  expect((await instructionHistory(ref, file, true)).state).toBe("actual");
}));


it("实时插话重发，只用前半段回复核实原提示，不继承整轮文件记录", () => scenario(async (parent, root) => {
  const { message } = await prepare(root);
  const file = path.join(parent, "history.jsonl");
  const initial: ChatMessage = { role: "user", id: "u1", parts: [input], createdAt: 15 };
  const answer: ChatMessage = { role: "assistant", id: "a", parts: [{ type: "text", text: "First." }], createdAt: 16 };
  const steer: ChatMessage = { role: "user", id: "u2", parts: [{ type: "text", text: "Extra." }], createdAt: 17 };
  bindSessionTurn(answer, "turn");
  bindPromptTurn(steer, "turn");
  const messages = prefixAtPrompt([initial, answer, steer], 2, false);
  expect(sessionTurnId(messages[1])).toBeUndefined();
  await fs.writeFile(file, encodeSessionMeta(header, at) + encodeTurnV2("turn", at, [message]), "utf8");
  for (let i = 0; i < 2; i++) {
    replaceSessionTranscript(file, header, messages, "rewind");
    const decoded = decodeTranscript(await fs.readFile(file, "utf8"));
    expect(firstInstructionInput(decoded, ref)?.view.state).toBe("actual");
    expect(decoded.mainMessageTurns.get(0)).not.toBe("turn");
    expect(sessionTurnId(messages[1])).toBeUndefined();
  }
}));
