// @vitest-environment jsdom
// QA 独立验证（G-17）：设计复核 H-5/H-6/M-7 的技能页行为钉。
// H-5：其他来源分组标题用签收文案「其他来源 / Other sources」。
// H-6：加载中有可见反馈；读取失败提供「重试」；无匹配提供「清空搜索」。
// M-7：插件贡献列表与其他来源一样每页 10 项分页，不再无界增长。
// 全部经真实 SkillsPanel + 生产 createT 渲染。
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { SkillsPanel, type SkillsApi } from "./SkillsPanel";
import { createT } from "../../lib/i18n";
afterEach(cleanup);

const base: SkillValidationRow = { id: "user:review/SKILL.md", managedId: "review", name: "review", description: "Review changes", source: "user", file: "review/SKILL.md", enabled: true, loadable: true, diagnostics: [], state: "active" };
const fileRow = (index: number): SkillValidationRow => ({ id: `file:single-${index}.md`, name: `single-${index}`, description: "Single file", source: "file", file: `single-${index}.md`, enabled: true, loadable: true, diagnostics: [], state: "active" });
const pluginRow = (index: number): SkillValidationRow => ({ id: `plugin:guide-tools:contrib-${index}/SKILL.md`, name: `contrib-${index}`, description: "Contribution", source: "plugin", pluginId: "guide-tools", file: `contrib-${index}/SKILL.md`, enabled: true, loadable: true, diagnostics: [], state: "active" });
function api(rows: SkillValidationRow[] = [base]): SkillsApi {
  return {
    subagentWorkspaces: vi.fn(async () => [{ root: "/project", name: "Project" }]),
    skillSettingsValidate: vi.fn(async () => ({ rows })),
    skillSettingsList: vi.fn(async () => []), skillSettingsEnable: vi.fn(async () => {}), skillSettingsRemove: vi.fn(async () => {}),
    skillSettingsDiscover: vi.fn(async () => []), skillSettingsImport: vi.fn(async () => {}), skillSettingsPlugins: vi.fn(async () => []),
  };
}
const zh = (key: string) => createT("zh-CN")(key);
const contributionSection = (): HTMLElement => screen.getByTestId("skills-plugin-groups");

it("H-5 names the other-sources group with the signed-off copy in both locales", async () => {
  const { unmount } = render(<SkillsPanel api={api([base, fileRow(0)])} t={zh} />);
  await screen.findByText("single-0");
  expect(screen.getByRole("region", { name: "其他来源" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "其他可用技能" })).toBeNull();
  unmount(); cleanup();
  render(<SkillsPanel api={api([base, fileRow(0)])} t={(key) => createT("en-US")(key)} />);
  await screen.findByText("single-0");
  expect(screen.getByRole("region", { name: "Other sources" })).toBeTruthy();
});

it("H-6 shows visible loading feedback while the report is being read", async () => {
  const bridge = api();
  let release!: (report: { rows: SkillValidationRow[] }) => void;
  vi.mocked(bridge.skillSettingsValidate).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  render(<SkillsPanel api={bridge} t={zh} />);
  // 读取期间必须有可见的加载反馈，不能只有 aria-busy。
  const feedback = await screen.findByText(/正在读取|读取中|处理中|Loading|Working/);
  expect(feedback).toBeTruthy();
  release({ rows: [base] });
  await screen.findByText("review");
  await waitFor(() => expect(screen.queryByText(/正在读取|读取中|处理中|Loading|Working/)).toBeNull());
});

it("H-6 offers a retry action on read failure and recovers through it", async () => {
  const bridge = api();
  vi.mocked(bridge.skillSettingsValidate).mockRejectedValueOnce(new Error("raw read failure"));
  render(<SkillsPanel api={bridge} t={zh} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法读取，请稍后重试。");
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("review");
  expect(bridge.skillSettingsValidate).toHaveBeenCalledTimes(2);
});

it("H-6 offers a clear-search action on no match and restores the rows through it", async () => {
  render(<SkillsPanel api={api([base])} t={zh} />);
  await screen.findByText("review");
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索技能…" }), { target: { value: "absent" } });
  const clear = await screen.findByRole("button", { name: "清空搜索" });
  fireEvent.click(clear);
  await screen.findByText("review");
  expect(screen.getByRole("searchbox", { name: "搜索技能…" })).toHaveValue("");
});

it("M-7 paginates plugin contributions at 10 per page like other sources", async () => {
  const rows = [base, ...Array.from({ length: 23 }, (_, index) => pluginRow(index))];
  render(<SkillsPanel api={api(rows)} t={zh} />);
  await screen.findByText("contrib-0");
  const section = contributionSection();
  expect(within(section).getAllByTestId("skill-validation-row")).toHaveLength(10);
  expect(within(section).queryByText("contrib-10")).toBeNull();
  const next = within(section).getByRole("button", { name: "下一页" });
  fireEvent.click(next);
  expect(within(section).getAllByTestId("skill-validation-row")).toHaveLength(10);
  expect(within(section).queryByText("contrib-0")).toBeNull();
  fireEvent.click(within(section).getByRole("button", { name: "下一页" }));
  expect(within(section).getAllByTestId("skill-validation-row")).toHaveLength(3);
  expect(within(section).getByRole("button", { name: "下一页" })).toBeDisabled();
});
