// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type {
  InstructionImportPreview, InstructionOutcome, InstructionSession, InstructionSourceList,
} from "../../../../../shared/workspaceInstructionsIpc";
import { createT } from "../../../lib/i18n";
import { chat, deferred, preview, proposal, ref, second, setup, source } from "./fixtures.testHelpers";
import { WorkspaceInstructionsPanel } from "./WorkspaceInstructionsPanel";

afterEach(cleanup);
const test = (name: string) => screen.getByTestId("instructions-" + name);
const click = (name: string) => fireEvent.click(test(name));
const key = (key: string, repeat = false) => fireEvent.keyDown(document.activeElement!, { key, repeat });
const file = () => screen.getByRole("button", { name: source.name });
const page = (api: ReturnType<typeof setup>, id = chat.sessionId, lang = "en-US") =>
  <WorkspaceInstructionsPanel instructionsApi={api} instructionSessionId={id} t={createT(lang)} />;
async function open(api = setup(), lang = "en-US") {
  const panel = render(page(api, chat.sessionId, lang));
  await screen.findByText("search/AgEnTs.MD");
  click("preview");
  await waitFor(() => expect(test("import")).toBeEnabled());
  click("import");
  await screen.findByRole("button", { name: source.name });
  return { api, panel };
}
async function review() {
  fireEvent.click(file());
  return screen.findByTestId("instructions-confirm");
}

