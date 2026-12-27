// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessSettings } from "../../../../shared/ipc";
import { createT, enUS, zhCN } from "../../lib/i18n";
import { PermissionsPanel } from "./PermissionsPanel";

const projectRules = vi.hoisted(() => vi.fn());

vi.mock("../permissions/ProjectRulesList", () => ({
  ProjectRulesList: (props: { sessionId: string; t: (key: string) => string }) => {
    projectRules(props);
    return <div data-testid="project-rules-list" data-session-id={props.sessionId} />;
  },
}));

const t = (key: string) => key;

function panel(extra: Partial<Parameters<typeof PermissionsPanel>[0]> = {}) {
  return render(
    <PermissionsPanel
      t={t}
      sessionId="session-a"
      workspaceRoot="D:/Projects/alpha"
      {...extra}
    />,
  );
}

const signedCopy = {
  "settings.precheck.title": ["智能预审（实验）", "Smart precheck (experimental)"],
  "settings.precheck.desc": [
    "默认关闭。预审可允许或拒绝调用。当前模型服务可能收到工具名、完整参数、操作对象、影响及近期拒绝摘要。额外调用可能计费。无法判定时由你决定。",
    "Off by default. Prechecks can allow or deny calls. Your provider may receive the tool name, full arguments, target, effects and recent denial summaries. Extra calls may cost money. If undecided, you’ll be asked.",
  ],
  "settings.precheck.scope": [
    "仅处理会要求你批准的调用。计划模式下的计划仍由你决定。近期拒绝摘要会排除你的附注。开关仅在本机全局生效。",
    "Only calls that would require your approval are prechecked. In plan mode, you still decide on plans. Recent denial summaries exclude your note. This is a global setting.",
  ],
  "settings.precheck.timing": ["从下一轮生效，当前轮保持原设置。", "Takes effect next turn. The current turn keeps its settings."],
  "settings.precheck.state.off": ["当前已关闭，普通调用不会经过预审。", "Now off. Ordinary calls are not prechecked."],
  "settings.precheck.state.on": ["当前已开启，需要你批准的调用会先经过预审。", "Now on. Calls that would need your approval are prechecked first."],
  "settings.precheck.saving": ["正在保存…", "Saving…"],
  "settings.precheck.failed": ["保存失败，开关保持原状态。请重试。", "Save failed. The switch keeps its previous state. Try again."],
} as const;

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("PermissionsPanel G-04 项目规则", () => {
  it("无项目会话传空 id，由共用清单显示无项目状态", () => {
    panel({ sessionId: "", workspaceRoot: "" });
    expect(screen.getByTestId("project-rules-list")).toHaveAttribute("data-session-id", "");
    expect(screen.getByRole("heading", { level: 1, name: "settings.section.permissions" })).toBeTruthy();
    expect(screen.getByText("settings.permissions.desc")).toBeTruthy();
    expect(screen.queryByText("g04.rules")).toBeNull();
    expect(screen.queryByText("g04.rulesHint")).toBeNull();
    expect(screen.queryByText("D:/Projects/alpha")).toBeNull();
  });

  it("当前会话与项目根直接传给共用清单，不重复实现加载或撤销", async () => {
    panel();
    await waitFor(() => expect(projectRules).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "session-a",
      t,
    })));
    expect(screen.getByRole("heading", { level: 1, name: "settings.section.permissions" })).toBeTruthy();
    expect(screen.getByText("settings.permissions.desc")).toBeTruthy();
    expect(screen.queryByText("g04.rules")).toBeNull();
    expect(screen.queryByText("g04.rulesHint")).toBeNull();
  });
});

