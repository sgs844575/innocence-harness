// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { SkillsPanel, type SkillsApi } from "./SkillsPanel";
import { createT } from "../../lib/i18n";
const zh = (key: string) => createT("zh-CN")(key);
afterEach(cleanup);
const base: SkillValidationRow = { id: "project:.innocence/skills/review/SKILL.md", managedId: "review", name: "review", description: "Review changes", source: "project", file: ".innocence/skills/review/SKILL.md", enabled: true, loadable: true, diagnostics: [], state: "active" };
const api = (rows: SkillValidationRow[] = [base]): SkillsApi => ({
  subagentWorkspaces: vi.fn(async () => [{ root: "/project", name: "Project" }]),
  skillSettingsValidate: vi.fn(async () => ({ rows })),
  skillSettingsList: vi.fn(async () => []), skillSettingsEnable: vi.fn(async () => {}), skillSettingsRemove: vi.fn(async () => {}),
  skillSettingsDiscover: vi.fn(async () => []), skillSettingsImport: vi.fn(async () => {}), skillSettingsPlugins: vi.fn(async () => []),
});
const row = (id: string, name: string): HTMLButtonElement => screen.getAllByRole("button", { name: new RegExp(`校验详情 · ${name}`) }).find((button) => button.closest("[data-skill-id]")?.getAttribute("data-skill-id") === id) as HTMLButtonElement;
it("renders independent project and user rows, keeping only the registered copy active", async () => {
  const bridge = api([{ ...base, source: "user", id: "user:.innocence/skills/review/SKILL.md", managedId: "review", file: "skills/review/SKILL.md" }, { ...base, source: "user", id: "user:.innocence/skills/other/SKILL.md", managedId: "other", name: "other", file: "skills/other/SKILL.md", state: "shadowed", shadowedBy: "user:.innocence/skills/review/SKILL.md" }]);
  render(<SkillsPanel api={bridge} t={zh} />);
  await screen.findAllByText("review");
  const items = screen.getAllByTestId("skill-validation-row");
  expect(items).toHaveLength(2);
  expect(items[0].getAttribute("data-state")).toBe("active");
  expect(items[1].getAttribute("data-state")).toBe("shadowed");
  expect(items[1].textContent).toContain("用户");
  expect(screen.getAllByRole("switch", { name: /review|other/ })).toHaveLength(2);
});
it("groups rows by the selected scope and counts only listed rows", async () => {
  const project: SkillValidationRow = { ...base, id: "project:review", name: "review" };
  const user: SkillValidationRow = { ...base, id: "user:review", managedId: "review", source: "user", name: "review", file: "skills/review/SKILL.md" };
  const plugin: SkillValidationRow = { ...base, id: "plugin:docs:doc-check", managedId: undefined, source: "plugin", pluginId: "docs", name: "doc-check" };
  const file: SkillValidationRow = { ...base, id: "file:skills/single.md", managedId: undefined, source: "file", name: "single", file: "skills/single.md" };
  const bridge = api([project, user, plugin, file]);
  const { rerender } = render(<SkillsPanel api={bridge} t={zh} />);
  await screen.findAllByText("review");
  const installedList = () => screen.getByRole("list", { name: "已安装" });
  const providedList = () => screen.getByRole("region", { name: "其他来源" }).querySelector("ul")!;
  expect(installedList().querySelectorAll("li")).toHaveLength(1);
  expect(installedList().textContent).toContain("用户");
  expect(screen.getByRole("heading", { name: "已安装 1" })).toBeTruthy();
  expect(screen.getAllByText("技能")[1].parentElement?.textContent).toContain("4");
  expect(providedList().textContent).toContain("项目");
  expect(providedList().textContent).toContain("单文件");
  expect(installedList().querySelectorAll("[role=switch]")).toHaveLength(1);
  expect(providedList().querySelectorAll("[role=switch]")).toHaveLength(0);
  expect(screen.getByRole("switch", { name: "停用 review" })).toBeTruthy();
  expect(screen.queryByRole("switch", { name: /doc-check/ })).toBeNull();
  rerender(<SkillsPanel api={api([project, user, plugin, file])} t={zh} />);
  fireEvent.click(screen.getByRole("button", { name: "技能范围" }));
  fireEvent.click(await screen.findByRole("button", { name: "Project" }));
  await waitFor(() => expect(screen.getByRole("heading", { name: "已安装 1" })).toBeTruthy());
  expect(installedList().textContent).toContain("项目");
  expect(providedList().textContent).toContain("用户");
  expect(screen.getByRole("switch", { name: "停用 review" })).toBeTruthy();
  expect(screen.getAllByText("技能")[1].parentElement?.textContent).toContain("4");
});
it.each([
  ["zh-CN", "已安装", "其他来源", "删除"],
  ["en-US", "Installed", "Other sources", "Delete"],
] as const)("keeps actions on managed rows in the selected scope and other-sources rows read-only in %s", async (lang, installedLabel, otherLabel, deleteLabel) => {
  const project: SkillValidationRow = { ...base, source: "user", id: "user:review", file: "review/SKILL.md" };
  const plugin: SkillValidationRow = { ...base, id: "plugin:docs:doc-check", managedId: undefined, source: "plugin", pluginId: "docs", name: "doc-check" };
  const file: SkillValidationRow = { ...base, id: "file:skills/single.md", managedId: undefined, source: "file", name: "single" };
  render(<SkillsPanel api={api([project, plugin, file])} t={createT(lang)} />);
  await screen.findAllByText("doc-check");
  const installedList = screen.getByRole("list", { name: installedLabel });
  expect(installedList.querySelectorAll("[role=switch]")).toHaveLength(1);
  expect(installedList.querySelector(`button[aria-label^='${deleteLabel}']`)).toBeTruthy();
  for (const list of [screen.getByRole("region", { name: otherLabel }), screen.getByTestId("skills-plugin-groups")]) {
    expect(list.querySelectorAll("[role=switch]")).toHaveLength(0);
    expect(list.querySelector(`button[aria-label^='${deleteLabel}']`)).toBeNull();
  }
});