it("严格模式挂载导入弹层只枚举一次，首个请求完成后直接选择来源", async () => {
  const api = setup();
  const files = deferred<InstructionOutcome<InstructionSourceList>>();
  api.instructionSources.mockReturnValueOnce(files.promise).mockResolvedValue({ ok: false, reason: "busy" });
  render(<StrictMode>{page(api)}</StrictMode>);
  await screen.findByText("search/AgEnTs.MD");
  click("preview");
  await waitFor(() => expect(test("import")).toBeEnabled());
  await act(async () => { click("import"); });
  expect(api.instructionSources).toHaveBeenCalledExactlyOnceWith("view-1");
  expect(test("dialog")).toHaveAttribute("aria-busy", "true");
  await act(async () => files.resolve({ ok: true, value: { files: [source], truncated: false } }));
  expect(file()).toHaveFocus();
  await review();
  expect(api.instructionSources).toHaveBeenCalledTimes(1);
  expect(api.previewInstructionImport).toHaveBeenCalledExactlyOnceWith("view-1", source.id);
  expect(test("cancel")).toHaveFocus();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("严格模式的会话清单只读取一次，保留首份有效回执", async () => {
  const api = setup();
  const sessions = deferred<InstructionSession[]>();
  api.instructionSessions.mockReturnValueOnce(sessions.promise).mockResolvedValue([]);
  render(<StrictMode>{page(api)}</StrictMode>);
  await screen.findByText("Loading this chat’s record…");
  expect(api.instructionSessions).toHaveBeenCalledTimes(1);
  await act(async () => sessions.resolve([chat]));
  expect(await screen.findByText("search/AgEnTs.MD")).toBeVisible();
  expect(api.readInstructions).toHaveBeenCalledExactlyOnceWith(ref, "actual");
});

it("严格模式收到真实忙碌时保留提示，用户主动重试才重新枚举", async () => {
  const api = setup();
  api.instructionSources.mockResolvedValueOnce({ ok: false, reason: "busy" });
  render(<StrictMode>{page(api)}</StrictMode>);
  await screen.findByText("search/AgEnTs.MD");
  click("preview");
  await waitFor(() => expect(test("import")).toBeEnabled());
  click("import");
  expect(await screen.findByRole("alert")).toHaveTextContent("The workspace is busy");
  expect(api.instructionSources).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("button", { name: source.name });
  expect(api.instructionSources.mock.calls).toEqual([["view-1"], ["view-1"]]);
  expect(api.previewInstructionImport).not.toHaveBeenCalled();
});

it("核对页显示完整行尾、上下文与增量，仅确认后提交，回到新预览且保留会话", async () => {
  const { api } = await open();
  expect(file()).toHaveFocus();
  expect(api.instructionSources).toHaveBeenCalledExactlyOnceWith("view-1");
  const submit = await review();
  const dialog = screen.getByRole("dialog", { name: "Review import" });
  expect(test("cancel")).toHaveFocus();
  expect(api.previewInstructionImport).toHaveBeenCalledExactlyOnceWith("view-1", source.id);
  expect(dialog).toHaveTextContent("Keep the first 12 lines");
  expect(dialog).toHaveTextContent(proposal.destination);
  expect(dialog).toHaveTextContent(proposal.source);
  expect(dialog.querySelectorAll("[data-added=true]")).toHaveLength(2);
  expect(dialog.querySelector("note")).toBeNull();
  expect(dialog).toHaveTextContent("<note>");
  expect(dialog).toHaveTextContent(/CRLF.*LF.*No EOL/);
  expect(dialog.innerHTML).not.toMatch(/opaque-source|one-use|view-1/);
  expect(api.decideInstructionImport).not.toHaveBeenCalled();
  fireEvent.click(submit, { detail: 2 });
  expect(api.decideInstructionImport).not.toHaveBeenCalled();
  api.readInstructions.mockResolvedValueOnce({ ...preview, previewId: "view-2" });
  fireEvent.click(submit);
  await screen.findByText(/Appended to AgEnTs.MD/);
  expect(api.decideInstructionImport).toHaveBeenCalledExactlyOnceWith("one-use", "confirm");
  expect(api.readInstructions.mock.calls).toEqual([[ref, "actual"], [ref, "preview"], [ref, "preview"]]);
  expect(test("import")).toHaveFocus();
  click("import");
  await screen.findByRole("button", { name: source.name });
  expect(api.instructionSources).toHaveBeenLastCalledWith("view-2");
});

it("取消系统选择回原入口，无额外预览，重新选择时显式放弃上一票据", async () => {
  const { api } = await open();
  click("external");
  await waitFor(() => expect(test("external")).toHaveFocus());
  expect(api.pickInstructionFile).toHaveBeenCalledExactlyOnceWith("view-1");
  expect(api.previewInstructionImport).not.toHaveBeenCalled();
  api.pickInstructionFile.mockResolvedValueOnce({ ok: true, value: { id: "picked", name: "docs.txt" } });
  click("external");
  await screen.findByText("Review import");
  expect(api.previewInstructionImport).toHaveBeenCalledExactlyOnceWith("view-1", "picked");
  click("another");
  expect(file()).toHaveFocus();
  expect(api.decideInstructionImport).toHaveBeenCalledExactlyOnceWith("one-use", "cancel");
  key("Escape");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(test("import")).toHaveFocus();
});

it("确认页遮罩只保焦，来源页遮罩可关闭，重复按键和输入法不会确认", async () => {
  const { api } = await open();
  await review();
  const shade = () => document.querySelector<HTMLElement>(".wi-shade")!;
  expect(fireEvent.mouseDown(shade())).toBe(false);
  fireEvent.click(shade());
  expect(test("cancel")).toHaveFocus();
  test("confirm").focus();
  expect(key("Enter", true)).toBe(false);
  expect(key(" ", true)).toBe(false);
  expect(fireEvent.keyDown(test("confirm"), { key: "Enter", isComposing: true })).toBe(false);
  expect(api.decideInstructionImport).not.toHaveBeenCalled();
  key("Escape");
  expect(api.decideInstructionImport).toHaveBeenCalledExactlyOnceWith("one-use", "cancel");
  expect(test("import")).toHaveFocus();
  click("import");
  await screen.findByRole("button", { name: source.name });
  fireEvent.click(shade());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(test("import")).toHaveFocus();
});

it("写入期间全锁并维持弹窗焦点，拒绝连击、重复确认和逃逸，失败后必须先重核再明确提交", async () => {
  const { api } = await open();
  const result = deferred<InstructionOutcome<null>>();
  api.decideInstructionImport.mockReturnValueOnce(result.promise);
  const submit = await review();
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect(test("dialog")).toHaveFocus();
  key("Tab");
  key("Escape");
  fireEvent.click(document.querySelector(".wi-shade")!);
  expect(test("dialog")).toHaveFocus();
  expect(within(test("dialog")).getAllByRole("button").every(el => el.hasAttribute("disabled"))).toBe(true);
  expect(api.decideInstructionImport).toHaveBeenCalledTimes(1);
  await act(async () => result.resolve({ ok: false, reason: "targetChanged" }));
  expect(screen.getByRole("alert")).toHaveTextContent("The destination changed.");
  expect(test("recheck")).toHaveFocus();
  expect(test("dialog")).toHaveTextContent("Already kept");
  expect(screen.queryByTestId("instructions-confirm")).toBeNull();
  api.previewInstructionImport.mockResolvedValueOnce({ ok: true, value: {
    ...proposal, ticket: "fresh", additions: [{ text: "rechecked", ending: "CR" }],
  } });
  click("recheck");
  await screen.findByText("rechecked");
  expect(test("cancel")).toHaveFocus();
  expect(api.previewInstructionImport.mock.calls).toEqual([["view-1", source.id], ["view-1", source.id]]);
  expect(api.decideInstructionImport).toHaveBeenCalledTimes(1);
  click("confirm");
  await screen.findByText(/Appended to/);
  expect(api.decideInstructionImport.mock.calls).toEqual([["one-use", "confirm"], ["fresh", "confirm"]]);
});

it.each(["sourceChanged", "writeFailed", "busy"] as const)("提交回执 %s 不能直接再次写入", async reason => {
  const { api } = await open();
  api.decideInstructionImport.mockResolvedValueOnce({ ok: false, reason });
  fireEvent.click(await review());
  await screen.findByRole("alert");
  expect(test("recheck")).toHaveFocus();
  expect(screen.queryByTestId("instructions-confirm")).toBeNull();
  click("cancel");
  expect(api.decideInstructionImport).toHaveBeenCalledTimes(1);
});

it.each(["symlink", "outsideFile", "binary", "emptyFile", "incomplete", "same"] as const)(
  "来源 %s 拒绝写入，保留来源选择", async reason => {
    const { api } = await open();
    api.previewInstructionImport.mockResolvedValueOnce({ ok: false, reason });
    fireEvent.click(file());
    await screen.findByRole("alert");
    expect(file()).toHaveFocus();
    expect(screen.queryByTestId("instructions-confirm")).toBeNull();
    expect(api.decideInstructionImport).not.toHaveBeenCalled();
  },
);

it("写入结果未知时提示核对磁盘，未确定的旧票据不能再次确认，关闭后重读", async () => {
  const { api } = await open();
  api.decideInstructionImport.mockRejectedValueOnce(new Error("private-error"));
  fireEvent.click(await review());
  expect(await screen.findByRole("alert")).toHaveTextContent("Check the destination");
  expect(test("dialog")).not.toHaveTextContent("private-error");
  expect(screen.queryByTestId("instructions-recheck")).toBeNull();
  expect(screen.queryByTestId("instructions-confirm")).toBeNull();
  click("cancel");
  await waitFor(() => expect(test("import")).toHaveFocus());
  expect(api.readInstructions).toHaveBeenCalledTimes(3);
  expect(api.decideInstructionImport).toHaveBeenCalledTimes(1);
});

it("部分、截断和上层跳过分别可核，保留完整文件名与实际预算，创建不会误称追加", async () => {
  const api = setup();
  api.previewInstructionImport.mockResolvedValueOnce({ ok: true, value: {
    ...proposal, operation: "create", context: [], priorLines: 0, destination: "D:/studio/AGENTS.md",
    addedBytes: 102402, includedBytes: 102399, truncated: 3, lost: ["D:/studio/old/AGENT.md"], after: 102399,
  } });
  await open(api, "zh-CN");
  expect(await review()).toHaveTextContent("仍然新建");
  expect(test("dialog")).toHaveTextContent("新增内容只会载入前 102,399 字节");
  expect(test("dialog")).toHaveTextContent("起点文件将截断，省略末尾 3 字节");
  expect(test("dialog")).toHaveTextContent("D:/studio/old/AGENT.md 将因剩余额度不足而跳过");
  expect(test("dialog")).not.toHaveTextContent("保留全部原文");
  click("confirm");
  await screen.findByText("已新建 AGENTS.md。本会话保持不变。");
});

it("会话变化时放弃尚未确认的旧票据，当前页签保持新会话预览", async () => {
  const { api, panel } = await open();
  const old = await review();
  panel.rerender(page(api, second.sessionId));
  await waitFor(() => expect(test("import")).toBeEnabled());
  expect(api.readInstructions).toHaveBeenLastCalledWith({ sessionId: second.sessionId, createdAt: second.createdAt }, "preview");
  expect(api.decideInstructionImport).toHaveBeenCalledExactlyOnceWith("one-use", "cancel");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(old);
  expect(api.decideInstructionImport).toHaveBeenCalledTimes(1);
});

it("只呈现可完整核实的增量，截断或有缺失的预览不显示确认按钮", async () => {
  const { api } = await open();
  const broken: InstructionImportPreview = { ...proposal, additions: [] };
  api.previewInstructionImport.mockResolvedValueOnce({ ok: true, value: broken });
  fireEvent.click(file());
  expect(await screen.findByRole("alert")).toHaveTextContent("can’t be previewed in full");
  expect(screen.queryByTestId("instructions-confirm")).toBeNull();
  expect(api.decideInstructionImport).toHaveBeenCalledExactlyOnceWith("one-use", "cancel");
});
