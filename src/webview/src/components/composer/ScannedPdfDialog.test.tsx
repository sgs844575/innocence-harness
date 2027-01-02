// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentDraftDto, AttachmentRepresentation, ContentRef, HarnessSettings, InnocenceCodeApi, ModelInfo } from "../../../../shared/ipc";
import { createT } from "../../lib/i18n";
import { createComposerDrafts } from "../../state/composerDrafts";
import { Composer } from "../Composer";
import { Landing } from "../Landing";
import { landingOwner } from "../landing/useLandingInput";
import { UserBubble } from "../chat/UserBubble";

const t = createT("en-US");
const capable: ModelInfo = { id: "same", source: "manual", vision: true };
const source = (digit: string): ContentRef => ({ key: "sha256:" + digit.repeat(64), byteLength: 4096, mediaType: "application/pdf" });

function image(page: number): AttachmentRepresentation {
  return {
    page, kind: "image",
    content: { key: "sha256:" + page.toString(16).padStart(64, "0"), byteLength: 1024, mediaType: "image/png", estimatedTokens: 240 },
  };
}

function scan(pages: number[] = [], digit = "a"): AttachmentDraftDto {
  return {
    part: { type: "attachment", name: "same.pdf", source: source(digit), representations: pages.map(image) },
    preview: { kind: "binary" }, warnings: [],
  };
}

