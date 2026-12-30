import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatPermissionEvent } from "../shared/ipc";
import { createPermissionActions, type PendingPermissionRegistry } from "./permissionActions";

let root: string;
let file: string;
const pending: PendingPermissionRegistry = new Map();
const publish = vi.fn();
const actions = createPermissionActions(pending, (id) => id === "unbound" ? undefined : root, publish);

function request(id = "one", changes: Partial<ChatPermissionEvent> = {}) {
  const event: ChatPermissionEvent = {
    requestId: id, sessionId: "chat", messageId: "turn", toolName: "Read", args: { path: "docs/guide.md" },
    resource: { kind: "path", action: "read", scope: "docs/guide.md" }, ...changes,
  };
  const finish = vi.fn(() => { pending.delete(id); });
  pending.set(id, { event, sessionId: event.sessionId, workspaceRoot: root, finish });
  return finish;
}

async function preview(id = "one", kind: "allow" | "deny" = "allow") {
  const result = await actions.preview(id, kind);
  if (!result.ok) throw new Error(result.reasonCode);
  expect(result).toMatchObject({ kind, spec: "Read(docs/guide.md)", path: "docs/guide.md", file: ".innocence/config.json" });
  return { save: { token: result.token } };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "approval-"));
  file = path.join(root, ".innocence", "config.json");
  await mkdir(path.join(root, "docs"));
  await writeFile(path.join(root, "docs/guide.md"), "guide", "utf8");
});

afterEach(async () => {
  pending.clear();
  publish.mockClear();
  await rm(root, { recursive: true, force: true });
});