it("uses the row identity glyph and keeps controls in a 28px hit area", async () => {
  const project: SkillValidationRow = { ...base, id: "project:review", source: "project" };
  const bridge = api([project]);
  const { rerender } = render(<SkillsPanel api={bridge} t={zh} />);
  await screen.findByText("review");
  expect(screen.queryByRole("switch")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "技能范围" }));
  fireEvent.click(await screen.findByRole("button", { name: "Project" }));
  await screen.findByRole("switch", { name: "停用 review" });
  const item = screen.getByTestId("skill-validation-row");
  expect(item.querySelector(".row-icon svg")?.classList.contains("lucide-folder")).toBe(true);
  expect(item.querySelector(".row-record svg")?.classList.contains("lucide-wand-sparkles")).toBe(true);
  const toggleHitArea = item.querySelector("[role=switch]")?.parentElement;
  expect(toggleHitArea?.classList.contains("h-7")).toBe(true);
  expect(toggleHitArea?.classList.contains("w-9")).toBe(true);
  expect(item.querySelector("button[aria-label='删除 review']")?.classList.contains("size-7")).toBe(true);
  const plugin: SkillValidationRow = { ...base, id: "plugin:docs:doc-check", managedId: undefined, source: "plugin", pluginId: "docs", name: "doc-check" };
  const command: SkillValidationRow = { ...base, id: "command:release.md", managedId: undefined, source: "command", name: "release" };
  rerender(<SkillsPanel api={api([plugin, command])} t={zh} />);
  await screen.findAllByText("doc-check");
  const readOnly = screen.getAllByTestId("skill-validation-row");
  expect(readOnly[0].querySelector(".row-icon svg")?.classList.contains("lucide-wand-sparkles")).toBe(true);
  expect(readOnly[0].querySelector(".row-record svg")?.classList.contains("lucide-wand-sparkles")).toBe(true);
  expect(readOnly[1].querySelector(".row-record svg")?.classList.contains("lucide-wand-sparkles")).toBe(true);
});
it("opens validation details and returns focus to the invoking row on Escape", async () => {
  const bridge = api([{ ...base, compatibility: "Requires the project folder", allowedTools: [{ name: "Read", availability: "available" }, { name: "Index", availability: "missing" }, { name: "docs / lookup", availability: "unverified" }] }]);
  render(<SkillsPanel api={bridge} t={zh} />);
  const trigger = await screen.findByRole("button", { name: new RegExp(`校验详情 · ${base.name}`) });
  trigger.focus(); fireEvent.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "校验详情" });
  expect(dialog.textContent).toContain("/review");
  expect(dialog.textContent).toContain("符合标准长度限制");
  expect(dialog.textContent).toContain("可用");
  expect(dialog.textContent).toContain("缺少");
  expect(dialog.textContent).toContain("暂无法核实");
  expect(dialog.textContent).toContain("依赖它的步骤可能无法完成");
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});
it("jumps from a shadowed copy to the effective copy", async () => {
  const user: SkillValidationRow = { ...base, id: "user:review", managedId: "review", source: "user", file: "skills/review/SKILL.md", state: "shadowed", shadowedBy: base.id };
  render(<SkillsPanel api={api([base, user])} t={zh} />);
  await screen.findAllByText("review");
  fireEvent.click(await screen.findByRole("button", { name: /校验详情 · review · 用户/ }));
  fireEvent.click(await screen.findByRole("button", { name: "查看生效项" }));
  const dialog = await screen.findByRole("dialog", { name: "校验详情" });
  expect(dialog.textContent).toContain(".innocence/skills/review/SKILL.md");
  expect(dialog.textContent).toContain("选定环境中先注册了这份文件");
});
it("re-renders host-resolved states after a toggle", async () => {
  const bridge = api([{ ...base, source: "user", id: "user:review", file: "skills/review/SKILL.md", enabled: false, state: "disabled" }]);
  const { rerender } = render(<SkillsPanel api={bridge} t={zh} />);
  expect(await screen.findByRole("switch", { name: "启用 review" })).toHaveAttribute("aria-checked", "false");
  expect(screen.getByTestId("skill-validation-row").getAttribute("data-state")).toBe("disabled");
  rerender(<SkillsPanel api={api([{ ...base, source: "user", id: "user:review", file: "skills/review/SKILL.md" }])} t={zh} />);
  await waitFor(() => expect(screen.getByTestId("skill-validation-row").getAttribute("data-state")).toBe("active"));
  expect(screen.getByRole("switch", { name: "停用 review" })).toHaveAttribute("aria-checked", "true");
});
it("keeps invocation-mismatchable names out of usable command presentation", async () => {
  const mismatch: SkillValidationRow = { ...base, name: "guide.index", diagnostics: [{ code: "invocation-unmatchable", field: "name", severity: "advice" }] };
  render(<SkillsPanel api={api([mismatch])} t={zh} />);
  await screen.findByText("guide.index");
  fireEvent.click(row(mismatch.id, "guide.index"));
  const dialog = await screen.findByRole("dialog", { name: "校验详情" });
  expect(dialog.textContent).toContain("调用入口无法匹配完整名称");});
