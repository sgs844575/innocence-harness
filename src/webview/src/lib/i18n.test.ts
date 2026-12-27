// 字典完整性：zh/en 键集必须一致（缺键静默回落英文会造成半翻译 UI）。
import { describe, expect, it } from "vitest";
import { createT, dictHas, enUS, zhCN } from "./i18n";

describe("i18n dictionaries", () => {
  it.each(["__proto__", "constructor", "toString"])("动态标签 %s 仅查字典自有键", (key) => {
    expect(createT("zh-CN")(key)).toBe(key);
    expect(createT("en-US")(key)).toBe(key);
    expect(dictHas(key)).toBe(false);
  });

  it("zh/en 键集完全一致", () => {
    expect(Object.keys(enUS).sort()).toEqual(Object.keys(zhCN).sort());
  });

  it("英文副本仅语言自称含中文", () => {
    const chineseKeys = Object.entries(enUS)
      .filter(([, value]) => /[\u4e00-\u9fff]/.test(value))
      .map(([key]) => key);
    expect(chineseKeys).toEqual(["settings.general.language.zh-CN"]);
    expect(enUS["settings.general.language.zh-CN"]).toBe("简体中文");
  });

  it.each([
    ["settings.general.language.system", "跟随系统", "Follow system"],
    ["settings.general.language.zh-CN", "简体中文", "简体中文"],
    ["settings.general.language.en-US", "English", "English"],
    ["settings.appearance.theme.system", "跟随系统", "Follow system"],
    ["settings.appearance.theme.dark", "深色", "Dark"],
    ["settings.appearance.theme.light", "浅色", "Light"],
  ])("pins the onboarding option copy for %s", (key, zh, en) => {
    expect(zhCN[key]).toBe(zh);
    expect(enUS[key]).toBe(en);
  });

  it.each([
    ["zh-CN", "几步完成基础配置，之后可随时在设置中修改。模型与 API 密钥可在设置中配置。"],
    ["en-US", "Basic setup takes a few steps — change it anytime in Settings. Models and API keys are configured there."],
  ])("pins the %s onboarding subtitle", (locale, expected) => {
    const dictionary = locale === "zh-CN" ? zhCN : enUS;
    expect(dictionary["onboarding.subtitle"]).toBe(expected);
  });

  it("工作区指令标题稳定，两种语言描述都指向 AGENTS.md", () => {
    expect(zhCN["settings.plugins.builtin.instructions"]).toBe("工作区指令");
    expect(enUS["settings.plugins.builtin.instructions"]).toBe("Workspace instructions");
    expect(zhCN["settings.plugins.builtin.instructions.desc"]).toBe(
      "新会话首次对话时注入工作区指令文件（默认 AGENTS.md，兼容旧文件 AGENT.md）。",
    );
    expect(enUS["settings.plugins.builtin.instructions.desc"]).toBe(
      "Inject the workspace instruction file (AGENTS.md by default; the legacy AGENT.md is still accepted) into the first chat of new sessions.",
    );
    expect(enUS["settings.plugins.builtin.instructions.desc"]).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("产品名统一", () => {
    expect(createT("en-US")("app.name")).toBe("InnocenceHarness");
    expect(createT("zh-CN")("app.name")).toBe("InnocenceHarness");
  });

  it("G-09a 设置与预审文案逐字匹配 eb728db8 签收稿", () => {
    const copy = {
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
      "chat.precheck.allowed": ["智能预审 · 自动允许", "Smart precheck · Auto-allowed"],
      "chat.precheck.cached": ["复用预审 · 自动允许", "Cached precheck · Auto-allowed"],
      "chat.precheck.cachedDenied": ["复用预审 · 自动拒绝", "Cached precheck · Auto-denied"],
      "chat.precheck.denied": ["智能预审 · 自动拒绝", "Smart precheck · Auto-denied"],
      "chat.precheck.fallback": ["智能预审 · 等待你决定", "Smart precheck · Awaiting your decision"],
      "chat.precheck.noVerdict": ["智能预审 · 无判定", "Smart precheck · No verdict"],
      "chat.precheck.fallbackTimeout": ["智能预审 · 超时回落", "Smart precheck · Timed out"],
      "chat.precheck.fallbackError": ["智能预审 · 失败回落", "Smart precheck · Failed"],
      "chat.precheck.escalated": ["预审无法判定", "No verdict"],
      "chat.precheck.timeout": ["预审超时", "Timed out"],
      "chat.precheck.previewError": ["预审不可用", "Precheck unavailable"],
      "chat.precheck.reason": ["预审理由", "Precheck reason"],
      "chat.precheck.manualReason": ["转人工原因", "Reason for manual review"],
      "chat.precheck.autoDenied": ["已自动拒绝，此调用不会执行", "Auto-denied; this call will not run"],
      "chat.precheck.deniedShort": ["已拒绝", "Denied"],
      "chat.precheck.awaiting": ["等待你决定", "Awaiting your decision"],
      "chat.precheck.awaitingNote": [
        "预审没有给出放行或拒绝，已回落为常规询问。下面的「你的决定」与你选择的动作分开显示。",
        "The precheck gave no allow or deny verdict, so this call fell back to a normal ask. “Your decision” below is shown separately from the precheck verdict.",
      ],
      "chat.precheck.yourDecision": ["你的决定", "Your decision"],
      "chat.precheck.yourDecisionAria": ["你的决定", "Your decision"],
      "chat.precheck.offLabel": ["智能预审已关闭 · 常规询问", "Precheck off · Normal ask"],
      "chat.precheck.offPendingLabel": ["开启前发出的请求 · 按原设置询问", "Request from before · Asked as before"],
      "chat.precheck.gateTitle": ["预审已开启 · 从下一轮生效", "Precheck on · Takes effect next turn"],
      "chat.precheck.gateBody": [
        "当前请求在开启前发出，仍按原设置由你决定；下一轮示例不会替代它。",
        "This request was raised before precheck was enabled and still follows the previous settings. The next-turn examples do not replace it.",
      ],
      "chat.precheck.planLabel": ["计划模式 · 计划仍由你决定", "Plan mode · Precheck skipped"],
      "chat.precheck.planNote": ["计划模式下，计划提交跳过预审。通过现有检查后由你审批。", "In plan mode, plan submissions skip precheck. After existing checks pass, you review and approve."],
      "chat.precheck.decision.allow": ["你允许了一次。", "You allowed this call once."],
      "chat.precheck.decision.session": ["你允许了本会话内对此工具、动作和目标的调用。", "You allowed this tool, action, and target for this session."],
      "chat.precheck.decision.deny": ["你拒绝了这次调用。", "You denied this call."],
      "chat.precheck.decision.denyWithNote": ["你拒绝了这次调用，并附上理由：", "You denied this call with a note:"],
      "chat.precheck.reasonPlaceholder": ["可选：说明为什么拒绝（会发给助手）", "Optional: say why you deny (sent to the assistant)"],
      "chat.precheck.offDecisionLabel": ["智能预审已关闭 · 你的决定", "Precheck off · Your decision"],
      "chat.precheck.offNote": ["与未开启时相同：这个调用需要你的批准，没有预审判定和理由。", "Same as with the feature off: this call needs your approval, with no precheck verdict or reason."],
      "chat.precheck.offDecision.allow": ["你允许了一次，程序继续执行该调用。", "You allowed this call once; it now runs as usual."],
      "chat.precheck.offDecision.session": ["你允许了本会话内对此工具、动作和目标的调用，程序继续执行。", "You allowed this tool, action, and target for this session; it now runs as usual."],
      "chat.precheck.offDecision.deny": ["你拒绝了这次调用，它不会执行。", "You denied this call; it will not run."],
    } as const;
    for (const [key, [zh, en]] of Object.entries(copy)) {
      expect(zhCN[key], key).toBe(zh);
      expect(enUS[key], key).toBe(en);
    }
  });
});
