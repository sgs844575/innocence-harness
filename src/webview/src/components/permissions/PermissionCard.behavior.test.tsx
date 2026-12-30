// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatPermissionEvent, PermissionChoice, PermissionRuleList, PermissionRulePreview, PermissionResponseOptions, PermissionResult } from "../../../../shared/ipc";
import { useState } from "react";
import { createT, zhCN } from "../../lib/i18n";
import { PermissionCard } from "../PermissionCard";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as unknown as { innocencecode?: unknown }).innocencecode;
});

const t = (key: string): string => zhCN[key] ?? key;

type RuleResult = PermissionResult;
type RulePreview = PermissionRulePreview;
const failure = (reasonCode: Extract<RulePreview, { ok: false }>["reasonCode"]): Extract<RulePreview, { ok: false }> => ({ ok: false, reasonCode });

const previewData: Extract<PermissionRulePreview, { ok: true }> = {
  ok: true,
  token: "preview-token",
  project: "innocence-harness",
  file: ".innocence/config.json",
  kind: "allow",
  spec: "Read(docs/guide.md)",
  path: "docs/guide.md",
};

function readRequest(overrides: Partial<ChatPermissionEvent> = {}): ChatPermissionEvent {
  return {
    sessionId: "session-1",
    messageId: "message-1",
    requestId: "request-1",
    toolName: "Read",
    args: { path: "docs/guide.md" },
    resource: { kind: "path", action: "read", scope: "docs/guide.md" },
    ...overrides,
  };
}

function mockBridge() {
  const bridge = {
    previewPermissionRule: vi.fn<(_requestId: string, _kind: "allow" | "deny") => Promise<RulePreview>>(async (_requestId, kind) => ({ ...previewData, kind })),
    listPermissionRules: vi.fn<(_sessionId: string) => Promise<PermissionRuleList>>(async () => ({
      ok: true,
      project: "innocence-harness",
      file: ".innocence/config.json",
      rules: [{ token: "saved-token", kind: "allow", spec: "Read(docs/guide.md)" }],
    })),
  };
  (window as unknown as { innocencecode: unknown }).innocencecode = bridge;
  return bridge;
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

function denialField(): HTMLElement {
  return screen.getByRole("textbox", { name: "拒绝理由（可选，将发给助手）" });
}

async function openDenial(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
  await act(async () => { await Promise.resolve(); });
  expect(denialField()).toBeTruthy();
}

async function renderCard(extra: Partial<Parameters<typeof PermissionCard>[0]> = {}) {
  const onRespond = vi.fn<(requestId: string, choice: PermissionChoice, options?: PermissionResponseOptions) => void | Promise<void | PermissionResult>>();
  const view = render(<PermissionCard t={t} request={readRequest()} onRespond={onRespond} {...extra} />);
  await act(async () => { await Promise.resolve(); });
  return { ...view, onRespond: extra.onRespond ?? onRespond };
}

async function chooseDenyPreview(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "预览项目规则" }));
  fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByText("permissions.deny · Read(docs/guide.md)")).toBeTruthy();
}

