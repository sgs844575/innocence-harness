// @vitest-environment jsdom
// QA 独立验证（G-17）：D-5/D-7 面板层对称范围门禁——已安装分组只含当前
// 范围的可管理行，另一范围的受管行落到「其他来源」只读展示；
// 顶部总数 = 范围总数（T-5/N-19 签收：不随搜索词变化），已安装计数与
// 其他来源计数为筛选后行数；写 IPC 只发当前 target + managedId。
// 补齐开发者范围用例未覆盖的分组/计数/双向切换。
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { SkillsPanel, type SkillsApi } from "./SkillsPanel";
import { createT } from "../../lib/i18n";
afterEach(cleanup);

const project: SkillValidationRow = { id: "project:review/SKILL.md", managedId: "review", name: "review", description: "Project review", source: "project", file: "review/SKILL.md", enabled: true, loadable: true, diagnostics: [], state: "active" };
const user: SkillValidationRow = { id: "user:notes/SKILL.md", managedId: "notes", name: "notes", description: "User notes", source: "user", file: "notes/SKILL.md", enabled: true, loadable: true, diagnostics: [], state: "active" };
const fileRow: SkillValidationRow = { id: "file:single.md", name: "single", description: "Single file", source: "file", file: "single.md", enabled: true, loadable: true, diagnostics: [], state: "active" };
const api = (rows: SkillValidationRow[]): SkillsApi => ({
  subagentWorkspaces: vi.fn(async () => [{ root: "/project", name: "Project" }]),
  skillSettingsValidate: vi.fn(async () => ({ rows })),
  skillSettingsList: vi.fn(async () => []), skillSettingsEnable: vi.fn(async () => {}), skillSettingsRemove: vi.fn(async () => {}),
  skillSettingsDiscover: vi.fn(async () => []), skillSettingsImport: vi.fn(async () => {}), skillSettingsPlugins: vi.fn(async () => []),
});
const zh = (key: string) => createT("zh-CN")(key);
// H-5 将分组标题从「其他可用技能」改为签收文案「其他来源」；两者都接受，
// 本套件钉的是范围分组与计数行为，不是标题措辞（措辞由 design 钉负责）。
const providedSection = (): HTMLElement =>
  screen.queryByRole("region", { name: "其他来源" }) ?? screen.getByRole("region", { name: "其他可用技能" });
const providedHeading = (scope: HTMLElement): HTMLElement =>
  within(scope).queryByRole("heading", { name: /^其他来源/ }) ?? within(scope).getByRole("heading", { name: /^其他可用技能/ });
const countIn = (heading: HTMLElement): string => heading.querySelector("span")!.textContent!;
const selectScope = async (name: "Project" | "用户") => {
  fireEvent.click(screen.getByRole("button", { name: "技能范围" }));
  fireEvent.click(await screen.findByRole("button", { name }));
};

it("D-5/D-7 user scope: only user rows are installed; the project row is read-only under other sources with consistent counts", async () => {
  const bridge = api([project, user, fileRow]);
  render(<SkillsPanel api={bridge} t={zh} />);
  await screen.findByText("notes");
  const installedList = screen.getByRole("list", { name: "已安装" });
  expect(within(installedList).getAllByTestId("skill-validation-row")).toHaveLength(1);
  expect(installedList.textContent).toContain("notes");
  expect(within(installedList).getByRole("switch", { name: "停用 notes" })).toBeTruthy();
  // 项目行在用户范围只读，归入其他来源。
  const provided = providedSection();
  expect(provided.textContent).toContain("review");
  expect(provided.textContent).toContain("single");
  expect(within(provided).queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("button", { name: "删除 review" })).toBeNull();
  // 计数：顶部总数 = 可见行数；已安装 = 1；其他来源 = 2。
  expect(countIn(screen.getByRole("heading", { name: /^已安装/ }))).toBe("1");
  expect(countIn(providedHeading(provided))).toBe("2");
  const tally = screen.getByText("技能", { selector: "span.border-l" });
  expect(tally.querySelector("span")!.textContent).toBe("3");
  expect(bridge.skillSettingsEnable).not.toHaveBeenCalled();
});

it("D-5/D-7 project scope: only project rows are installed; the user row is read-only under other sources and writes carry the project target", async () => {
  const bridge = api([project, user, fileRow]);
  render(<SkillsPanel api={bridge} t={zh} />);
  await screen.findByText("notes");
  await selectScope("Project");
  await waitFor(() => expect(bridge.skillSettingsValidate).toHaveBeenLastCalledWith("/project"));
  const installedList = screen.getByRole("list", { name: "已安装" });
  expect(within(installedList).getAllByTestId("skill-validation-row")).toHaveLength(1);
  expect(installedList.textContent).toContain("review");
  const provided = providedSection();
  expect(provided.textContent).toContain("notes");
  expect(within(provided).queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("button", { name: "删除 notes" })).toBeNull();
  expect(countIn(screen.getByRole("heading", { name: /^已安装/ }))).toBe("1");
  expect(countIn(providedHeading(provided))).toBe("2");
  fireEvent.click(within(installedList).getByRole("switch", { name: "停用 review" }));
  await waitFor(() => expect(bridge.skillSettingsEnable).toHaveBeenCalledWith("/project", "review", false));
});

it("D-7/N-19 group counts follow the search filter while the top tally keeps the scope total", async () => {
  const bridge = api([project, user, fileRow]);
  render(<SkillsPanel api={bridge} t={zh} />);
  await screen.findByText("notes");
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索技能…" }), { target: { value: "notes" } });
  await waitFor(() => expect(screen.queryByText("review")).toBeNull());
  expect(countIn(screen.getByRole("heading", { name: /^已安装/ }))).toBe("1");
  expect(screen.queryByRole("region", { name: "其他来源" }) ?? screen.queryByRole("region", { name: "其他可用技能" })).toBeNull();
  // T-5 签收行为（m3-skill-import-v1.html:1090）：顶部总数 = 范围总数
  // all.length，不随搜索词变化；分组计数仍为筛选后。搜索命中 1 行时
  // 总数仍为 3——若产品退回 visible.length（筛选计数 1），此断言即失败。
  const tally = screen.getByText("技能", { selector: "span.border-l" });
  expect(tally.querySelector("span")!.textContent).toBe("3");
});
