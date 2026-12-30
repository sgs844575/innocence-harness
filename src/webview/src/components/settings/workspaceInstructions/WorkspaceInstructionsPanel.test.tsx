// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { InstructionView } from "../../../../../shared/workspaceInstructionsIpc";
import { createT } from "../../../lib/i18n";
import { actual, chat, deferred, preview, ref, report, second, setup } from "./fixtures.testHelpers";
import { WorkspaceInstructionsPanel } from "./WorkspaceInstructionsPanel";

afterEach(cleanup);

const test = (id: string) => screen.getByTestId("instructions-" + id);
const trigger = () => within(test("picker")).getByRole("button");
const click = (id: string) => fireEvent.click(test(id));
const key = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
const page = (api: ReturnType<typeof setup>, id: string | null = chat.sessionId, lang = "en-US") =>
  <WorkspaceInstructionsPanel t={createT(lang)} instructionsApi={api} instructionSessionId={id} />;

it("同名同项目的后四位冲突时，仅延长重号的后缀并保留选中会话精确身份", async () => {
  const api = setup();
  const ids = ["7F2A", "left-A7F2A", "right-A7F2A", "other-B7F2A", "studio-1234"];
  const sessions = ids.map((sessionId, index) => ({ ...chat, sessionId, createdAt: 100 + index }));
  api.instructionSessions.mockResolvedValue(sessions);
  render(page(api, ids[1]));
  await screen.findByRole("meter");
  expect(trigger()).toHaveTextContent("studio · ft-A7F2A · Release");
  fireEvent.click(trigger());
  const options = await screen.findAllByRole("button", { pressed: false });
  expect(options.map(option => option.textContent)).toEqual([
    "studio · 7F2A · Release", "studio · ht-A7F2A · Release", "studio · B7F2A · Release", "studio · 1234 · Release",
  ]);
  fireEvent.click(options[1]);
  await screen.findByRole("meter");
  expect(api.readInstructions).toHaveBeenLastCalledWith({ sessionId: ids[2], createdAt: 102 }, "actual");
});

it("五千个会话生成短号时不逐项遍历全表", async () => {
  const api = setup();
  let reads = 0;
  const sessions = Array.from({ length: 5000 }, (_, index) => {
    const id = "session-" + String(index).padStart(4, "0");
    return { ...chat, createdAt: index, get sessionId() { reads++; return id; } };
  });
  api.instructionSessions.mockResolvedValue(sessions);
  render(page(api, "session-4999"));
  await screen.findByRole("meter");
  expect(trigger()).toHaveTextContent("studio · 4999 · Release");
  expect(reads).toBeLessThan(sessions.length * 20);
});

it("本会话按核实大小写显示，标出预算与被跳过的中间层，逐层独立展开", async () => {
  const api = setup();
  render(page(api));
  const meter = await screen.findByRole("meter");
  expect(meter).toHaveAttribute("aria-valuenow", "81920");
  expect(meter).toHaveAttribute("aria-valuemax", "102400");
  expect(meter).toHaveAttribute("aria-valuetext", "Instruction text uses 81,920 of 102,400 bytes");
  expect(screen.getByText("80 KiB")).toBeVisible();
  expect(api.readInstructions).toHaveBeenCalledExactlyOnceWith(ref, "actual");
  expect(screen.queryByText("Import rules")).toBeNull();
  const list = screen.getByRole("list", { name: "Sources" });
  const controls = within(list).getAllByRole("button");
  expect(controls).toHaveLength(3);
  expect(controls[0]).toHaveTextContent("search/AgEnTs.MD");
  expect(controls[1]).toHaveTextContent("Only 30 KiB left. This file needs 40 KiB in full. Checking farther folders.");
  expect(controls[2]).toHaveTextContent("studio/AGENTS.md");
  expect(controls[2]).toHaveTextContent("Included");
  fireEvent.click(controls[0]);
  fireEvent.click(controls[1]);
  expect(controls[0]).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Case alias of the same file")).toBeVisible();
  expect(screen.getByText("A higher-priority file takes precedence")).toBeVisible();
  expect(document.getElementById(controls[1].getAttribute("aria-controls")!)).toHaveTextContent(/record does not include/);
  expect(api.instructionSources).not.toHaveBeenCalled();
});

it("部分证据不推断总量、剩余量和边界路径，不补造未记录候选", async () => {
  const api = setup();
  api.readInstructions.mockResolvedValueOnce({
    state: "partial", rootKind: "task", report: {
      ...report, layers: [{ ...report.layers[0], candidates: [] }, report.layers[1]],
    },
  });
  render(page(api, chat.sessionId, "zh-CN"));
  await screen.findByText("仅有部分载入记录");
  expect(screen.queryByRole("meter")).toBeNull();
  expect(screen.getByText("正文用量未知")).toBeVisible();
  expect(screen.getByText("读取边界").parentElement).toHaveTextContent("—");
  const [one, two] = within(screen.getByRole("list", { name: "指令来源" })).getAllByRole("button");
  expect(two).not.toHaveTextContent(/边界|30 KiB/);
  fireEvent.click(one);
  expect(screen.getByText("未记录同层候选的选择依据。")).toBeVisible();
  expect(screen.queryByText("AGENT.md")).toBeNull();
});