function setup(attachments = [scan()], text = "") {
  const count = vi.fn(async (_source: ContentRef) => 4);
  const renderPage = vi.fn(async (_source: ContentRef, n: number) => image(n));
  window.innocencecode = {
    listAgentModes: vi.fn(async () => []), onPluginsChanged: vi.fn(() => () => {}),
    getScannedPageCount: count, renderScannedPage: renderPage,
  } as unknown as InnocenceCodeApi;
  const send = vi.fn();
  const drafts = createComposerDrafts();
  drafts.write("first", { text, attachments });
  const settings = (model: Partial<ModelInfo> = capable) => ({
    activeProfileId: "second", activeModel: "same", permissionMode: "full", reasoningEffort: "high",
    profiles: [
      { id: "first", name: "First", enabled: true, models: [capable] },
      { id: "second", name: "Second", enabled: true, models: [{ ...capable, ...model }] },
    ],
  } as unknown as HarnessSettings);
  const composer = (model: Partial<ModelInfo> = capable, id = "first") =>
    <Composer t={t} key={id} mode="existing" streaming={false} settings={settings(model)} onPatchSettings={vi.fn()}
      onSend={send} onStop={vi.fn()} sessionId={id} composerDrafts={drafts} />;
  return { composer, settings, drafts, send, count, renderPage };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const click = (name: string | RegExp) => fireEvent.click(button(name));
const page = (n: number) => screen.findByRole("button", { name: "Page " + n });
const close = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
const sendButton = () => button(t("chat.send"));

afterEach(() => {
  cleanup();
  delete (window as { innocencecode?: unknown }).innocencecode;
});

describe("扫描件选页与草稿", () => {
  it("导入前检查 25 MiB，导入时达到 201 页展示本地化页数限制", async () => {
    const { composer } = setup([]);
    const read = vi.fn(async () => new ArrayBuffer(1));
    const load = vi.fn().mockRejectedValue(new Error("PDF 页数超过上限（201 > 200）"));
    window.innocencecode.importAttachmentBytes = load;
    render(composer());
    const choose = (size: number) => fireEvent.change(screen.getByTestId("composer-file-input"), {
      target: { files: [{ name: "scan.pdf", size, arrayBuffer: read }] },
    });
    choose(25 * 1024 * 1024 + 1);
    await screen.findByText(t("composer.attach.maxSize"));
    expect(read).not.toHaveBeenCalled();
    choose(1024);
    await screen.findByText("This document exceeds the 200 page limit.");
    expect(load).toHaveBeenCalledOnce();
    expect(sendButton()).toBeDisabled();
  });

  it("欢迎页发送后先跳转，宿主拒绝时仍可在原项目找回选择和文字", async () => {
    const { composer, settings, drafts, send } = setup();
    const saved = { text: "keep", attachments: [scan([2, 4])] };
    drafts.write(landingOwner("chat", "draft"), saved);
    let fail!: (error: Error) => void;
    send.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    const landing = (project: string) => <Landing t={t} appName="Workbench" pendingProject={project} branch={null}
      recentProjects={[]} onPickProject={vi.fn()} onOpenProjectDir={vi.fn()} settings={settings()}
      streaming={false} onPatchSettings={vi.fn()} onSend={send} onStop={vi.fn()} onQuickPick={vi.fn()} composerDrafts={drafts} />;
    const view = render(landing("draft"));
    fireEvent.click(sendButton());
    view.rerender(composer(capable, "new"));
    await act(async () => fail(new Error("model-input-limit")));
    expect(drafts.read("new")).toBeNull();
    view.rerender(landing("other"));
    expect(screen.queryByText("same.pdf")).toBeNull();
    view.rerender(landing("draft"));
    expect(screen.getByRole("textbox")).toHaveValue("keep");
    expect(button("Change pages").getAttribute("aria-description")).toContain("Pages 2, 4");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("含抽取文字的文档原样发送，不请求页图", () => {
    const draft = scan();
    draft.part.representations = [{ kind: "text", content: { ...source("c"), mediaType: "text/plain" } }];
    const { composer, send, renderPage, count } = setup([draft]);
    render(composer({ vision: false }));
    expect(screen.queryByText("Select pages")).toBeNull();
    expect(screen.getByText(t("composer.attach.mixedText"))).toBeTruthy();
    fireEvent.click(sendButton());
    expect(send).toHaveBeenCalledExactlyOnceWith("", [draft.part]);
    expect(count).not.toHaveBeenCalled();
    expect(renderPage).not.toHaveBeenCalled();
  });

  it.each(["off", "none"])("思考关闭时不从草稿窗口重复扣除思考预算 %s", (level) => {
    const draft = scan([2]);
    draft.part.representations[0].content.estimatedTokens = 17_000;
    const { composer } = setup([draft]);
    const model = { contextWindow: 32_768, reasoningTokenBudget: 16_384, selectedReasoningEffort: level };
    const { rerender } = render(composer(model));
    expect(sendButton()).toBeEnabled();
    rerender(composer({ ...model, maxInput: 16_000 }));
    expect(sendButton()).toBeDisabled();
    expect(screen.getByText(t("composer.attach.reasonLimit"))).toBeVisible();
  });

  it("恢复时重复页码不可发送，必须重新选择", async () => {
    const { composer, send } = setup([scan([2, 2])]);
    render(composer());
    expect(sendButton().disabled).toBe(true);
    click("Change pages");
    const row = await page(2);
    expect(row.getAttribute("aria-pressed")).toBe("false");
    expect(button("Update selection")).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(/repeated/);
    fireEvent.click(row);
    click("Update selection");
    await close();
    fireEvent.click(sendButton());
    expect(send).toHaveBeenCalledExactlyOnceWith("", [scan([2]).part]);
  });

  it("只加入第 2、4 页，取消改选不变，显式发送时按文档顺序各有一张图", async () => {
    const { composer, drafts, send, renderPage } = setup();
    render(composer());
    const trigger = button("Select pages");
    expect(sendButton().disabled).toBe(true);
    fireEvent.click(trigger);
    fireEvent.click(await page(4));
    click("Page 2");
    expect(screen.getByText("2 selected")).toBeTruthy();
    click("Add to draft");
    await close();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(send).not.toHaveBeenCalled();
    expect(renderPage.mock.calls.map(([, n]) => n)).toEqual([1, 2, 3, 4]);
    expect(drafts.read("first")?.attachments[0]?.part).toEqual(scan([2, 4]).part);
    click("Change pages");
    const selected = await page(4);
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(selected);
    click("Cancel");
    await close();
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(sendButton());
    expect(send).toHaveBeenCalledExactlyOnceWith("", [scan([2, 4]).part]);
  });

  it("同名附件按实例改选，取消和切走后旧结果不能串到其他草稿", async () => {
    const { composer, drafts, renderPage, count } = setup([scan(), scan([], "b")], "stay");
    drafts.write("other", { text: "other", attachments: [scan([], "b")] });
    const view = render(composer());
    let release!: (value: AttachmentRepresentation) => void;
    renderPage.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    fireEvent.click(screen.getAllByText("Select pages")[1]!);
    fireEvent.click(await page(1));
    click("Add to draft");
    expect(screen.getByText("Preparing selected pages…")).toBeTruthy();
    expect(count).toHaveBeenCalledWith(source("b"));
    click("Cancel");
    await close();
    fireEvent.click(screen.getAllByText("Select pages")[0]!);
    fireEvent.click(await page(2));
    click("Add to draft");
    await close();
    await act(async () => release(image(1)));
    expect(drafts.read("first")?.attachments.map(row => row.part)).toEqual([scan([2]).part, scan([], "b").part]);
    renderPage.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    click("Select pages");
    fireEvent.click(await page(1));
    click("Add to draft");
    view.rerender(composer(capable, "other"));
    await act(async () => release(image(1)));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(drafts.read("other")).toEqual({ text: "other", attachments: [scan([], "b")] });
    expect(drafts.read("first")?.attachments[1]).toEqual(scan([], "b"));
  });

  it("按需跳转至 200 页，预览可键盘切页，Esc 分层退出并回焦", async () => {
    const { composer, count, renderPage } = setup();
    count.mockResolvedValue(200);
    render(composer());
    click("Select pages");
    await page(1);
    const number = screen.getByRole("textbox", { name: "Go to page" });
    for (const value of ["0", "201", "2.5"]) {
      fireEvent.change(number, { target: { value } });
      fireEvent.keyDown(number, { key: "Enter" });
      expect(screen.getByRole("alert").textContent).toContain("1 to 200");
    }
    fireEvent.change(number, { target: { value: "200" } });
    fireEvent.keyDown(number, { key: "Enter" });
    expect(document.activeElement).toBe(button("Page 200"));
    await waitFor(() => expect(renderPage).toHaveBeenCalledTimes(8));
    expect(renderPage.mock.calls.map(([, n]) => n)).toEqual([1, 2, 3, 4, 197, 198, 199, 200]);
    click("Preview page 200");
    fireEvent.keyDown(button("Back to pages"), { key: "ArrowLeft" });
    expect(screen.getByRole("dialog", { name: "Preview page 199" })).toBeTruthy();
    click("Select page");
    fireEvent.keyDown(button("Back to pages"), { key: "Escape" });
    expect(document.activeElement).toBe(button("Preview page 199"));
    expect(button("Page 199").getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(button("Preview page 199"), { key: "Escape" });
    await close();
    expect(sendButton().disabled).toBe(true);
  });

  it("第 4 页失败仍保留选中，重试成功才可更新", async () => {
    const { composer, drafts, renderPage } = setup([scan([2, 4])]);
    let failed = true;
    renderPage.mockImplementation(async (_, n) => {
      if (failed && n === 4) throw new Error("page-failed");
      return image(n);
    });
    render(composer());
    click("Change pages");
    expect((await screen.findByRole("alert")).textContent).toContain("Page 4 failed");
    expect(button("Page 4").getAttribute("aria-pressed")).toBe("true");
    expect(button("Update selection").disabled).toBe(true);
    click("Page 4");
    expect(button("Update selection").disabled).toBe(false);
    expect(button("Page 4").disabled).toBe(true);
    failed = false;
    click("Render page 4 again");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    click("Page 4");
    click("Update selection");
    await close();
    expect(drafts.read("first")?.attachments[0]?.part.representations).toEqual([image(2), image(4)]);
  });

  it("原件缺失或超过 200 页不可提交，重试不改草稿", async () => {
    const { composer, drafts, count, renderPage } = setup([scan([2])]);
    count.mockRejectedValueOnce(new Error("source-missing")).mockResolvedValueOnce(201);
    render(composer());
    click("Change pages");
    expect((await screen.findByRole("alert")).textContent).toContain("Original file unavailable");
    expect(button("Update selection").disabled).toBe(true);
    click("Retry");
    await screen.findByText(/exceeds the 200 page/);
    expect(renderPage).not.toHaveBeenCalled();
    click("Retry");
    expect((await page(2)).getAttribute("aria-pressed")).toBe("true");
    click("Cancel");
    await close();
    expect(drafts.read("first")?.attachments[0]).toEqual(scan([2]));
  });

  it("实际服务能力、每页及正文成本独立阻断，宿主拒绝后保留文字和页图", async () => {
    const { composer, drafts, send } = setup([scan([2, 4])], "stay");
    const view = render(composer({ vision: false, pdf: true }));
    for (const [model, reason] of [
      [{ vision: false, pdf: true }, "reasonDoc"],
      [{ vision: undefined }, "reasonUnknown"],
      [{ vision: true, inputModalities: ["text"] }, "reasonNo"],
      [{ maxInput: 479 }, "reasonLimit"],
      [{ maxInput: 480 }, "reasonLimit"],
    ] as [Partial<ModelInfo>, string][]) {
      view.rerender(composer(model));
      expect(sendButton().disabled).toBe(true);
      expect(screen.getByText(t("composer.attach." + reason))).toBeTruthy();
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    }
    expect(send).not.toHaveBeenCalled();
    view.rerender(composer({ maxInput: 500 }));
    for (const [code, key] of [["model-image-required", "reasonNo"], ["model-input-limit", "reasonLimit"]]) {
      send.mockRejectedValueOnce(new Error(code));
      fireEvent.click(sendButton());
      await screen.findByText(t("composer.attach." + key));
      expect(drafts.read("first")).toEqual({ text: "stay", attachments: [scan([2, 4])] });
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("stay");
    }
  });

  it("历史翻页按已发送图片的位置计数，缩略图与跨批预览保留原文档页码", () => {
    const { count, renderPage } = setup();
    const part = scan([2, 4, 8, 12, 16]).part;
    render(<UserBubble t={t} message={{ role: "user", id: "x", createdAt: 1, parts: [part] }} canEdit={false} />);
    click(/View sent pages/);
    expect(screen.getByText("1–4 / 5")).toBeVisible();
    for (const n of [2, 4, 8, 12]) expect(button("Page " + n)).toBeVisible();
    click("Next four");
    expect(screen.getByText("5 / 5")).toBeVisible();
    expect(button("Page 16")).toBeVisible();
    expect(button("Next four")).toBeDisabled();
    click("Preview page 16");
    fireEvent.keyDown(button("Back to pages"), { key: "ArrowLeft" });
    expect(screen.getByRole("dialog", { name: "Preview page 12" })).toBeVisible();
    click("Back to pages");
    expect(screen.getByText("1–4 / 5")).toBeVisible();
    expect(button("Preview page 12")).toHaveFocus();
    expect(count).not.toHaveBeenCalled();
    expect(renderPage).not.toHaveBeenCalled();
  });

  it("历史只能核对实际页图，重发失败保持编辑，允许再次仅发附件", async () => {
    const { count, renderPage } = setup();
    const send = vi.fn().mockRejectedValueOnce(new Error("model-input-limit")).mockResolvedValue(undefined);
    const bubble = (vision: boolean) => <UserBubble t={t} message={{ role: "user", id: "x", createdAt: 1, parts: [scan([2, 4]).part] }}
      canEdit editModel={{ ...capable, vision }} onEditSend={send} />;
    const view = render(bubble(false));
    click(/View sent pages/);
    expect(screen.queryByText("Page 1")).toBeNull();
    expect(button("Page 2").hasAttribute("aria-pressed")).toBe(false);
    click("Preview page 2");
    click("Next page");
    expect(screen.getByRole("dialog", { name: "Preview page 4" })).toBeTruthy();
    expect(screen.queryByText("Select page")).toBeNull();
    click("Back to pages");
    fireEvent.keyDown(button("Page 4"), { key: "Escape" });
    await close();
    expect(count).not.toHaveBeenCalled();
    expect(renderPage).not.toHaveBeenCalled();
    click(t("chat.edit"));
    expect(button(t("chat.edit.send")).disabled).toBe(true);
    view.rerender(bubble(true));
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "edit" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await screen.findByText(t("composer.attach.reasonLimit"));
    expect(field.value).toBe("edit");
    fireEvent.change(field, { target: { value: "" } });
    click(t("chat.edit.send"));
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(send.mock.calls).toEqual([["edit"], [""]]);
  });
});
