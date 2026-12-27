// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PermissionPrecheck } from "../../../../shared/ipc";
import { createT, enUS, zhCN } from "../../lib/i18n";
import { PrecheckDisplay } from "./PrecheckDisplay";

const copy = {
  allowed: { zh: "智能预审 · 自动允许", en: "Smart precheck · Auto-allowed" },
  cached: { zh: "复用预审 · 自动允许", en: "Cached precheck · Auto-allowed" },
  denied: { zh: "智能预审 · 自动拒绝", en: "Smart precheck · Auto-denied" },
  fallback: { zh: "智能预审 · 等待你决定", en: "Smart precheck · Awaiting your decision" },
  noVerdict: { zh: "智能预审 · 无判定", en: "Smart precheck · No verdict" },
  timeout: { zh: "智能预审 · 超时回落", en: "Smart precheck · Timed out" },
  error: { zh: "智能预审 · 失败回落", en: "Smart precheck · Failed" },
  escalated: { zh: "预审无法判定", en: "No verdict" },
  timeoutBadge: { zh: "预审超时", en: "Timed out" },
  errorBadge: { zh: "预审不可用", en: "Precheck unavailable" },
  reason: { zh: "预审理由", en: "Precheck reason" },
  manualReason: { zh: "转人工原因", en: "Reason for manual review" },
  autoDenied: { zh: "已自动拒绝，此调用不会执行", en: "Auto-denied; this call will not run" },
  awaiting: { zh: "等待你决定", en: "Awaiting your decision" },
  yourDecision: { zh: "你的决定", en: "Your decision" },
} as const;

const allowReason = "只读读取当前会话状态文件，不会修改磁盘。";
const cachedReason = "修改设置文件属于本次任务范围，改动可逆。";
const denyReason = "删除整个构建输出目录，不符合你本次只读取和修复登录逻辑的请求。";
const askReason = "这次写入会修改登录表单的提交逻辑，预审无法确认它是否在你本次要求的改动范围内。";

afterEach(cleanup);

function precheckCard(element: Element | null): HTMLElement {
  expect(element, "缺少签收稿的逐调用预审卡").toBeTruthy();
  return element as HTMLElement;
}

