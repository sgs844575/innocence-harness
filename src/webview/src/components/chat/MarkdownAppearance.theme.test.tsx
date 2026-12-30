// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// B5 主题订阅独立验收 + F-D1-1 回归钉：生产时序为 index.html 静态 <html class="dark">
// → 模块加载时 isDark=true → 浅色用户启动时移除 .dark（无订阅者）→ 首个 MarkdownView
// 的首帧必须读取当前 DOM（浅色），不得沿用模块缓存的陈旧暗色，更不得把浅色插件存进
// 暗色缓存键造成污染。用 mock 的 createMermaidPlugin（返回创建时 <html> 是否含 .dark）
// 与 Streamdown 桩，按「加载暗 → 无订阅移除 → 首挂载 → 加暗 → 再移除」严格断言。
// 模块级缓存跨用例存活，故每用例 resetModules 重新加载（同 MarkdownResources.test.tsx）。

interface Display {
  children: string;
  mode: string;
  plugins: { code: object; mermaid: { dark: boolean } };
}
const draw = vi.hoisted(() => vi.fn((props: Display) => props.children));
const highlight = vi.hoisted(() => vi.fn((light: string, dark: string) => ({ light, dark })));
const diagram = vi.hoisted(() => vi.fn(() => ({ dark: document.documentElement.classList.contains("dark") })));
vi.mock("streamdown", () => ({ Streamdown: draw }));
vi.mock("../../lib/shikiPlugin", () => ({ createShikiCodePlugin: highlight }));
vi.mock("../../lib/mermaidPlugin", () => ({ createMermaidPlugin: diagram }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  document.documentElement.classList.remove("dark");
});
afterEach(() => {
  cleanup();
  document.documentElement.classList.remove("dark");
  vi.restoreAllMocks();
});

const code = { light: "day", dark: "night", lineNumbers: true };

it("模块加载暗、无订阅期间切浅后首帧即浅色，明暗往返不污染缓存（F-D1-1）", async () => {
  // 模块加载时根为暗色（同 index.html 静态 class="dark"）。
  document.documentElement.classList.add("dark");
  const { MarkdownView: CurrentMarkdownView } = await import("./MarkdownView");
  // 浅色用户启动：首段挂载前移除 .dark，且没有任何订阅者。
  document.documentElement.classList.remove("dark");
  const view = render(<CurrentMarkdownView source="body" code={code} />);
  const mermaidThemes = () => draw.mock.calls.map(([item]) => item.plugins.mermaid.dark);
  // 首帧必须读取当前 DOM（浅色），不得沿用模块加载时的陈旧暗色。
  expect(mermaidThemes()).toEqual([false]);
  // 切到深色：图表主题更新为暗。
  await act(async () => { document.documentElement.classList.add("dark"); });
  expect(mermaidThemes().at(-1)).toBe(true);
  // 再切回浅色：必须恢复浅色（缓存未被污染）。
  await act(async () => { document.documentElement.classList.remove("dark"); });
  expect(mermaidThemes().at(-1)).toBe(false);
  view.unmount();
});

it("亮暗往返复用代码插件、换主题对才重建，卸载释放观察者后再挂载同步当前主题", async () => {
  const watch = vi.spyOn(MutationObserver.prototype, "observe");
  const stop = vi.spyOn(MutationObserver.prototype, "disconnect");
  const { MarkdownView: CurrentMarkdownView } = await import("./MarkdownView");
  const view = render(<CurrentMarkdownView source="hello" code={code} />);
  const lastPlugins = () => draw.mock.calls.at(-1)![0].plugins;
  expect(lastPlugins().mermaid.dark).toBe(false);
  const lightCode = lastPlugins().code;
  expect(highlight).toHaveBeenCalledTimes(1);
  expect(watch.mock.calls.filter(([root]) => root === document.documentElement)).toHaveLength(1);

  // 亮→暗：图表主题更新；代码主题对不变 → 同一 code 插件引用。
  await act(async () => { document.documentElement.classList.add("dark"); });
  expect(lastPlugins().mermaid.dark).toBe(true);
  expect(lastPlugins().code).toBe(lightCode);
  // 暗→亮往返：再次更新图表主题，代码插件仍复用。
  await act(async () => { document.documentElement.classList.remove("dark"); });
  expect(lastPlugins().mermaid.dark).toBe(false);
  expect(lastPlugins().code).toBe(lightCode);
  expect(highlight).toHaveBeenCalledTimes(1);
  expect(diagram).toHaveBeenCalledTimes(2);

  // 更换代码主题对才重建高亮插件。
  view.rerender(<CurrentMarkdownView source="hello" code={{ ...code, dark: "other-night" }} />);
  expect(highlight).toHaveBeenCalledTimes(2);
  expect(highlight).toHaveBeenLastCalledWith("day", "other-night");

  // 最后一个订阅者卸载 → 观察者释放。
  const observer = watch.mock.contexts[0];
  view.unmount();
  expect(stop.mock.contexts).toContain(observer);

  // 无订阅期间根类切到暗色，再挂载必须同步暗色（不沿用卸载前的亮色）。
  document.documentElement.classList.add("dark");
  const again = render(<CurrentMarkdownView source="hello" code={code} />);
  expect(draw.mock.calls.at(-1)![0].plugins.mermaid.dark).toBe(true);
  again.unmount();
});