describe("PermissionCard 计划审批", () => {
  it.each(["zh-CN", "en-US"] as const)("计划卡在 %s 只显示一次后续提示且不显示项目规则警告", (locale) => {
    const translate = createT(locale);
    const plan = locale === "zh-CN" ? "先检查配置，再执行验证。" : "Review the configuration, then verify the result.";
    const summary = locale === "zh-CN" ? "核对配置。" : "Review setup.";
    render(
      <PermissionCard
        t={translate}
        request={readRequest({
          toolName: "plan_submit",
          args: { plan, summary },
          resource: { kind: "plan", action: "submit", scope: "session" },
          ruleUnavailable: "planKind",
        })}
        onRespond={() => {}}
      />,
    );
    expect(screen.getAllByText(translate("permission.card.planAfterHint"))).toHaveLength(1);
    expect(screen.queryByText(translate("permission.card.ruleUnavailable.planKind"))).toBeNull();
    expect(screen.queryByRole("button", { name: translate("permission.card.previewRule") })).toBeNull();
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.className).toContain("flex-col");
    expect(screen.getByTestId("permission-plan-body").className).toContain("min-h-(--layout-card-min-height)");
    const body = screen.getByTestId("permission-plan-body");
    expect(body.className).toContain("overflow-y-auto");
    const hint = screen.getByText(translate("permission.card.planAfterHint"));
    expect(dialog).toContainElement(hint);
    expect(body).not.toContainElement(hint);
    expect(hint.className).toContain("shrink-0");
    expect(screen.getByRole("button", { name: translate("permission.card.approvePlan") }).className).toContain("shrink-0");
    expect(screen.getByRole("button", { name: translate("permission.card.deny") }).className).toContain("shrink-0");
  });

  it("长计划正文采用签收稿的视口上限，短计划不被强制拉高", () => {
    const longPlan = Array.from({ length: 80 }, (_, index) => `${index + 1}. Verify the referenced command and file.`).join("\n");
    const translate = createT("en-US");
    const view = render(
      <PermissionCard
        t={translate}
        request={readRequest({ toolName: "plan_submit", args: { plan: longPlan, summary: "Review setup." }, resource: { kind: "plan", action: "submit", scope: "session" } })}
        onRespond={() => {}}
      />,
    );
    const pre = screen.getByLabelText(translate("permission.card.plan"));
    expect(pre.className).toContain("max-h-[min(16dvh,170px)]");
    expect(pre.className).toContain("[@media(max-height:760px)]:max-h-[min(13dvh,100px)]");
    expect(pre.className).toContain("[@media(max-height:680px)]:max-h-[min(10dvh,76px)]");
    expect(pre.className).not.toContain("flex-[1_1_auto]");
    expect(pre.className).toContain("overflow-auto");
    expect(screen.getByTestId("permission-plan-body").className).toContain("min-h-(--layout-card-min-height)");
    expect(screen.getByRole("button", { name: translate("permission.card.approvePlan") }).className).toContain("shrink-0");
    const deny = screen.getByRole("button", { name: translate("permission.card.deny") });
    expect(screen.getByTestId("permission-actions").className).toContain("shrink-0");
    expect(deny.className).toContain("shrink-0");
    view.rerender(
      <PermissionCard
        t={translate}
        request={readRequest({ toolName: "plan_submit", args: { plan: "A short plan." }, resource: { kind: "plan", action: "submit", scope: "session" } })}
        onRespond={() => {}}
      />,
    );
    expect(screen.getByLabelText(translate("permission.card.plan")).className).toContain("max-h-[min(16dvh,170px)]");
  });

  it.each(["zh-CN", "en-US"] as const)("超长摘要和拒绝附注在 %s 保持可读并允许卡片滚动", async (locale) => {
    const translate = createT(locale);
    const plan = "Review the complete plan.\nRead the final line.";
    const summary = (locale === "zh-CN" ? "很长的摘要。" : "A very long summary. ").repeat(80);
    render(
      <PermissionCard
        t={translate}
        request={readRequest({ toolName: "plan_submit", args: { plan, summary }, resource: { kind: "plan", action: "submit", scope: "session" }, ruleUnavailable: "planKind" })}
        onRespond={() => {}}
      />,
    );
    expect(screen.getAllByText(translate("permission.card.planAfterHint"))).toHaveLength(1);
    expect(screen.getByLabelText(translate("permission.card.plan")).className).toContain("overflow-auto");
    const deny = screen.getByRole("button", { name: translate("permission.card.deny") });
    fireEvent.click(deny);
    const note = screen.getByRole("textbox", { name: translate("permission.card.reasonLabel") });
    expect(note.className).toContain("min-h-16");
    expect(note.className).toContain("max-h-40");
    expect(screen.getByRole("alertdialog").className).toContain("overflow-y-auto");
    expect(screen.getByRole("button", { name: translate("permission.card.cancel") })).toBeTruthy();
  });

  it("英文审批卡保留计划末行并使用英文标签", () => {
    const plan = "First step.\nFinal marker at the end.";
    render(
      <PermissionCard
        t={createT("en-US")}
        request={readRequest({ toolName: "plan_submit", args: { plan, summary: "A short summary." }, resource: { kind: "plan", action: "submit", scope: "session" } })}
        onRespond={() => {}}
      />,
    );
    expect(screen.getByRole("alertdialog", { name: "Plan approval" })).toBeTruthy();
    expect(screen.getByText("Full plan")).toBeTruthy();
    expect(screen.getByText("A short summary.")).toBeTruthy();
    expect(screen.getByText(plan, { exact: false, normalizer: (text) => text })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve this plan" })).toBeTruthy();
    expect(screen.getByText("Unknown source")).toBeTruthy();
  });
});

