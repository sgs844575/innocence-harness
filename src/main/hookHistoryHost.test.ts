import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../shared/ipc";
import type { HookRunInfo, HookRunOutcome } from "@innocenceharness/plugin-hooks";
import { bindSessionTurn } from "./sessionTurnIdentity";
import { createHookHistoryHost } from "./hookHistoryHost";

function session(id: string, createdAt = 10) {
  return { id, createdAt, title: "Same", workspaceRoot: "/private/Files", messages: [] as ChatMessage[] };
}

function fixture() {
  let time = 1000;
  let tick = 1;
  let messageId: string | undefined;
  const changed = vi.fn();
  const a = session("one"), b = session("two");
  const chats = new Map([a, b].map(chat => [chat.id, chat]));
  const host = createHookHistoryHost({
    changed, session: id => chats.get(id), now: () => time, monotonic: () => tick,
  });
  const bind = host.scope("one", "main", () => messageId);
  const open = (input: Partial<HookRunInfo> = {}) =>
    bind("project")?.open({ event: "turnEnd", executable: "inspect", ...input })!;
  return {
    host, chats, a, b, bind, open, changed, read: () => host.read("one"),
    advance(ms: number) { tick += ms; time += ms; },
    setTime(ms: number) { time = ms; },
    reply(id?: string) {
      messageId = id;
      const item: ChatMessage = { id: id ?? "unknown", role: "assistant", parts: [], createdAt: time };
      if (id) bindSessionTurn(item, id);
      a.messages.push(item);
    },
  };
}

const result: HookRunOutcome = { status: "ok", exitCode: 0, feedback: "none" };
const ref = { sessionId: "one", createdAt: 10 };

