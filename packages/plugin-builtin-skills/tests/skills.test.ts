import { describe, expect, it } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { ToolsPlugin } from "@innocenceharness/harness-tools";
import { SkillsPlugin } from "@innocenceharness/harness-skills";
import { SystemPromptPlugin } from "@innocenceharness/harness-system-prompt";
import BuiltinSkillsPlugin, { builtinSkills } from "../src";

// `ctx.plugin` never runs plugin code synchronously (kernel fiber contract),
// so the helper awaits each load before touching the services.
async function setup(extraSkills = false): Promise<Context> {
  const ctx = new Context();
  await ctx.plugin(ToolsPlugin);
  await ctx.plugin(SkillsPlugin);
  await ctx.plugin(SystemPromptPlugin);
  if (extraSkills) {
    // 模拟磁盘技能插件先行注册同名技能：内置包须容忍冲突（先到先得），
    // 不得让会话装配整体失败。
    ctx.skills.register({
      name: "debugging",
      description: "pre-existing disk skill with the same name",
      loadBody: async () => "disk body",
    });
  }
  await ctx.plugin(BuiltinSkillsPlugin);
  return ctx;
}

describe("builtin skills", () => {
  it("registers eighteen skills with unique names", () => {
    const names = builtinSkills.map((s) => s.name);
    expect(new Set(names).size).toBe(18);
    expect(names).toEqual([
      "debugging",
      "code-review",
      "verify",
      "run-app",
      "data-visualization",
      "agent-design-patterns",
      "stuck-diagnostics",
      "cost-optimization",
      "prompt-audit",
      "model-migration",
      "permission-allowlist",
      "harness-configuration",
      "repo-instructions",
      "memory-upkeep",
      "autonomous-loop",
      "session-to-skill",
      "hooks-configuration",
      "init",
    ]);
    for (const s of builtinSkills) {
      expect(s.description.length).toBeGreaterThan(20);
      expect(s.body.length).toBeGreaterThan(400);
    }
  });

  it("loadBody resolves to the body content", async () => {
    for (const s of builtinSkills) {
      await expect(s.loadBody()).resolves.toBe(s.body);
    }
  });

  it("feeds the skills index in the assembled prompt", async () => {
    const ctx = await setup();
    const prompt = ctx.systemPrompt.build(ctx.skills.all(), {
      activeMode: "default",
      traits: {},
    });
    // Full index coverage: every builtin skill name has its index row.
    for (const s of builtinSkills) {
      expect(prompt).toContain(`- ${s.name}:`);
    }
  });

  it("registers all on the skills service in order", async () => {
    const ctx = await setup();
    expect(ctx.skills.all().map((s) => s.name)).toEqual(
      builtinSkills.map((s) => s.name),
    );
  });

  it("tolerates name collisions: earlier registration wins, apply never throws", async () => {
    const ctx = await setup(true);
    const debugging = ctx.skills.get("debugging");
    expect(await debugging?.loadBody()).toBe("disk body");
    expect(ctx.skills.all().map((s) => s.name)).toHaveLength(18);
  });

  it("init targets AGENTS.md by default and pins legacy-safe update rules", () => {
    const skill = builtinSkills.find((s) => s.name === "init");
    expect(skill).toBeDefined();
    const body = skill!.body;

    // P1：默认目标与当前默认文件名。
    expect(body).toMatch(/Instruction file:\s*AGENTS\.md at the workspace root/i);
    expect(body).toMatch(/AGENTS\.md[^\n]*current default file name/i);
    // P2：候选序、首个非空与每目录一个文件。
    expect(body).toMatch(/AGENTS\.md,\s*agents\.md,\s*AGENT\.md,\s*agent\.md/);
    expect(body).toMatch(/first non-empty/i);
    expect(body).toMatch(/one file per directory/i);
    // P3：已有文件先读，并用 Edit 原地更新而非整体替换。
    expect(body).toMatch(/read it first/i);
    expect(body).toMatch(/update it in place with the Edit tool/i);
    expect(body).toMatch(/instead of replacing it wholesale/i);
    // P4：仅旧名单数文件时原地更新，不创建第二份，改名须明确确认。
    expect(body).toMatch(/legacy singular name/i);
    expect(body).toMatch(/AGENT\.md or agent\.md/i);
    expect(body).toMatch(/no plural-named file exists/i);
    expect(body).toMatch(/keep updating that file/i);
    expect(body).toMatch(/do not create a second instruction file/i);
    expect(body).toMatch(/offer to rename it to AGENTS\.md/i);
    expect(body).toMatch(/rename only after the user explicitly confirms/i);
    // P5：多候选并存时更新加载序第一个，并提及其他候选。
    expect(body).toMatch(/several candidates exist/i);
    expect(body).toMatch(/update the first one in the load order/i);
    expect(body).toMatch(/mention the others/i);
    // P6：未经明确确认，不重命名、移动或删除已有指令文件。
    expect(body).toMatch(/never rename, move, or delete an existing instruction file without the user's explicit confirmation/i);
    // P7：结果段说明小节、路径、旧名兼容与自动加载。
    expect(body).toMatch(/summarize the sections you wrote/i);
    expect(body).toMatch(/mention the file path/i);
    expect(body).toMatch(/still works and new sessions keep loading it/i);
    expect(body).toMatch(/AGENTS\.md is the current default file name/i);
    expect(body).toMatch(/you can rename it on request/i);
    expect(body).toMatch(/new sessions in this workspace load the file automatically/i);
  });

  it("init description names AGENTS.md as the workspace instruction target", () => {
    const skill = builtinSkills.find((s) => s.name === "init");
    expect(skill).toBeDefined();
    expect(skill!.description).toMatch(/workspace instruction file AGENTS\.md/i);
  });

  it("is English and free of banned tokens", () => {
    for (const s of builtinSkills) {
      expect(s.body).not.toMatch(/[\u4e00-\u9fff]/);
      for (const re of [/Claude/i, /Anthropic/i, /OpenAI/i, /ChatGPT/i, /Codex/i, /Gemini/i]) {
        expect(`${s.name}:${s.description}:${s.body}`).not.toMatch(re);
      }
    }
  });

  it("memory-upkeep carries the merge, mark-not-delete, index-health and attachment anchors", () => {
    const skill = builtinSkills.find((s) => s.name === "memory-upkeep");
    expect(skill).toBeDefined();
    // 合并重复/相近条目。
    expect(skill!.body).toMatch(/merge/i);
    // 过期清理取标注而非删除（无删除工具，历史依据保留）。
    expect(skill!.body).toMatch(/outdated|superseded/i);
    // 经工具面操作（读列写三件）。
    expect(skill!.body).toMatch(/memory_list/);
    expect(skill!.body).toMatch(/memory_write/);
    // 索引健康：id 语义化与首行信息密集。
    expect(skill!.body).toMatch(/first line/i);
    expect(skill!.body).toMatch(/\bid\b/);
    // 附件选择启发式：宁少勿滥。
    expect(skill!.body).toMatch(/fewer|sparing/i);
    // 建议周期：会话结束/用户要求。
    expect(skill!.body).toMatch(/session ends|wrap|user asks/i);
  });

  it("memory-upkeep weighs team readability when reviewing project-scope rows", () => {
    const skill = builtinSkills.find((s) => s.name === "memory-upkeep");
    expect(skill).toBeDefined();
    // 批次 4E 增补：复审时兼顾团队可读性（无本会话上下文的队友也能读懂）。
    expect(skill!.body).toMatch(/weigh the team/);
    expect(skill!.body).toMatch(/never saw this session/);
  });

  it("autonomous-loop carries the setup, pacing, monitoring, scheduling and local-cost anchors", () => {
    const skill = builtinSkills.find((s) => s.name === "autonomous-loop");
    expect(skill).toBeDefined();
    // 建立循环：清单文件约定（标题 + 复选列表）与本仓路径。
    expect(skill!.body).toMatch(/\.innocence\/loop\.md/);
    expect(skill!.body).toMatch(/title/);
    expect(skill!.body).toMatch(/checkbox/);
    // 每轮处理首个未勾项并在文件内打勾（文件即进度记录）。
    expect(skill!.body).toMatch(/unticked/);
    expect(skill!.body).toMatch(/marks\s+it\s+done/);
    // 经设置面创建自动化定义：目标会话、loop 载荷（清单 + 步频）。
    expect(skill!.body).toMatch(/automation\s+configuration\s+view|automation\s+definition/i);
    expect(skill!.body).toMatch(/target\s+session/);
    expect(skill!.body).toMatch(/loop\s+payload/);
    expect(skill!.body).toMatch(/pacing/);
    // 间隔选择起点：短任务分钟级、长任务小时级；可立即首跑。
    expect(skill!.body).toMatch(/minutes/);
    expect(skill!.body).toMatch(/hours/);
    expect(skill!.body).toMatch(/immediately/);
    // 停止条件先行：全完成 / 错误上限 / 手动停用。
    expect(skill!.body).toMatch(/stop\s+conditions?/);
    expect(skill!.body).toMatch(/all\s+entries\s+ticked/);
    expect(skill!.body).toMatch(/error\s+ceiling/);
    // 自步频：有产出收紧、无产出拉长，上下限钳制（本仓 pacing 语义）。
    expect(skill!.body).toMatch(/productive/);
    expect(skill!.body).toMatch(/floor/);
    expect(skill!.body).toMatch(/ceiling/);
    // 为什么：成本 / 噪声 / 避免空转。
    expect(skill!.body).toMatch(/cost/);
    expect(skill!.body).toMatch(/noise/);
    expect(skill!.body).toMatch(/\bspin\b/);
    // 监控与终止：周期查看进度；条件满足即停用。
    expect(skill!.body).toMatch(/progress/);
    expect(skill!.body).toMatch(/disable the definition/);
    // 异常时的退避预期。
    expect(skill!.body).toMatch(/backoff/);
    // 调度语义：间隔式（everyMs/idle）非完整 cron；复杂日历调度不支持，如实说明。
    expect(skill!.body).toMatch(/interval-based/);
    expect(skill!.body).toMatch(/milliseconds/);
    expect(skill!.body).toMatch(/idle/);
    expect(skill!.body).toMatch(/cron/);
    expect(skill!.body).toMatch(/not supported/);
    // 本地运行注意：配额与上下文消耗、长循环的会话压缩影响。
    expect(skill!.body).toMatch(/quota/);
    expect(skill!.body).toMatch(/context/);
    expect(skill!.body).toMatch(/compaction/);
    // 批次 5 任务 4 增补：立即执行即手动触发（一次按需回合，不改步频）。
    expect(skill!.body).toMatch(/manual trigger/);
    expect(skill!.body).toMatch(/run-now/);
    // 批次 5 任务 4 增补：完成通知即发即忘（失败只留日志不重试）。
    expect(skill!.body).toMatch(/not retried/);
  });

  it("memory-upkeep carries the batched-pass and store-unavailable anchors", () => {
    const skill = builtinSkills.find((s) => s.name === "memory-upkeep");
    expect(skill).toBeDefined();
    // 批次 5 任务 4 增补：批量节制——先集齐读取再集中编辑，不读写交错。
    expect(skill!.body).toMatch(/batch/i);
    expect(skill!.body).toMatch(/interleav/i);
    // 批次 5 任务 4 增补：存储不可用降级——明说并停止，不拿旧清当当现状。
    expect(skill!.body).toMatch(/unreadable|unavailable|cannot be read/i);
    expect(skill!.body).toMatch(/stale/);
  });

  it("session-to-skill carries the candidate, distill, write and verify anchors", () => {
    const skill = builtinSkills.find((s) => s.name === "session-to-skill");
    expect(skill).toBeDefined();
    // 识别可沉淀流程：重复出现的多步操作/纠错路径；用户纠正是高价值材料。
    expect(skill!.body).toMatch(/more than once|repeated|recurs/i);
    expect(skill!.body).toMatch(/correction/i);
    // 提炼为通用步骤：去会话特定细节（路径/一次性取值参数化），步骤记成败判据。
    expect(skill!.body).toMatch(/generic|session-specific/i);
    expect(skill!.body).toMatch(/success criteri|what proves|worked/i);
    // 落盘形态：.innocence/skills/<name>/SKILL.md，frontmatter 仅 name+description。
    expect(skill!.body).toMatch(/\.innocence\/skills/);
    expect(skill!.body).toMatch(/SKILL\.md/);
    expect(skill!.body).toMatch(/frontmatter/);
    expect(skill!.body).toMatch(/description/);
    // 双根选择：项目根（本仓工作流）vs 用户根（跨仓通用）。
    expect(skill!.body).toMatch(/project|workspace/i);
    expect(skill!.body).toMatch(/personal|user root|home/i);
    // 触发条件写清（描述行供技能索引，写 Use when）。
    expect(skill!.body).toMatch(/Use when|when to use|trigger/i);
    // 验证：新会话 /name 调用走通。
    expect(skill!.body).toMatch(/fresh session|new session/);
    expect(skill!.body).toMatch(/\/[a-z-]+ invocation|invocation/);
  });
});