describe("PermissionCard 拒绝附注", () => {
  it("拒绝先打开附注编辑，保留原始空白后仅提交非空原文", async () => {
    const onRespond = vi.fn();
    await renderCard({ onRespond });
    await openDenial();
    const note = "  需要先核对配置。\n再执行。  ";
    fireEvent.change(denialField(), { target: { value: note } });
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onRespond).toHaveBeenCalledWith("request-1", "deny", { note });
  });

  it("空附注按旧两参数拒绝发送", async () => {
    const onRespond = vi.fn();
    await renderCard({ onRespond });
    await openDenial();
    fireEvent.change(denialField(), { target: { value: "  \n " } });
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onRespond).toHaveBeenCalledWith("request-1", "deny");
  });

  it("取消或 Esc 返回决定页，不清空待发附注", async () => {
    await renderCard();
    await openDenial();
    fireEvent.change(denialField(), { target: { value: "先补充证据。" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("textbox", { name: "拒绝理由（可选，将发给助手）" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(denialField()).toHaveValue("先补充证据。");
    fireEvent.keyDown(denialField(), { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "拒绝理由（可选，将发给助手）" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(denialField()).toHaveValue("先补充证据。");
  });

  it("同时打开两张拒绝卡时，第二个标签只聚焦第二个输入框", () => {
    render(
      <div>
        <PermissionCard t={t} request={readRequest({ requestId: "first" })} onRespond={() => {}} denialOpen />
        <PermissionCard t={t} request={readRequest({ requestId: "second" })} onRespond={() => {}} denialOpen />
      </div>,
    );
    const fields = screen.getAllByRole("textbox", { name: "拒绝理由（可选，将发给助手）" });
    expect(fields).toHaveLength(2);
    expect(fields[0].id).not.toBe(fields[1].id);
    const labels = screen.getAllByText("拒绝理由（可选，将发给助手）", { selector: "label" });
    fireEvent.click(labels[1]);
    expect(document.activeElement).toBe(fields[1]);
  });

  it("计划拒绝也可附注，批准仍不携带附注", async () => {
    const onRespond = vi.fn();
    const plan = "先检查配置，再提交完整计划。";
    await renderCard({
      onRespond,
      request: readRequest({
        toolName: "plan_submit",
        args: { plan },
        resource: { kind: "plan", action: "submit", scope: "session" },
      }),
    });
    await openDenial();
    fireEvent.change(denialField(), { target: { value: "计划缺少验证步骤。" } });
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onRespond).toHaveBeenCalledWith("request-1", "deny", { note: "计划缺少验证步骤。" });
  });

  it("受控附注和拒绝编辑状态在重渲染后保持", async () => {
    function Owner(): React.JSX.Element {
      const [note, setNote] = useState("保留草稿。");
      const [open, setOpen] = useState(false);
      return <PermissionCard t={t} request={readRequest()} onRespond={() => {}} note={note} onNoteChange={setNote} denialOpen={open} onDenialOpenChange={setOpen} />;
    }
    const view = render(<Owner />);
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(denialField()).toHaveValue("保留草稿。");
    fireEvent.change(denialField(), { target: { value: "更新草稿。" } });
    view.rerender(<Owner />);
    expect(denialField()).toHaveValue("更新草稿。");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(denialField()).toHaveValue("更新草稿。");
  });
});

describe("PermissionCard 项目规则预览与保存", () => {
  it.each([true, false])("加载规则预览时保留卡内焦点，离开后不抢回，主动离开=%s", async away => {
    const bridge = mockBridge();
    let resolve!: (result: RulePreview) => void;
    bridge.previewPermissionRule.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const onRespond = vi.fn();
    render(<><PermissionCard t={t} request={readRequest()} onRespond={onRespond} />
      <button type="button">Other</button></>);
    const card = screen.getByRole("alertdialog");
    const trigger = screen.getByRole("button", { name: "预览项目规则" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(card).toHaveFocus();
    const direction = screen.getByRole("button", { name: "拒绝" });
    direction.focus();
    fireEvent.click(direction);
    expect(card).toHaveFocus();
    const other = screen.getByRole("button", { name: "Other" });
    (away ? other : screen.getByRole("button", { name: "取消" })).focus();
    await act(async () => resolve({ ...previewData, kind: "deny" }));
    expect(away ? other : card).toHaveFocus();
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("先选择方向，再显示项目、配置、规则原文、范围与明确保存按钮", async () => {
    const bridge = mockBridge();
    const onRespond = vi.fn();
    await renderCard({ onRespond });
    fireEvent.click(screen.getByRole("button", { name: "预览项目规则" }));
    expect(bridge.previewPermissionRule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await act(async () => { await Promise.resolve(); });
    expect(bridge.previewPermissionRule).toHaveBeenCalledWith("request-1", "allow");
    expect(screen.getByText("innocence-harness")).toBeTruthy();
    expect(screen.getByText(".innocence/config.json")).toBeTruthy();
    expect(screen.getByText("permissions.allow · Read(docs/guide.md)")).toBeTruthy();
    expect(screen.getByText("仅限本项目中对 docs/guide.md 的读取", { exact: true })).toBeTruthy();
    expect(screen.getByText(/只保存这一条规则/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存并允许" })).toBeTruthy();
  });

  it.each(["zh-CN", "en-US"] as const)("%s 规则预览只显示一次范围标签", async (locale) => {
    const translate = createT(locale);
    mockBridge();
    await renderCard({ t: translate });
    fireEvent.click(screen.getByRole("button", { name: translate("permission.card.previewRule") }));
    fireEvent.click(screen.getByRole("button", { name: translate("permission.card.ruleAllow") }));
    await flush();
    const label = screen.getByText(translate("permission.card.scope"), { selector: "dt" });
    expect(label.nextElementSibling?.textContent).toBe(translate("permission.card.projectScope"));
  });

  it("切换方向重新预览，保存凭据绑定请求与最终方向", async () => {
    mockBridge();
    const onRespond = vi.fn();
    await renderCard({ onRespond });
    await chooseDenyPreview();
    expect(screen.getByRole("textbox", { name: "拒绝理由（可选，将发给助手）" })).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "拒绝理由（可选，将发给助手）" }), {
      target: { value: "不要读取该文件。" },
    });
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("permissions.allow · Read(docs/guide.md)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存并允许" }));
    expect(onRespond).toHaveBeenCalledWith("request-1", "allow", { save: { token: "preview-token" } });
  });

  it("保存并拒绝携带原始附注与当前预览凭据", async () => {
    mockBridge();
    const onRespond = vi.fn();
    await renderCard({ onRespond });
    await chooseDenyPreview();
    fireEvent.change(screen.getByRole("textbox", { name: "拒绝理由（可选，将发给助手）" }), {
      target: { value: "  包含敏感信息。\n请勿读取。  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存并拒绝" }));
    expect(onRespond).toHaveBeenCalledWith("request-1", "deny", {
      note: "  包含敏感信息。\n请勿读取。  ",
      save: { token: "preview-token" },
    });
  });

  it("拒绝预览只有字段和保存/取消，Tab 从附注直接到唯一保存并拒绝", async () => {
    const bridge = mockBridge();
    const onRespond = vi.fn();
    await renderCard({ onRespond });
    fireEvent.click(screen.getByRole("button", { name: "预览项目规则" }));
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await flush();
    expect(bridge.previewPermissionRule).toHaveBeenCalledWith("request-1", "deny");
    expect(onRespond).not.toHaveBeenCalled();
    const directionButtons = screen.getAllByRole("button", { name: "拒绝" });
    expect(directionButtons).toHaveLength(1);
    expect(directionButtons[0]).toHaveAttribute("data-rule-direction", "true");
    expect(directionButtons[0]).not.toHaveAttribute("data-save-rule");
    expect(screen.getAllByRole("button", { name: "保存并拒绝" })).toHaveLength(1);
    fireEvent.click(directionButtons[0]);
    await flush();
    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getAllByRole("button", { name: "保存并拒绝" })).toHaveLength(1);
    expect(document.querySelectorAll("[data-rule-direction='true']")).toHaveLength(2);
    expect(document.querySelector("[data-rule-direction='true'][data-save-rule='true']")).toBeNull();
    const note = denialField();
    const save = screen.getByRole("button", { name: "保存并拒绝" });
    expect(save).toHaveAttribute("data-save-rule", "true");
    expect(note.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const controls = [...screen.getByRole("alertdialog").querySelectorAll<HTMLElement>("textarea:not([disabled]), button:not([disabled])")];
    expect(controls[controls.indexOf(note) + 1]).toBe(save);
    note.focus();
    fireEvent.change(note, { target: { value: "不要读取。" } });
    fireEvent.keyDown(note, { key: "Tab" });
    save.focus();
    fireEvent.keyDown(save, { key: "Enter" });
    fireEvent.click(save);
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith("request-1", "deny", { note: "不要读取。", save: { token: "preview-token" } });
  });

  it("保存失败后的拒绝回退只发生一次且不携带规则 token", async () => {
    mockBridge();
    const onRespond = vi.fn<(requestId: string, choice: PermissionChoice, options?: PermissionResponseOptions) => void | Promise<void | PermissionResult>>()
      .mockResolvedValueOnce(failure("writeFailed"))
      .mockResolvedValueOnce({ ok: true });
    await renderCard({ onRespond });
    await chooseDenyPreview();
    fireEvent.change(denialField(), { target: { value: "先保存。" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并拒绝" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("保存失败，本次仍待处理");
    const fallback = document.querySelector<HTMLButtonElement>("[data-single-deny='true']");
    expect(fallback).toBeTruthy();
    fallback!.focus();
    fireEvent.keyDown(fallback!, { key: "Enter" });
    fireEvent.click(fallback!);
    expect(onRespond).toHaveBeenCalledTimes(2);
    expect(onRespond).toHaveBeenLastCalledWith("request-1", "deny", { note: "先保存。" });
    expect(screen.queryByRole("button", { name: "保存并拒绝" })).toBeNull();
  });

  it("允许保存只携带当前预览凭据，不携带请求路径或规则原文", async () => {
    mockBridge();
    const onRespond = vi.fn();
    await renderCard({ onRespond });
    fireEvent.click(screen.getByRole("button", { name: "预览项目规则" }));
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "保存并允许" }));
    expect(onRespond).toHaveBeenCalledWith("request-1", "allow", { save: { token: "preview-token" } });
  });

  it("保存失败时保留请求与预览，可重试或改作单次决定", async () => {
    const bridge = mockBridge();
    const onRespond = vi.fn<(requestId: string, choice: PermissionChoice, options?: PermissionResponseOptions) => void | Promise<void | PermissionResult>>()
      .mockResolvedValueOnce(failure("writeFailed"))
      .mockResolvedValueOnce(failure("writeFailed"))
      .mockResolvedValueOnce({ ok: true });
    await renderCard({ onRespond });
    fireEvent.click(screen.getByRole("button", { name: "预览项目规则" }));
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "保存并允许" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("保存失败，本次仍待处理");
    expect(screen.getByText("permissions.allow · Read(docs/guide.md)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存并允许" }));
    await flush();
    expect(onRespond).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(bridge.previewPermissionRule).toHaveBeenCalledTimes(1);
  });

  it("保存失败后可直接改作拒绝单次决定，不重新预览或附带保存凭据", async () => {
    mockBridge();
    const onRespond = vi.fn<(requestId: string, choice: PermissionChoice, options?: PermissionResponseOptions) => void | Promise<void | PermissionResult>>()
      .mockResolvedValueOnce(failure("writeFailed"))
      .mockResolvedValueOnce({ ok: true });
    await renderCard({ onRespond });
    await chooseDenyPreview();
    fireEvent.change(screen.getByRole("textbox", { name: "拒绝理由（可选，将发给助手）" }), {
      target: { value: "先保存规则。" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存并拒绝" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("保存失败，本次仍待处理");
    fireEvent.change(screen.getByRole("textbox", { name: "拒绝理由（可选，将发给助手）" }), {
      target: { value: "改作单次拒绝。" },
    });
    const singleDeny = document.querySelector<HTMLButtonElement>("[data-single-deny='true']");
    expect(singleDeny).toBeTruthy();
    fireEvent.click(singleDeny!);
    expect(onRespond).toHaveBeenLastCalledWith("request-1", "deny", { note: "改作单次拒绝。" });
  });

  it("保存进行中锁定重复提交、取消和方向切换", async () => {
    const bridge = mockBridge();
    let finish!: (result: RuleResult) => void;
    const onRespond = vi.fn<(requestId: string, choice: PermissionChoice, options?: PermissionResponseOptions) => void | Promise<void | PermissionResult>>(() => new Promise((resolve) => { finish = resolve; }));
    await renderCard({ onRespond });
    fireEvent.click(screen.getByRole("button", { name: "预览项目规则" }));
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await flush();
    const save = screen.getByRole("button", { name: "保存并允许" });
    fireEvent.click(save);
    expect(screen.getByRole("button", { name: "正在保存…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "允许" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(bridge.previewPermissionRule).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ok: true }));
    await flush();
  });

  it("预览失败显示错误并可重试，仍不写规则", async () => {
    const bridge = mockBridge();
    bridge.previewPermissionRule.mockResolvedValueOnce(failure("ambiguous"));
    await renderCard();
    fireEvent.click(screen.getByRole("button", { name: "预览项目规则" }));
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("项目规则无法准确限定此次调用");
    fireEvent.click(screen.getByRole("button", { name: "重新预览" }));
    await flush();
    expect(screen.getByText("permissions.allow · Read(docs/guide.md)")).toBeTruthy();
    expect(bridge.previewPermissionRule).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["configInvalid", "项目配置无法解析"],
    ["readFailed", "无法读取项目规则"],
    ["noWorkspace", "此会话未绑定项目"],
    ["expired", "请求已失效"],
    ["stale", "项目配置已更改"],
    ["invalid", "无法预览项目规则"],
  ] as const)("预览失败 %s 显示对应错误文案", async (reasonCode, expected) => {
    const bridge = mockBridge();
    bridge.previewPermissionRule.mockResolvedValueOnce(failure(reasonCode));
    await renderCard();
    fireEvent.click(screen.getByRole("button", { name: "预览项目规则" }));
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent(expected);
  });

  it("无项目或范围不明时不显示规则预览入口", async () => {
    await renderCard({ request: readRequest({ ruleUnavailable: "noWorkspace" }) });
    expect(screen.queryByRole("button", { name: "预览项目规则" })).toBeNull();
    expect(screen.getByText(/未绑定项目|没有可用工作区/)).toBeTruthy();
    cleanup();
    await renderCard({ request: readRequest({ ruleUnavailable: "ambiguous" }) });
    expect(screen.queryByRole("button", { name: "预览项目规则" })).toBeNull();
    expect(screen.getByText(/无法准确限定/)).toBeTruthy();
  });

  it("拒绝预览取消与 Esc 都回到新挂载的预览触发按钮", async () => {
    mockBridge();
    await renderCard();
    const trigger = screen.getByRole("button", { name: "预览项目规则" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "预览项目规则" }));
    fireEvent.click(screen.getByRole("button", { name: "预览项目规则" }));
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    await flush();
    expect(screen.getAllByRole("button", { name: "取消" })).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "预览项目规则" }));
  });

  it("Esc 关闭预览后回到触发按钮并保留待处理请求", async () => {
    mockBridge();
    await renderCard();
    const trigger = screen.getByRole("button", { name: "预览项目规则" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveAttribute("data-sub", "preview");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toHaveAttribute("data-sub", "base");
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(screen.getByText("预览已取消。本次请求仍待决定。")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "预览项目规则" }));
  });
});

describe("PermissionCard 共用项目规则入口", () => {
  it("从审批打开规则列表，Esc 返回后保留附注并恢复触发焦点", async () => {
    const bridge = mockBridge();
    const view = await renderCard();
    const trigger = screen.getByRole("button", { name: "本项目规则" });
    trigger.focus();
    fireEvent.click(trigger);
    await flush();
    expect(screen.getByText("Read(docs/guide.md)", { exact: false })).toBeTruthy();
    expect(bridge.listPermissionRules).toHaveBeenCalledWith("session-1");
    expect(screen.getByRole("button", { name: "返回审批" })).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId("project-rules-list"), { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "本项目规则" }));
    await openDenial();
    expect(denialField()).toHaveValue("");
    fireEvent.change(denialField(), { target: { value: "列表往返后保留。" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "本项目规则" }));
    await flush();
    expect(screen.getByText("Read(docs/guide.md)", { exact: false })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回审批" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "本项目规则" }));
    await openDenial();
    expect(denialField()).toHaveValue("列表往返后保留。");
    view.unmount();
  });

  it("更换 requestId 时丢弃旧请求的附注、编辑状态和预览凭据", async () => {
    mockBridge();
    const onRespond = vi.fn();
    const view = await renderCard({ onRespond });
    await openDenial();
    fireEvent.change(denialField(), { target: { value: "旧请求草稿。" } });
    view.rerender(<PermissionCard t={t} request={readRequest({ requestId: "request-2" })} onRespond={onRespond} />);
    expect(screen.queryByRole("textbox", { name: "拒绝理由（可选，将发给助手）" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(denialField()).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onRespond).toHaveBeenCalledWith("request-2", "deny");
  });

  it("请求失效后只显示失效状态，不能继续决定或预览", async () => {
    const bridge = mockBridge();
    await renderCard({ request: readRequest({ ruleUnavailable: "expired" }) });
    expect(screen.getByText("请求已失效。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
    expect(screen.queryByRole("button", { name: "预览项目规则" })).toBeNull();
    expect(screen.getByRole("button", { name: "关闭" })).toBeTruthy();
    expect(bridge.previewPermissionRule).not.toHaveBeenCalled();
  });
});