it.each([
  ["unknown", "No reliable record"], ["unstarted", "This chat hasn’t started"], ["disabled", "The workspace instructions plugin is disabled."],
  ["unavailable", "The workspace for this chat could not be verified."],
] as const)("无可信记录时单独处理 %s，不能用预览冒充历史", async (state, title) => {
  const api = setup();
  api.readInstructions.mockResolvedValueOnce({ state });
  render(page(api));
  await screen.findByText(title);
  expect(screen.queryByRole("meter")).toBeNull();
  expect(screen.queryByText("D:/studio/apps/search")).toBeNull();
  expect(api.readInstructions).toHaveBeenCalledTimes(1);
  if (state === "unknown" || state === "unstarted") {
    fireEvent.click(screen.getByRole("button", { name: "Preview a new chat" }));
    await screen.findByRole("meter");
    expect(test("preview")).toHaveFocus();
    expect(api.readInstructions).toHaveBeenLastCalledWith(ref, "preview");
  }
});

it.each([
  ["readOnly", "Read-only workspace."], ["unsafeTarget", "Restricted files"],
  ["disabled", "plugin is disabled."], ["unavailable", "could not be verified."],
] as const)("目标 %s 时解释不可导入原因，仍能检查候选", async (blocked, text) => {
  const api = setup();
  api.readInstructions.mockResolvedValueOnce(actual).mockResolvedValueOnce({ ...preview, blocked });
  render(page(api));
  await screen.findByRole("meter");
  test("actual").focus();
  key("ArrowRight");
  await waitFor(() => expect(test("import")).toHaveAttribute("aria-describedby"));
  expect(test("import")).toBeDisabled();
  expect(document.getElementById(test("import").getAttribute("aria-describedby")!)).toHaveTextContent(text);
  expect(screen.getByText("2 files expected")).toBeVisible();
  click("import");
  expect(api.instructionSources).not.toHaveBeenCalled();
  key("Home");
  expect(test("actual")).toHaveFocus();
  await screen.findByText("2 files included");
});

it("慢读取中允许切换，保留当前页签，原会话迟到结果不覆盖新选择", async () => {
  const api = setup();
  const delayed = deferred<InstructionView>();
  api.readInstructions.mockResolvedValueOnce(actual).mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce({ ...preview, rootKind: "configured", report: { ...report, root: "D:/other" } });
  render(page(api));
  await screen.findByRole("meter");
  click("preview");
  expect(test("import")).toBeDisabled();
  expect(test("refresh")).toBeDisabled();
  trigger().focus();
  key("ArrowDown");
  fireEvent.click(await screen.findByRole("button", { name: /other · 8F2A/ }));
  await screen.findByText("D:/other");
  expect(test("preview")).toHaveAttribute("aria-selected", "true");
  expect(api.readInstructions).toHaveBeenLastCalledWith({ sessionId: second.sessionId, createdAt: second.createdAt }, "preview");
  await act(async () => delayed.resolve(preview));
  expect(screen.getByText("D:/other")).toBeVisible();
  expect(test("import")).toBeEnabled();
});

it("无会话、未选择、同号替代都不能自动打开未核实记录", async () => {
  const api = setup();
  const node = render(page(api, null));
  await screen.findByText("Choose a chat to inspect");
  expect(api.readInstructions).not.toHaveBeenCalled();
  fireEvent.click(trigger());
  fireEvent.click(await screen.findByRole("button", { name: /studio ·/ }));
  await screen.findByRole("meter");
  api.instructionSessions.mockResolvedValueOnce([{ ...chat, createdAt: 99 }]);
  click("refresh");
  await screen.findByText("This chat is unavailable");
  expect(api.readInstructions).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("meter")).toBeNull();
  api.instructionSessions.mockResolvedValue([]);
  node.unmount();
  render(page(api, null));
  await screen.findByText("No chats yet");
  expect(trigger()).toBeDisabled();
});

it("读取失败只显示受控提示，重试成功后回焦刷新，两个页签都拒绝错误类型", async () => {
  const api = setup();
  api.instructionSessions.mockRejectedValueOnce(new Error("secret raw"));
  api.readInstructions.mockResolvedValueOnce(preview).mockResolvedValueOnce(actual);
  render(page(api));
  await screen.findByRole("alert");
  expect(document.body).not.toHaveTextContent("secret raw");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(api.readInstructions).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load the chat record");
  click("preview");
  await screen.findByText("Couldn’t check the workspace");
  expect(test("import")).toBeDisabled();
  click("refresh");
  await screen.findByText("Recalculated from current files");
  expect(test("refresh")).toHaveFocus();
});

it("空目录仍显示检查结果与新建入口，安全截断独立显示被省略字节", async () => {
  const api = setup();
  api.readInstructions.mockResolvedValueOnce({
    ...actual, report: { ...report, used: 102399, layers: [
      { ...report.layers[0], state: "truncated", bytes: 102402, used: 102399 },
    ] },
  }).mockResolvedValueOnce({
    ...preview, report: { ...report, boundary: "solo", used: 0, layers: [
      { directory: report.root, state: "empty", bytes: 0, used: 0, candidates: [{ name: "AGENTS.md", reason: "missing" }] },
    ] },
  });
  render(page(api));
  await screen.findByText("Kept 102,399 bytes at a character boundary. Omitted the last 3 bytes.");
  click("preview");
  await screen.findByText("No repository. Start folder only");
  expect(test("import")).toBeEnabled();
  expect(screen.getByText("Not found")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /search\// }));
  expect(screen.getByText("Doesn’t exist")).toBeVisible();
});