it("keeps blocked managed directories deletable without a switch and leaves single files read-only", async () => {
  const blocked: SkillValidationRow = { ...base, id: "project:broken", name: "broken", loadable: false, state: "blocked", diagnostics: [{ code: "frontmatter-unparseable", field: "frontmatter", severity: "error" }] };
  const file: SkillValidationRow = { ...base, id: "file:skills/single.md", managedId: undefined, name: "single", source: "file", file: "skills/single.md", state: "active" };
  const bridge = api([blocked, file]); render(<SkillsPanel api={bridge} t={zh} />);
  fireEvent.click(screen.getByRole("button", { name: "技能范围" }));
  fireEvent.click(await screen.findByRole("button", { name: "Project" }));
  await waitFor(() => expect(bridge.skillSettingsValidate).toHaveBeenLastCalledWith("/project"));
  await screen.findByText("broken");
  expect(screen.getByRole("button", { name: "删除 broken" })).toBeTruthy();
  expect(screen.queryByRole("switch", { name: /broken/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "删除 single" })).toBeNull();
  expect(screen.queryByRole("switch", { name: /single/ })).toBeNull();
  expect(screen.getByRole("button", { name: /校验详情 · single/ })).toBeTruthy();
});
it("keeps project rows read-only in user scope and writes only to the selected project scope", async () => {
  const bridge = api();
  const create = vi.fn(async () => {});
  render(<SkillsPanel api={bridge} t={zh} onCreate={create} />);
  await screen.findByText("review");
  expect(screen.queryByRole("switch", { name: /review/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "删除 review" })).toBeNull();
  expect(bridge.skillSettingsEnable).not.toHaveBeenCalled();
  expect(bridge.skillSettingsRemove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "技能范围" }));
  fireEvent.click(await screen.findByRole("button", { name: "Project" }));
  await waitFor(() => expect(bridge.skillSettingsValidate).toHaveBeenLastCalledWith("/project"));
  fireEvent.click(await screen.findByRole("switch", { name: "停用 review" }));
  await waitFor(() => expect(bridge.skillSettingsEnable).toHaveBeenCalledWith("/project", "review", false));
});
it("toggles a skill, confirms deletion, and starts the creator in the selected scope", async () => {
  const bridge = api(); const create = vi.fn(async () => {});
  render(<SkillsPanel api={bridge} t={zh} onCreate={create} />);
  await screen.findByText("review");
  expect(screen.queryByRole("switch", { name: /review/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "技能范围" }));
  fireEvent.click(await screen.findByRole("button", { name: "Project" }));
  await waitFor(() => expect(bridge.skillSettingsValidate).toHaveBeenLastCalledWith("/project"));
  fireEvent.click(await screen.findByRole("switch", { name: "停用 review" }));
  await waitFor(() => expect(bridge.skillSettingsEnable).toHaveBeenCalledWith("/project", "review", false));
  await waitFor(() => expect(screen.getByRole("button", { name: "删除 review" })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: "删除 review" }));
  expect(bridge.skillSettingsRemove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
  await waitFor(() => expect(bridge.skillSettingsRemove).toHaveBeenCalledWith("/project", "review"));
  await waitFor(() => expect(screen.getByRole("button", { name: "技能范围" })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: "新建技能" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(create).toHaveBeenCalledWith("/project"));
});
it("uses safe copy instead of raw mutation errors", async () => {
  const bridge = api([{ ...base, source: "user", id: "user:review", file: "skills/review/SKILL.md" }]);
  render(<SkillsPanel api={bridge} t={zh} />);
  await screen.findByText("review");
  vi.mocked(bridge.skillSettingsEnable).mockRejectedValueOnce(new Error("raw write failure"));
  fireEvent.click(screen.getByRole("switch", { name: "停用 review" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("更改未完成，请重试。");
  expect(screen.queryByText(/raw write/)).toBeNull();
  expect(screen.getByText("review")).toBeTruthy();
});
it("shows a dedicated reading state instead of the shared working copy", async () => {
  const bridge = api();
  let release!: (report: { rows: SkillValidationRow[] }) => void;
  vi.mocked(bridge.skillSettingsValidate).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  const { unmount } = render(<SkillsPanel api={bridge} t={zh} />);
  expect(await screen.findByRole("status")).toHaveTextContent("正在读取…");
  expect(screen.queryByText("处理中…")).toBeNull();
  expect(screen.queryByTestId("skill-validation-row")).toBeNull();
  release({ rows: [base] }); await screen.findAllByText("review");
  unmount(); cleanup();
  render(<SkillsPanel api={api()} t={(key) => createT("en-US")(key)} />);
  expect(await screen.findByText("Loading…")).toBeTruthy();
  expect(screen.queryByText("Working…")).toBeNull();
});

it("shows a dash instead of a false zero tally until a read succeeds in both locales", async () => {
  const bridge = api();
  let release!: (report: { rows: SkillValidationRow[] }) => void;
  vi.mocked(bridge.skillSettingsValidate).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  const { unmount } = render(<SkillsPanel api={bridge} t={zh} />);
  const tally = screen.getByText("技能", { selector: "span.border-l" });
  expect(tally.querySelector("span")).toHaveTextContent("—");
  expect(tally.textContent).not.toContain("0");
  release({ rows: [base] }); await screen.findAllByText("review");
  expect(tally.querySelector("span")).toHaveTextContent("1");
  unmount(); cleanup();
  const failed = api();
  vi.mocked(failed.skillSettingsValidate).mockRejectedValueOnce(new Error("raw read failure"));
  render(<SkillsPanel api={failed} t={(key) => createT("en-US")(key)} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t read the list. Try again.");
  expect(screen.getByText("Skills", { selector: "span.border-l" }).querySelector("span")).toHaveTextContent("—");
});

it.each([
  ["zh-CN", "技能", "已安装"],
  ["en-US", "Skills", "Installed"],
] as const)("keeps the scope total in the top tally while group counts follow the search in %s", async (lang, section, installedLabel) => {
  const project: SkillValidationRow = { ...base, source: "user", id: "user:review", file: "review/SKILL.md" };
  const notes: SkillValidationRow = { ...base, id: "user:notes", managedId: "notes", source: "user", name: "notes", file: "notes/SKILL.md" };
  const plugin: SkillValidationRow = { ...base, id: "plugin:docs:doc-check", managedId: undefined, source: "plugin", pluginId: "docs", name: "doc-check" };
  render(<SkillsPanel api={api([project, notes, plugin])} t={createT(lang)} />);
  await screen.findByText("notes");
  const tally = screen.getByText(section, { selector: "span.border-l" });
  expect(tally.querySelector("span")).toHaveTextContent("3");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "notes" } });
  await waitFor(() => expect(screen.queryByText("review")).toBeNull());
  expect(tally.querySelector("span")).toHaveTextContent("3");
  expect(screen.getByRole("heading", { name: `${installedLabel} 1` })).toBeTruthy();
  expect(screen.queryByTestId("skills-plugin-groups")).toBeNull();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
  expect((await screen.findByRole("status")).querySelector("strong")).toHaveTextContent(lang === "zh-CN" ? "没有匹配项" : "No matches");
  expect(tally.querySelector("span")).toHaveTextContent("3");
});

it("replaces intact rows and plugin groups with one recoverable read-failure card", async () => {
  const plugin: SkillValidationRow = { ...base, id: "plugin:docs:doc-check", managedId: undefined, source: "plugin", pluginId: "docs", name: "doc-check" };
  const bridge = api([plugin]);
  vi.mocked(bridge.skillSettingsValidate).mockRejectedValueOnce(new Error("raw read failure"));
  render(<SkillsPanel api={bridge} t={zh} onNavigateSection={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法读取，请稍后重试。");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.queryByRole("list", { name: "已安装" })).toBeNull();
  expect(screen.queryByTestId("skills-plugin-groups")).toBeNull();
  expect(screen.queryByTestId("skill-validation-row")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByText(/raw read failure/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("doc-check");
});

it("keeps no-match copy in separate heading and hint lines", async () => {
  const { unmount } = render(<SkillsPanel api={api()} t={zh} />);
  await screen.findByText("review");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
  const status = await screen.findByRole("status");
  expect(status.querySelector("strong")).toHaveTextContent("没有匹配项");
  expect(status.textContent).toContain("尝试其他名称或清空搜索。");
  expect(status.querySelector("strong")?.textContent).not.toContain("尝试");
  unmount(); cleanup();
  render(<SkillsPanel api={api()} t={(key) => createT("en-US")(key)} />);
  await screen.findByText("review");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
  expect((await screen.findByRole("status")).querySelector("strong")).toHaveTextContent("No matches");
});

it("keeps one-line row structure above the approved compact breakpoint", async () => {
  render(<SkillsPanel api={api([{ ...base, source: "user", id: "user:review", file: "review/SKILL.md" }])} t={zh} />);
  await screen.findByText("review");
  const row = screen.getByTestId("skill-validation-row");
  const details = row.querySelector<HTMLButtonElement>("button[aria-label^='校验详情']")!;
  const list = row.parentElement!;
  expect(list.classList.contains("@container")).toBe(true);
  expect(details.style.containerType).toBe("");
  expect(details.classList.contains("grid-cols-[auto_minmax(0,1fr)_auto_auto]")).toBe(true);
  expect(details.classList.contains("@max-[680px]:grid-cols-[auto_minmax(0,1fr)_auto]")).toBe(true);
  expect(details.classList.contains("@max-[680px]:[&>.row-record]:col-start-2")).toBe(true);
  expect(details.classList.contains("@max-[680px]:[&>.row-record]:col-end-3")).toBe(true);
  expect(details.classList.contains("@max-[530px]:grid-cols-[minmax(0,1fr)_auto]")).toBe(true);
  expect(details.classList.contains("@max-[530px]:[&>.row-record]:col-start-1")).toBe(true);
  expect(details.classList.contains("@max-[530px]:[&>.row-record]:col-end-[-1]")).toBe(true);
  expect(row.classList.contains("items-center")).toBe(true);
  expect(row.classList.contains("py-3")).toBe(true);
});

it("keeps the checked-track selector on the element that owns aria-checked", async () => {
  render(<SkillsPanel api={api([{ ...base, source: "user", id: "user:review", file: "review/SKILL.md" }])} t={zh} />);
  const toggle = await screen.findByRole("switch", { name: "停用 review" });
  const hitArea = toggle.parentElement!;
  expect(hitArea.hasAttribute("aria-checked")).toBe(false);
  expect(hitArea.classList.contains("[&>button[aria-checked=true]]:before:bg-(--color-brand)")).toBe(true);
  expect(hitArea.classList.contains("[&>button[aria-checked=true]>span]:translate-x-[1rem]")).toBe(true);
  expect(hitArea.classList.contains("[&>button[aria-checked=false]>span]:translate-x-0")).toBe(true);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

it("shows the workspace name on project skill details in the selected scope", async () => {
  const project: SkillValidationRow = { ...base, id: "project:review", source: "project" };
  const bridge = api([project]);
  render(<SkillsPanel api={bridge} t={zh} />);
  await screen.findByText("review");
  fireEvent.click(screen.getByRole("button", { name: "技能范围" }));
  fireEvent.click(await screen.findByRole("button", { name: "Project" }));
  fireEvent.click(await screen.findByRole("button", { name: /校验详情 · review/ }));
  expect(await screen.findByRole("dialog")).toHaveTextContent("项目 · Project");
});
it("navigates from a plugin contribution to its owning plugin", async () => {
  const plugin: SkillValidationRow = { ...base, id: "plugin:docs:doc-check", managedId: undefined, source: "plugin", pluginId: "docs", name: "doc-check" };
  const navigate = vi.fn();
  const bridge = { ...api([plugin]), skillSettingsPlugins: vi.fn(async () => [{ id: "docs", title: "Documentation Tools", skills: [{ name: "doc-check", description: "Review changes" }] }]) };
  render(<SkillsPanel api={bridge} t={zh} onNavigateSection={navigate} />);
  const group = await screen.findByRole("button", { name: "查看插件 · Documentation Tools" });
  expect(group.querySelector("svg")?.classList.contains("lucide-puzzle")).toBe(true);
  expect(group.classList.contains("min-h-6")).toBe(true);
  fireEvent.click(group);
  expect(navigate).toHaveBeenCalledWith("plugins");
  fireEvent.click(screen.getByRole("button", { name: /校验详情 · doc-check/ }));
  fireEvent.click(await screen.findByRole("button", { name: "查看插件" }));
  expect(navigate).toHaveBeenCalledTimes(2);
});
it("keeps navigation controls absent when no navigation callback is provided", async () => {
  const plugin: SkillValidationRow = { ...base, id: "plugin:docs:doc-check", managedId: undefined, source: "plugin", pluginId: "docs", name: "doc-check" };
  render(<SkillsPanel api={api([plugin])} t={zh} />);
  await screen.findByText("doc-check");
  expect(screen.queryByRole("button", { name: /查看插件/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /校验详情 · doc-check/ }));
  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "查看插件" })).toBeNull();
});
it("renders plugin contributions read-only with per-plugin identity", async () => {
  const plugin = { ...base, id: "plugin:docs:review", name: "doc-check", source: "plugin" as const, pluginId: "docs", state: "active" as const };
  render(<SkillsPanel api={api([plugin])} t={zh} />);
  expect(await screen.findByTestId("skills-plugin-groups")).toBeTruthy();
  expect(screen.getByText("docs")).toBeTruthy();
  expect(screen.getByText("doc-check")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("button", { name: "删除 doc-check" })).toBeNull();
});