describe("PermissionsPanel G-09a 智能预审设置", () => {
  const loadedSettings: HarnessSettings = {
    profiles: [],
    activeProfileId: "",
    activeModel: "",
    workspaceRoot: "D:/Projects/alpha",
    permissionMode: "ask",
  };

  it.each(["zh-CN", "en-US"] as const)("%s 显示签收稿的开关、同意范围、计费提示和下一轮时机", (locale) => {
    const translate = createT(locale);
    const index = locale === "zh-CN" ? 0 : 1;
    panel({ t: translate, settings: loadedSettings, onPatchSettings: vi.fn() });

    const toggle = screen.getByRole("switch", { name: signedCopy["settings.precheck.title"][index] });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toHaveAttribute("aria-busy", "false");
    expect(toggle).toBeEnabled();
    expect(toggle.className).toContain("duration-(--duration-fast)");
    expect(toggle.className).toContain("motion-reduce:transition-none");
    expect(toggle.querySelector("span")?.className).toContain("ease-(--ease-bounce)");
    for (const key of ["settings.precheck.desc", "settings.precheck.scope", "settings.precheck.timing", "settings.precheck.state.off"] as const) {
      expect(screen.getByText(signedCopy[key][index])).toBeTruthy();
    }
    expect(screen.getByTestId("project-rules-list")).toHaveAttribute("data-session-id", "session-a");
    expect(screen.queryByRole("button", { name: signedCopy["settings.precheck.saving"][index] })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("已加载设置只有字面量 true 开启，缺失、false 和非法值均保持关闭", () => {
    for (const permissionClassifier of [undefined, false, "true", 1, null]) {
      const view = panel({
        t: createT("zh-CN"),
        settings: { ...loadedSettings, permissionClassifier } as HarnessSettings,
        onPatchSettings: vi.fn(),
      });
      expect(screen.getByRole("switch", { name: zhCN["settings.precheck.title"] })).toHaveAttribute("aria-checked", "false");
      expect(screen.getByText(zhCN["settings.precheck.state.off"])).toBeTruthy();
      view.unmount();
    }
    panel({ t: createT("zh-CN"), settings: { ...loadedSettings, permissionClassifier: true }, onPatchSettings: vi.fn() });
    expect(screen.getByRole("switch", { name: zhCN["settings.precheck.title"] })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText(zhCN["settings.precheck.state.on"])).toBeTruthy();
  });

  it("设置尚未加载时禁用开关，不把缺失数据当成关闭状态写入", () => {
    const onPatchSettings = vi.fn();
    panel({ t: createT("en-US"), settings: null, onPatchSettings });
    const toggle = screen.getByRole("switch", { name: enUS["settings.precheck.title"] });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toHaveAttribute("aria-busy", "true");
    expect(toggle).toBeDisabled();
    fireEvent.click(toggle);
    expect(onPatchSettings).not.toHaveBeenCalled();
  });

  it("开启只写现有设置补丁，保存期间锁定并在宿主回读后更新状态", async () => {
    let finish!: () => void;
    const onPatchSettings = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const view = panel({ t: createT("en-US"), settings: loadedSettings, onPatchSettings });
    const toggle = screen.getByRole("switch", { name: enUS["settings.precheck.title"] });
    fireEvent.click(toggle);

    expect(onPatchSettings).toHaveBeenCalledExactlyOnceWith({ permissionClassifier: true });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-busy", "true");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(enUS["settings.precheck.saving"])).toBeTruthy();
    fireEvent.click(toggle);
    expect(onPatchSettings).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    view.rerender(
      <PermissionsPanel
        t={createT("en-US")}
        sessionId="session-a"
        workspaceRoot="D:/Projects/alpha"
        settings={{ ...loadedSettings, permissionClassifier: true }}
        onPatchSettings={onPatchSettings}
      />,
    );
    expect(screen.getByRole("switch", { name: enUS["settings.precheck.title"] })).toBeEnabled();
    expect(screen.getByRole("switch", { name: enUS["settings.precheck.title"] })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText(enUS["settings.precheck.saving"])).toBeNull();
    expect(screen.getByText(enUS["settings.precheck.state.on"])).toBeTruthy();
  });

  it("关闭写回 false，不乐观切换，也不替代当前待审批请求", async () => {
    const onPatchSettings = vi.fn(async () => {});
    panel({ t: createT("zh-CN"), settings: { ...loadedSettings, permissionClassifier: true }, onPatchSettings });
    const toggle = screen.getByRole("switch", { name: zhCN["settings.precheck.title"] });
    await act(async () => fireEvent.click(toggle));
    expect(onPatchSettings).toHaveBeenCalledExactlyOnceWith({ permissionClassifier: false });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText(zhCN["settings.precheck.timing"])).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看下一轮示例" })).toBeNull();
    expect(screen.queryByRole("button", { name: "打开示例" })).toBeNull();
  });

  it("写入失败保持原状态并允许重试，错误文案不泄露底层异常", async () => {
    const onPatchSettings = vi.fn()
      .mockRejectedValueOnce(new Error("raw-secret-error: credential must not reach the UI"))
      .mockResolvedValueOnce(undefined);
    panel({ t: createT("en-US"), settings: loadedSettings, onPatchSettings });
    const toggle = screen.getByRole("switch", { name: enUS["settings.precheck.title"] });

    await act(async () => fireEvent.click(toggle));
    expect(screen.getByRole("alert")).toHaveTextContent(enUS["settings.precheck.failed"]);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toBeEnabled();
    expect(screen.queryByText(enUS["settings.precheck.saving"])).toBeNull();
    expect(screen.queryByText(/raw-secret-error|credential/)).toBeNull();

    await act(async () => fireEvent.click(toggle));
    expect(onPatchSettings).toHaveBeenNthCalledWith(2, { permissionClassifier: true });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(toggle).toBeEnabled();
  });

  it("设置卡复用语义 token、720px 内容宽度和现有 G04 清单", () => {
    panel({ t: createT("zh-CN"), settings: loadedSettings, onPatchSettings: vi.fn() });
    const title = screen.getByText(zhCN["settings.precheck.title"]);
    const section = title.closest("section");
    expect(section).toBeTruthy();
    expect(section?.className).toContain("space-y-6");
    expect(section?.className).not.toMatch(/#[0-9a-f]{3,8}|duration-\d+|ease-\[/i);
    const card = title.parentElement?.parentElement?.parentElement;
    expect(card?.className).toContain("rounded-(--radius-pop)");
    expect(card?.className).toContain("border-(--color-border)");
    expect(card?.className).toContain("bg-(--color-raised)");
    expect(title.closest(".max-w-\\[720px\\]")).toBeTruthy();
    expect(screen.getByTestId("project-rules-list")).toBeTruthy();
    expect(screen.getByText(zhCN["settings.permissions.desc"])).toBeTruthy();
  });
});