describe("执行记录", () => {
  it("运行时钟以实际启动为准，执行中与结束分组，不因系统时间回拨虚构耗时", () => {
    const f = fixture();
    const first = f.open();
    expect(f.read().rows).toEqual([]);
    f.advance(100);
    first.started();
    f.advance(20);
    f.open().finish({ status: "denied", feedback: "pending" });
    expect(f.read().rows.map(r => r.status)).toEqual(["run", "denied"]);
    expect(f.read().rows[0].clearToken).toBeUndefined();
    expect(f.read().rows[1].durationMs).toBeUndefined();
    f.setTime(40);
    first.started();
    first.finish(result);
    first.finish({ status: "timeout", feedback: "unreported" });
    expect(f.read().rows[1]).toMatchObject({
      startedAt: 1100, status: "ok", durationMs: 20, source: "project", routeId: "main",
      executable: "inspect", exitCode: 0, clearToken: expect.any(String),
    });
    expect(f.changed.mock.calls.map(([v]) => v)).toEqual([1, 2, 3]);
  });

  it("待追加不是已投递。仅按实际接收时的唯一轮次确认，不能用相邻轮次或最后一条补号", () => {
    const f = fixture();
    f.reply("a");
    const first = f.open();
    first.finish({ ...result, feedback: "pending" });
    f.reply("b");
    f.reply("c");
    first.feedback("unreported");
    first.feedback("append");
    first.feedback("pending");
    expect(f.read().rows[0]).toMatchObject({ feedback: "append", turn: 3 });
    f.reply("c");
    const second = f.open({ event: "postToolCall" });
    second.finish({ ...result, feedback: "unreported" });
    second.feedback("toolResult");
    expect(f.read().rows[0].turn).toBeUndefined();
    f.reply();
    const third = f.open({ event: "userPromptSubmit" });
    third.finish({ ...result, feedback: "unreported" });
    third.feedback("input");
    expect(f.read().rows[0].turn).toBeUndefined();
    const stop = f.open({ event: "sessionStop" });
    stop.finish(result);
    stop.feedback("input");
    expect(f.read().rows[0].feedback).toBe("noFeed");
  });

  it("清除只认打开确认时的已结束凭证，新完成与运行中保留，清完不被迟到更新复活", () => {
    const f = fixture();
    const held = f.open();
    held.finish({ ...result, feedback: "pending" });
    const other = f.open(), active = f.open();
    other.started();
    active.started();
    const before = f.read();
    const tokens = before.rows.flatMap(r => r.clearToken ?? []);
    expect(tokens).toHaveLength(1);
    other.finish(result);
    f.host.scope("two", "route")("user")!.open({ event: "sessionStart" })!.finish(result);
    const wrong = f.host.read("two").rows[0].clearToken!;
    expect(() => f.host.clear({ ...ref, tokens: [wrong] })).toThrow();
    expect(() => f.host.clear({ ...ref, tokens: [before.rows[0].id] })).toThrow();
    const live = f.host.clear({ ...ref, tokens });
    expect(live.rows.map(row => row.status)).toEqual(["run", "ok"]);
    held.feedback("append");
    held.started();
    held.finish(result);
    expect(live).toEqual({ ...f.read(), cleared: 1 });
    active.finish(result);
    expect(f.read().rows).toHaveLength(2);
    expect(f.host.read("two").rows).toHaveLength(1);
    expect(() => f.host.clear({ ...ref, tokens })).toThrow();
  });

  it("删会话、更换同名身份和释放后，不能把旧执行结果补给新会话", () => {
    const f = fixture();
    const first = f.open();
    const late = f.open();
    first.started();
    const identity = f.read().selected!;
    f.chats.delete(f.a.id);
    f.host.refresh();
    expect(f.host.read(identity).expired).toBe(true);
    f.chats.set("one", session("one", 20));
    f.host.refresh();
    first.finish(result);
    late.finish(result);
    expect(f.bind("user")?.open({ event: "turnEnd" })).toBeUndefined();
    expect(f.read().rows).toEqual([]);
    expect(f.host.read(ref).expired).toBe(true);
    expect(f.read().expired).toBe(false);
    const observer = f.host.scope("one", "main")("user")!;
    const left = observer.open({ event: "turnEnd" })!;
    f.host.dispose();
    f.host.dispose();
    left.started();
    left.finish(result);
    expect(observer.open({ event: "turnEnd" })).toBeUndefined();
    expect(() => f.read()).toThrow();
  });

  it("重名条目按会话身份区分，显示短项目名，改名只更新标题且快照不共享引用", () => {
    const f = fixture();
    f.open().finish(result);
    f.host.scope("two", "route")("plugin", "trusted")!.open({ event: "sessionStart" })!.finish(result);
    const list = f.host.read(null);
    expect(list.rows).toEqual([]);
    expect(list.sessions.map(x => x.sessionId).sort()).toEqual(["one", "two"]);
    expect(f.read().selected).toMatchObject({ ...ref, title: "Same", project: "Files" });
    f.a.title = "New";
    f.host.refresh();
    expect(f.read().selected?.title).toBe("New");
    const second = f.host.read("two");
    expect(second.rows[0]).toMatchObject({ routeId: "route", source: "plugin", plugin: "trusted" });
    second.rows[0].source = "unknown";
    expect(f.host.read("two").rows[0].source).toBe("plugin");
  });
});

it("每会话按开始时间保留 100 条，慢命令刚结束也不覆盖新命令，淘汰后投递不复活", () => {
  const f = fixture();
  const slow = f.open();
  slow.started();
  const finished = f.open();
  finished.finish(result);
  const retained = f.read().rows[1].clearToken!;
  f.advance(2);
  for (let i = 0; i < 99; i++) f.open().finish(result);
  const preview = f.read();
  expect(preview.rows).toHaveLength(101);
  const tokens = preview.rows.flatMap(row => row.clearToken ?? []);
  const fresh = f.open();
  fresh.started();
  slow.finish(result);
  expect(f.read().rows).toHaveLength(101);
  fresh.finish(result);
  expect(f.read().rows).toHaveLength(100);
  expect(f.read().rows.some(row => row.clearToken === retained)).toBe(false);
  slow.feedback("append");
  finished.feedback("append");
  expect(f.host.clear({ ...ref, tokens })).toMatchObject({ cleared: 99, rows: [{ status: "ok", feedback: "none" }] });
});