describe("project approval actions", () => {
  it("binds preview to the outstanding request, direction and latest preview", async () => {
    const done = request();
    request("other");
    const options = await preview();
    expect((await actions.respond("other", "allow", options)).ok).toBe(false);
    expect((await actions.respond("one", "deny", options)).ok).toBe(false);
    const deny = await preview("one", "deny");
    expect((await actions.respond("one", "allow", options)).ok).toBe(false);
    expect(done).not.toHaveBeenCalled();
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    const note = "  请先确认。\n保留空白  ";
    expect(await actions.respond("one", "deny", { ...deny, note })).toEqual({ ok: true });
    expect(done).toHaveBeenCalledWith("deny", note, "savedDenyNote");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ permissions: { deny: ["Read(docs/guide.md)"] } });
    expect(publish).toHaveBeenCalledWith(root, expect.objectContaining({ deny: ["Read(docs/guide.md)"] }));
    expect((await actions.respond("one", "deny", deny)).ok).toBe(false);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("revokes a listed entry only through its own session, including after reopening", async () => {
    request();
    await actions.respond("one", "allow", await preview());
    const list = await actions.list("chat");
    if (!list.ok) throw new Error(list.reasonCode);
    expect(list.rules).toMatchObject([{ kind: "allow", spec: "Read(docs/guide.md)" }]);
    const token = list.rules[0].token;
    expect((await actions.revoke("other", token)).ok).toBe(false);
    expect((await actions.revoke("chat", token)).ok).toBe(true);
    expect((await actions.revoke("chat", token)).ok).toBe(false);
    expect(await actions.list("chat")).toMatchObject({ ok: true, rules: [] });
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("requires a new preview when the project or its configuration changes", async () => {
    const done = request();
    const options = await preview();
    const before = root;
    root = path.join(root, "elsewhere");
    try {
      expect((await actions.respond("one", "allow", options)).ok).toBe(false);
    } finally { root = before; }
    const second = await preview();
    await mkdir(path.dirname(file));
    await writeFile(file, "{}", "utf8");
    expect(await actions.respond("one", "allow", second)).toMatchObject({ ok: false, reasonCode: "stale" });
    expect(done).not.toHaveBeenCalled();
    expect(await actions.respond("one", "allow")).toEqual({ ok: true });
    expect(await readFile(file, "utf8")).toBe("{}");
    expect(done).toHaveBeenCalledOnce();
  });

  it("settles neither a stopped request nor a concurrent second confirmation", async () => {
    const done = request();
    const options = await preview();
    const saving = actions.respond("one", "allow", options);
    const competing = actions.respond("one", "deny");
    pending.delete("one");
    expect((await competing).ok).toBe(false);
    expect((await saving).ok).toBe(false);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(done).not.toHaveBeenCalled();
  });

  it("declines unsafe scopes and does not guess a workspace from global settings", async () => {
    for (const name of ["docs/*", "docs/a?.md", "docs/[a]", "../outside", "docs/a)\n", "", "docs/../guide.md"]) {
      request("one", { args: { path: name }, resource: { kind: "path", action: "read", scope: name } });
      expect(await actions.preview("one", "allow")).toMatchObject({ ok: false, reasonCode: "ambiguous" });
    }
    request("one", { sessionId: "unbound" });
    expect(await actions.preview("one", "allow")).toMatchObject({ ok: false, reasonCode: "noWorkspace" });
    expect(await actions.list("unbound")).toMatchObject({ ok: false, reasonCode: "noWorkspace" });
  });

  it("rejects a directory and rechecks that a preview still targets a single file", async () => {
    request("dir", { args: { path: "docs" }, resource: { kind: "path", action: "read", scope: "docs" } });
    await expect(actions.preview("dir", "allow")).resolves.toMatchObject({ ok: false, reasonCode: "ambiguous" });
    const done = request();
    const options = await preview();
    const target = path.join(root, "docs/guide.md");
    await rm(target);
    await mkdir(target);
    await expect(actions.respond("one", "allow", options)).resolves.toMatchObject({ ok: false, reasonCode: "stale" });
    expect(done).not.toHaveBeenCalled();
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("supports a new file write but refuses a linked path or a different effective workspace", async () => {
    const write = (target: string) => request("write", {
      toolName: "Write", args: { path: target, content: "draft" }, resource: { kind: "path", action: "write", scope: target },
    });
    write("new/Guide.md");
    await expect(actions.preview("write", "allow")).resolves.toMatchObject({ ok: true, spec: "Write(new/Guide.md)" });
    pending.get("write")!.workspaceRoot = path.join(root, "docs");
    await expect(actions.preview("write", "deny")).resolves.toMatchObject({ ok: false, reasonCode: "noWorkspace" });
    await symlink(path.join(root, "docs"), path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    write("alias/guide.md");
    await expect(actions.preview("write", "allow")).resolves.toMatchObject({ ok: false, reasonCode: "ambiguous" });
  });

  it("allows only a specific complete plan or a rejection, never a stored grant", async () => {
    const plan = { toolName: "plan_submit", resource: { action: "submit", kind: "plan", scope: "session" } };
    const done = request("one", { ...plan, args: { plan: "  " } });
    expect((await actions.respond("one", "allow")).ok).toBe(false);
    expect((await actions.respond("one", "allowSession")).ok).toBe(false);
    expect(await actions.preview("one", "allow")).toMatchObject({ ok: false, reasonCode: "planKind" });
    expect(done).not.toHaveBeenCalled();
    expect((await actions.respond("one", "deny")).ok).toBe(true);
    request("two", { ...plan, args: { plan: "Review the guide." } });
    expect((await actions.respond("two", "allow")).ok).toBe(true);
  });
});


it.runIf(process.platform === "win32")("项目规则复核原始路径与相对资源，等价盘符可保存，其他资源不能冒用", async () => {
  const target = path.join(root, "docs/guide.md");
  const alias = path.toNamespacedPath(target);
  const info = { path: alias };
  const done = request("read", { args: info });
  const options = await preview("read", "deny");
  expect(info.path).toBe(alias);
  expect((await actions.respond("read", "deny", options)).ok).toBe(true);
  expect(done).toHaveBeenCalledOnce();
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ permissions: { deny: ["Read(docs/guide.md)"] } });
  request("other", { args: { path: path.toNamespacedPath(path.join(root, "docs", "elsewhere.md")) } });
  await expect(actions.preview("other", "allow")).resolves.toMatchObject({ ok: false, reasonCode: "ambiguous" });
  request("write", {
    toolName: "Write", args: { path: path.toNamespacedPath(path.join(root, "new", "page.txt")), content: "One." },
    resource: { kind: "path", action: "write", scope: "new/page.txt" },
  });
  await expect(actions.preview("write", "allow")).resolves.toMatchObject({ ok: true, spec: "Write(new/page.txt)" });
});

it.runIf(process.platform === "win32")("扩展工作目录末尾保留分隔符仍可预览单文件规则", async () => {
  const original = root;
  try {
    root = path.toNamespacedPath(root) + path.sep;
    request();
    await preview();
  } finally { root = original; }
});