function expectTokenCard(card: HTMLElement, tone: "ok" | "err" | "warn" | undefined): void {
  expect(card.className).toContain("bg-(--color-raised)");
  expect(card.className).toContain("rounded-(--radius-pop)");
  expect(card.className).toContain("border-(--color-border)");
  expect(card.className).toContain("p-(--space-3)");
  if (tone) {
    expect(card).toHaveAttribute("data-tone", tone);
    expect(card.className).toContain(`color-tool-${tone === "ok" ? "ok" : tone === "err" ? "err" : "warn"}`);
  }
  expect(card.className).not.toMatch(/#[0-9a-f]{3,8}|duration-\d+|ease-\[|animate-pulse/i);
}

describe("PrecheckDisplay G-09a 签收版逐调用预审", () => {
  it("自动允许显示预审理由与真实工具目标，不伪造人工决定或缓存", () => {
    const view = render(
      <PrecheckDisplay
        t={createT("zh-CN")}
        precheck={{ decision: "allow", reason: allowReason }}
        toolName="Read"
        target="src/webview/src/state/sessionStore.ts"
      />,
    );
    const card = precheckCard(view.container.querySelector("[data-precheck-state]"));
    expect(card).toHaveAttribute("data-precheck-state", "allow");
    expectTokenCard(card, "ok");
    expect(card).toHaveTextContent(copy.allowed.zh);
    expect(card).toHaveTextContent(`${copy.reason.zh} · ${allowReason}`);
    expect(card).toHaveTextContent("Read");
    expect(card).toHaveTextContent("src/webview/src/state/sessionStore.ts");
    expect(card).not.toHaveTextContent(copy.cached.zh);
    expect(card).not.toHaveTextContent(copy.yourDecision.zh);
    expect(card.querySelector("button, a, textarea, input")).toBeNull();
  });

  it.each(["allow", "deny"] as const)("缓存 %s 显示复用标记与原判定理由，不捏造时间或拒绝摘要徽标", (decision) => {
    const view = render(
      <PrecheckDisplay
        t={createT("en-US")}
        precheck={{ decision, reason: cachedReason, cached: true }}
        toolName="Edit"
        target="src/webview/src/state/settings.ts"
      />,
    );
    const card = precheckCard(view.container.querySelector("[data-precheck-state]"));
    expect(card).toHaveAttribute("data-precheck-state", decision);
    expect(card).toHaveAttribute("data-precheck-cached", "true");
    expectTokenCard(card, decision === "allow" ? "ok" : "err");
    expect(card).toHaveTextContent(decision === "allow" ? copy.cached.en : "Cached precheck · Auto-denied");
    expect(card).toHaveTextContent(cachedReason);
    expect(card).not.toHaveTextContent(/time|timestamp|recent denial|reference/i);
  });

  it("默认展示不伪造待人工状态，只有显式 pending 才显示等待你决定", () => {
    const precheck: PermissionPrecheck = { decision: "ask", fallback: "undecided", reason: askReason };
    const settled = render(<PrecheckDisplay t={createT("zh-CN")} precheck={precheck} toolName="Edit" target="LoginForm.tsx" />);
    expect(settled.container).not.toHaveTextContent("预审没有给出放行或拒绝");
    expect(settled.container).not.toHaveTextContent("下面的「你的决定」");
    settled.rerender(<PrecheckDisplay t={createT("zh-CN")} precheck={precheck} toolName="Edit" target="LoginForm.tsx" pending />);
    expect(settled.container).toHaveTextContent("预审没有给出放行或拒绝");
    expect(settled.container).toHaveTextContent(copy.awaiting.zh);
    expect(settled.container).toHaveTextContent("下面的「你的决定」");
  });

  it("自动拒绝单独显示不会执行，不提供覆盖预审的假装操作", () => {
    const view = render(
      <PrecheckDisplay
        t={createT("zh-CN")}
        precheck={{ decision: "deny", reason: denyReason }}
        toolName="Bash"
        target="rm -rf build/dist"
      />,
    );
    const card = precheckCard(view.container.querySelector("[data-precheck-state]"));
    expect(card).toHaveAttribute("data-precheck-state", "deny");
    expectTokenCard(card, "err");
    expect(card).toHaveTextContent(copy.denied.zh);
    expect(card).toHaveTextContent(`${copy.reason.zh} · ${denyReason}`);
    expect(card).toHaveTextContent(copy.autoDenied.zh);
    expect(card).not.toHaveTextContent(copy.yourDecision.zh);
    expect(card.querySelector("button, a, textarea, input")).toBeNull();
  });

  it.each(["undecided", "timeout", "error"] as const)("%s 回落显示真实转人工原因，不编造理由、时间或原始错误", (fallback) => {
    const reason = fallback === "undecided" ? askReason : fallback === "timeout" ? "预审在 20 秒内没有返回结果。" : "当前模型服务没有返回可解析的响应。";
    const view = render(
      <PrecheckDisplay
        t={createT("zh-CN")}
        precheck={{ decision: "ask", fallback, reason }}
        toolName="Edit"
        target="src/webview/src/components/LoginForm.tsx"
      />,
    );
    const card = precheckCard(view.container.querySelector("[data-precheck-state]"));
    expect(card).toHaveAttribute("data-precheck-state", "ask");
    expect(card).toHaveAttribute("data-precheck-fallback", fallback);
    expectTokenCard(card, "warn");
    expect(card).toHaveTextContent(fallback === "undecided" ? copy.noVerdict.zh : fallback === "timeout" ? copy.timeout.zh : copy.error.zh);
    expect(card).toHaveTextContent(fallback === "undecided" ? copy.escalated.zh : fallback === "timeout" ? copy.timeoutBadge.zh : copy.errorBadge.zh);
    expect(card).toHaveTextContent(`${fallback === "undecided" ? copy.reason.zh : copy.manualReason.zh} · ${reason}`);
    expect(card).not.toHaveTextContent(/stack|raw-secret|credential/i);
    expect(card.querySelector("button, a, textarea, input")).toBeNull();
  });

  it("缺少回落理由时不从 fallback 枚举猜测原始错误，只显示签收标签", () => {
    const precheck: PermissionPrecheck = { decision: "ask", fallback: "error" };
    const view = render(<PrecheckDisplay t={createT("en-US")} precheck={precheck} toolName="Write" target="release-notes.md" />);
    const card = precheckCard(view.container.querySelector("[data-precheck-state]"));
    expect(card).toHaveTextContent(copy.error.en);
    expect(card).toHaveTextContent(copy.errorBadge.en);
    expect(card).not.toHaveTextContent(copy.reason.en);
    expect(card).not.toHaveTextContent(copy.manualReason.en);
    expect(card).not.toHaveTextContent(/provider|returned|unparseable|undefined/i);
  });

  it("自动允许缺少理由时不编造理由，也不从缓存标记推断拒绝", () => {
    const view = render(
      <PrecheckDisplay
        t={createT("en-US")}
        precheck={{ decision: "allow", reason: "" }}
        toolName="Read"
        target="docs/guide.md"
      />,
    );
    const card = precheckCard(view.container.querySelector("[data-precheck-state]"));
    expect(card).toHaveTextContent(copy.allowed.en);
    expect(card).not.toHaveTextContent(copy.reason.en);
    expect(card).not.toHaveTextContent("undefined");
    expect(card).not.toHaveTextContent(copy.denied.en);
  });

  it("中文与英文都使用签收标签，原因原文不改写", () => {
    const view = render(
      <PrecheckDisplay
        t={createT("zh-CN")}
        precheck={{ decision: "ask", fallback: "timeout", reason: "供应商返回超时，未提供更多细节。" }}
        toolName="Bash"
        target="npm run build"
      />,
    );
    expect(view.container).toHaveTextContent(copy.timeout.zh);
    expect(view.container).toHaveTextContent("供应商返回超时，未提供更多细节。");
    view.rerender(
      <PrecheckDisplay
        t={createT("en-US")}
        precheck={{ decision: "ask", fallback: "timeout", reason: "供应商返回超时，未提供更多细节。" }}
        toolName="Bash"
        target="npm run build"
      />,
    );
    expect(view.container).toHaveTextContent(copy.timeout.en);
    expect(view.container).toHaveTextContent("供应商返回超时，未提供更多细节。");
    expect(view.container).not.toHaveTextContent(copy.timeout.zh);
  });

  it("没有预审数据时完全隐藏，不把 G04 回执改写成预审", () => {
    const view = render(<PrecheckDisplay t={createT("zh-CN")} toolName="Read" target="docs/guide.md" />);
    expect(view.container).toBeEmptyDOMElement();
  });

  it("非法运行时数据不渲染，也不把缺理由的拒绝当成允许", () => {
    for (const precheck of [null, "allow", { decision: "allow" }, { decision: "ask", fallback: "unknown" }]) {
      const view = render(<PrecheckDisplay t={createT("zh-CN")} precheck={precheck as PermissionPrecheck} toolName="Read" target="docs/guide.md" />);
      expect(view.container).toBeEmptyDOMElement();
      view.unmount();
    }
  });

  it("签收卡片只有 token 样式，两个主题由根 token 切换而不硬编码颜色", () => {
    const view = render(
      <PrecheckDisplay
        t={createT("zh-CN")}
        precheck={{ decision: "allow", reason: allowReason }}
        toolName="Read"
        target="docs/guide.md"
      />,
    );
    const card = precheckCard(view.container.querySelector("[data-precheck-state]"));
    expectTokenCard(card, "ok");
    expect(zhCN["chat.precheck.allowed"]).toBe(copy.allowed.zh);
    expect(enUS["chat.precheck.allowed"]).toBe(copy.allowed.en);
    expect(card.className).not.toMatch(/dark:|light:/);
  });
});