it("已结束总量及会话数有全局上限，最后的活动项不因淘汰而消失", () => {
  const f = fixture();
  const active = f.open();
  active.started();
  for (let i = 0; i < 41; i++) {
    const id = "test-" + i;
    f.chats.set(id, session(id));
    const plugin = f.host.scope(id, "route")("user")!;
    for (let j = 0; j < 100; j++) plugin.open({ event: "sessionStart" })!.finish(result);
  }
  expect(f.host.read("test-0").rows).toHaveLength(96);
  expect(f.host.read("test-40").rows).toHaveLength(100);
  for (let i = 41; i < 262; i++) {
    const id = "test-" + i;
    f.chats.set(id, session(id));
    f.host.scope(id, "route")("user")!.open({ event: "sessionStart" })!.finish(result);
  }
  expect(f.host.read(null).sessions.length).toBe(256);
  expect(f.host.read("test-0").rows).toEqual([]);
  expect(f.read().rows[0].status).toBe("run");
  active.finish(result);
  expect(f.read().rows[0].status).toBe("ok");
});

it("运行条数和所有会话都在运行时仅放弃记录，晚到的结算不再补建", () => {
  const f = fixture();
  for (let i = 0; i < 256; i++) {
    const id = "test-" + i;
    f.chats.set(id, session(id));
    const plugin = f.host.scope(id, "route")("user")!;
    plugin.open({ event: "sessionStart" })!.started();
    plugin.open({ event: "sessionStart" })!.started();
  }
  const extra = f.host.scope("test-100", "route")("user")!.open({ event: "preToolCall" })!;
  extra.started();
  f.open().finish(result);
  expect(f.read().rows).toHaveLength(0);
  f.chats.delete("test-1");
  f.host.refresh();
  extra.finish(result);
  expect(f.host.read("test-100").rows).toHaveLength(2);
  f.open().started();
  expect(f.read().rows).toHaveLength(1);
});

it("主机只取白名单字段，脱敏后输出先限制长度，再核对行、标题、插件名与身份", () => {
  const f = fixture();
  f.a.title = "api_key: private";
  f.a.workspaceRoot = "C:\\private\\token=123";
  const spy = f.host.scope("one", "https://private")("plugin", "https://private")!;
  const info = { event: "turnEnd" as const, executable: "cmd --private", childId: "../private",
    tool: "tool\nprivate", command: "private", hiddenArgs: true };
  const unsafe = { ...result, command: "private", output: {
    text: "a".repeat(510) + "token=private", hidden: false, truncated: false, env: "private",
  } };
  spy.open(info)!.finish(unsafe);
  const seen = f.read();
  expect(JSON.stringify(seen)).not.toContain("private");
  expect(seen.rows[0]).toMatchObject({ source: "plugin", hiddenArgs: true, output: { hidden: true } });
  const safe = { ...result, output: { text: "Project checks completed.", hidden: false, truncated: true } };
  f.open().finish(safe);
  safe.output.text = "late private";
  expect(f.read().rows[0].output).toEqual({ text: "Project checks completed.", hidden: false, truncated: true });
  const large = { ...result, output: { text: "🟢".repeat(512), hidden: false, truncated: true } };
  f.open().finish(large);
  expect(f.read().rows[0].output).toEqual(large.output);
  f.open().finish({ ...large, output: { ...large.output, text: "x".repeat(5000) } });
  expect(f.read().rows[0].output).toMatchObject({ hidden: true, truncated: true });
});

it("窗口通知异常不打断记录，读取故障不清空已保存的记录，不合法的事件不进入历史", () => {
  const f = fixture();
  f.changed.mockImplementation(() => { throw new Error("offline"); });
  expect(f.open({ event: "unsupported" as never })).toBeUndefined();
  f.open().finish(result);
  expect(f.read().rows).toHaveLength(1);
  const access = vi.spyOn(f.chats, "get");
  access.mockImplementationOnce(() => { throw new Error("temporary"); });
  expect(() => f.read()).toThrow();
  expect(f.read().rows).toHaveLength(1);
  access.mockRestore();
});

