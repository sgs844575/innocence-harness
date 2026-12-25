// QA 守卫（AC-6/10/13/17/22/25/31/35 文案侧 + A-4 键清扫）：v6 终稿逐字（中英）、
// 现有键改写逐字、26 个孤儿键退场、动态键 dock.status.running 保留、「暂停/前进/后退」键退场。
import { describe, expect, it } from "vitest";
import { enUS, zhCN } from "./i18n";

// 需求简报 A-1 终稿表 + v6-copy-list（37 个新键）。
const FINAL: Array<[string, string, string]> = [
  ["sidebar.list.title", "任务列表", "Task list"],
  ["sidebar.view.byGroup", "按分组", "By group"],
  ["sidebar.pinned.title", "已置顶", "Pinned"],
  ["sidebar.showMore", "显示更多", "Show more"],
  ["sidebar.noTasks", "暂无任务", "No tasks yet"],
  ["capsule.todo.processing", "处理中", "In progress"],
  ["capsule.activity.running", "活跃中", "Active"],
  ["capsule.git.recent", "最近修改的文件", "Recently modified files"],
  ["capsule.git.viewAll", "查看全部变更", "View all changes"],
  ["capsule.subagents.directory", "查看全部运行记录", "View all runs"],
  ["time.seconds", "{s} 秒", "{s}s"],
  ["time.minutesSeconds", "{m} 分 {s} 秒", "{m}m {s}s"],
  ["time.hoursMinutes", "{h} 小时 {m} 分", "{h}h {m}m"],
  ["capsule.stop", "停止", "Stop"],
  ["capsule.todo.completed", "已完成", "Completed"],
  ["landing.subtitle", "描述你的目标，我会帮你拆解、执行并跟进。", "Describe your goal. I'll break it down, execute, and follow through."],
  ["landing.quick.weekly.desc", "汇总本周提交，生成简明周报。", "Summarize this week's commits into a concise report."],
  ["landing.quick.bugfix.desc", "定位最近报错或失败测试并修复。", "Find and fix the latest error or failing test."],
  ["landing.quick.slides.desc", "用 Markdown 写项目架构的演示大纲。", "Draft a slide deck outline in Markdown."],
  ["landing.quick.idle.desc", "完成一项小而安全的改进。", "Complete one small, safe improvement."],
  ["sidebar.emptyLanding.guide", "打开一个项目，开始第一个任务。", "Open a project to start your first task."],
  ["composer.keyboardHint", "Enter 发送 · Shift+Enter 换行", "Enter to send · Shift+Enter for newline"],
  ["dock.changes.title", "未提交的更改", "Uncommitted changes"],
  ["dock.changes.stageAll", "全部暂存", "Stage all"],
  ["activity.filesChanged", "{n} 个文件变更", "{n} files changed"],
  ["activity.finished", "已结束", "Finished"],
  ["turn.summary", "已编辑 {files} 个文件，运行了 {commands} 条命令", "Edited {files} files, ran {commands} commands"],
  ["time.minutes", "{n} 分钟", "{n} min"],
  ["time.hours", "{n} 小时", "{n} h"],
  ["time.yesterday", "昨天", "Yesterday"],
  ["time.days", "{n} 天", "{n} d"],
  ["changes.lines", "{a} 行新增，{d} 行删除", "{a} lines added, {d} lines deleted"],
  ["sidebar.label", "侧边栏", "Sidebar"],
  ["capsule.row.label", "活动摘要", "Activity summary"],
  ["capsule.todo.aria", "已完成 {done} 项，共 {total} 项", "{done} of {total} done"],
  ["capsule.activity.failed", "{n} 个失败", "{n} failed"],
  ["dock.tabs.aria", "侧面板页签", "Side panel tabs"],
];

// A-5 / A-1 第四段：现有键的改写与复用值。
const REWRITTEN: Array<[string, string, string]> = [
  ["time.justNow", "刚刚", "just now"],
  ["capsule.subagents.elapsed", "已运行", "Running for"],
  ["sidebar.sort.updated", "更新时间", "Last updated"],
  ["sidebar.sort.created", "创建时间", "Date created"],
];

// WP9 清扫的 26 个孤儿键（git diff i18n.ts 删除行）。
const ORPHANS = [
  "capsule.activity", "capsule.branch", "capsule.collapse", "capsule.expand", "capsule.git",
  "capsule.subagents.all", "capsule.subagents.pause", "capsule.subagents.running",
  "capsule.terminals", "capsule.terminals.open", "capsule.terminals.running",
  "chat.summary.process", "chat.summary.processErrors", "composer.attachUnavailable",
  "dock.error", "dock.output", "dock.prompt", "dock.review.refresh", "dock.tabs.open",
  "dock.tabs.search", "dock.tools", "sidebar.filter", "sidebar.group.reorder",
  "titlebar.back", "titlebar.forward", "titlebar.notGit",
];

describe("v6 copy finals", () => {
  it.each(FINAL)("pins %s in both dictionaries", (key, zh, en) => {
    expect(zhCN[key], `${key} zh`).toBe(zh);
    expect(enUS[key], `${key} en`).toBe(en);
  });

  it.each(REWRITTEN)("pins rewritten %s in both dictionaries", (key, zh, en) => {
    expect(zhCN[key], `${key} zh`).toBe(zh);
    expect(enUS[key], `${key} en`).toBe(en);
  });
});

describe("key sweep", () => {
  it("removes all 26 orphan keys from both dictionaries", () => {
    for (const key of ORPHANS) {
      expect(Object.hasOwn(zhCN, key), `${key} zh`).toBe(false);
      expect(Object.hasOwn(enUS, key), `${key} en`).toBe(false);
    }
  });

  it("keeps the dynamically templated running status key", () => {
    expect(zhCN["dock.status.running"]).toBe("运行中");
    expect(enUS["dock.status.running"]).toBe("Running");
  });

  it("never offers pause/resume or back/forward stubs again", () => {
    for (const key of ["capsule.subagents.pause", "capsule.subagents.resume", "titlebar.back", "titlebar.forward"]) {
      expect(Object.hasOwn(zhCN, key), key).toBe(false);
      expect(Object.hasOwn(enUS, key), key).toBe(false);
    }
  });
});