it("选择其他会话及清除时保留空的当前会话，删除后不再保留同号替代项", () => {
  const f = fixture();
  const second = { sessionId: "two", createdAt: 10 };
  f.host.scope("two", "main")("user")!.open({ event: "turnEnd" })!.finish(result);
  const preview = f.host.read(second, ref);
  expect(preview.sessions.map(s => s.sessionId)).toEqual(["one", "two"]);
  const next = f.host.clear({ ...second, tokens: [preview.rows[0].clearToken!] }, ref);
  expect(next.sessions.map(s => s.sessionId)).toEqual(["one", "two"]);
  f.chats.delete(f.a.id);
  f.host.refresh();
  expect(f.host.read(second, ref).sessions.map(s => s.sessionId)).toEqual(["two"]);
  f.chats.set(f.a.id, session(f.a.id, 20));
  expect(f.host.read(second, ref).sessions.map(s => s.sessionId)).toEqual(["two"]);
});

it("进程已启动但无有效退出码时，保留执行耗时且不误报阻止工具", () => {
  const f = fixture();
  for (const status of ["launch", "blocked", "failed"] as const) {
    const run = f.open({ event: "preToolCall" });
    run.started();
    f.advance(1);
    run.finish({ status, feedback: "pending" });
    expect(f.read().rows[0]).toMatchObject({ status: "failed", durationMs: 1, feedback: "pending" });
    expect(f.read().rows[0].exitCode).toBeUndefined();
  }
});

it("清理回执涉及的其他会话不可读取时，未提交清理也不发出成功通知", () => {
  const f = fixture();
  f.open().finish(result);
  f.host.scope("two", "main")("user")!.open({ event: "sessionStart" })!.finish(result);
  const before = f.read();
  const source = f.chats.get.bind(f.chats);
  const access = vi.spyOn(f.chats, "get").mockImplementation(id => {
    if (id === "two") throw new Error("temporary");
    return source(id);
  });
  const tokens = [before.rows[0].clearToken!];
  expect(() => f.host.clear({ ...ref, tokens })).toThrow();
  access.mockRestore();
  expect(f.read()).toEqual(before);
  expect(f.changed).toHaveBeenCalledTimes(2);
  expect(f.host.clear({ ...ref, tokens })).toMatchObject({ cleared: 1, rows: [] });
});

it.each(["Basic dXNlcjpwYXNz", "PIN 428741", "pwd violet", "验证码 1234"])(
  "疑似凭据不作为历史页会话标题或项目样例公开 %#", value => {
    const f = fixture();
    f.a.title = value;
    f.a.workspaceRoot = "C:\\private\\" + value;
    expect(f.read().selected).toEqual({ ...ref, title: "one" });
  },
);

it.each(["OTP 428741", "Passphrase violet", "passcode 428741", "OTP: violet", "私钥 violet",
  "一次性口令 4242", "Ｂａｓｉｃ violet", "access-key violet", "X-Auth-Token violet", "JWT violet",
  "助记词 violet", "seed-phrase violet", "recovery code violet", "备用码 violet",
])("读取和清理回执同时限制选中会话、列表与项目名 %#", title => {
  const f = fixture();
  f.a.title = f.b.title = title;
  f.a.workspaceRoot = f.b.workspaceRoot = "D:/internal/" + title;
  f.open().finish(result);
  f.host.scope("two", "main")("user")!.open({ event: "turnEnd" })!.finish(result);
  const read = f.read();
  const cleared = f.host.clear({ ...ref, tokens: [read.rows[0].clearToken!] });
  for (const snapshot of [read, cleared]) {
    expect(snapshot.selected).toEqual({ ...ref, title: "one" });
    expect(snapshot.sessions.map(item => item.title)).toEqual(["one", "two"]);
    expect(JSON.stringify(snapshot)).not.toContain(title);
  }
});
