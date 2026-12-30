import { describe, expect, it } from "vitest";
import { sanitizeHookOutput, type HookDefinition } from "../src";
import { commandInfo, projectHookOutput } from "../src/projection";

const hook: HookDefinition = { event: "postToolCall", command: "D:/private/scripts/guard.exe --level=orchid", condition: "ready now" };

describe("执行摘要", () => {
  it("短名从实际执行令牌取，路径、参数、引号或可疑凭据不能进入摘要", () => {
    expect(commandInfo(hook)).toEqual({ executable: "guard.exe", hiddenArgs: true });
    expect(commandInfo({ ...hook, commandTokens: ["C:\\dir with spaces\\check.cmd", "secret"] }))
      .toEqual({ executable: "check.cmd", hiddenArgs: true });
    expect(commandInfo({ event: "turnEnd", command: "check-scope" })).toEqual({ executable: "check-scope" });
    for (const command of ["https://private/runner", "--secret", "api_token_forest", "C:/safe/a?credential=abc", '"D:/long path/tool"']) {
      expect(commandInfo({ event: "sessionStop", command }).executable).toBeUndefined();
    }
  });

  it.each(["Project checks completed.", "Edit blocked. Review the required checks before continuing.",
    "Formatting check returned three warnings.", "当前项目检查完成。", "stdout here\nstderr here"])(
    "普通检查文本保留 %s", text => {
      expect(sanitizeHookOutput(text)).toEqual({ text, hidden: false, truncated: false });
    },
  );

  it("先清理再按码点截断，二次投影不破坏占位符", () => {
    for (const glyph of ["甲", "😀", "x"]) {
      expect(sanitizeHookOutput(glyph.repeat(515))).toEqual({ text: glyph.repeat(512), truncated: true, hidden: false });
    }
    const safe = "Status [hidden]\n3 checks passed.";
    expect(sanitizeHookOutput(safe)).toEqual({ text: safe, truncated: false, hidden: true });
    const near = sanitizeHookOutput("查".repeat(509) + "[hidden] End.");
    expect(Array.from(near.text).length).toBeLessThanOrEqual(512);
    expect(near.truncated).toBe(true);
    expect(near.text).not.toContain("[h");
  });

  it.each([
    "助记词 canary", "Seed phrase canary", "Recovery code canary", "备 用 码 canary",
    "Basic dXNlcjpwYXNz canary", "PIN 428741 canary", "pwd violet canary", "OTP canary", "api key canary",
    "passphrase canary", "authorization-code canary", "pwd\ncanary", "OAuth canary", "User name canary",
    "user@example.invalid canary", "sk-a8x41t canary", "验证码 canary", "私密口令 canary",
    "Authorization: Bearer canary", "Bearer\ncanary", "autho\nrization: canary", "aPi_kEy='canary'",
    "set-cookie: name=canary", "-----BEGIN PRIVATE KEY-----\ncanary\n-----END PRIVATE KEY-----",
    "C:\\Users\\canary\\dir", "/home/canary/file", "file:///path/canary", "contact: canary@example.invalid",
    "https://example.invalid/?v=canary", "Error: canary\n    at fixture (file:2:7)", "token\u0000canary",
    "canary\u202e", "canary\ufffd", "canary\ud800", "127.0.0.1 canary", "canary.abc.cdef",
    "bA7nn1Di79canary012345z9", "密码：canary", "canary\u001b[31m",
  ])("拒绝将疑似敏感或残缺输出送到观察端 %s", text => {
    const output = sanitizeHookOutput(text);
    expect(output.hidden).toBe(true);
    expect(output.text).not.toContain("canary");
  });

  it("已知条件、输入、参数和环境变量在任意位置都不能出现在摘要中", () => {
    const preview = JSON.stringify({ path: "marigold", args: { value: "orchard" } });
    const info = { inputPreview: preview, cwd: "workspace", env: { SAMPLE: "honeysuckle" } };
    for (const sensitive of ["ready now", "orchid", "marigold", "orchard", "workspace", "honeysuckle"]) {
      const output = projectHookOutput("Progress " + sensitive, hook, info);
      expect(output.hidden).toBe(true);
      expect(output.text).not.toContain(sensitive);
    }
    for (const size of [505, 8188]) {
      const output = projectHookOutput("查".repeat(size) + "honeysuckle", hook, info);
      expect(output.hidden).toBe(true);
      expect(output.text).not.toContain("hone");
    }
  });

  it.each(["Basic dXNlcjpwYXNz", "dXNlcjpwYXNz", "PIN 428741", "pwd violet", "428741", "密 码 abc"])(
    "凭据及其常见载荷不能进入二次投影 %#", value => {
      expect(sanitizeHookOutput(value)).toMatchObject({ text: "[hidden]", hidden: true });
    },
  );

  it("保留普通状态句中的单词，普通短环境值整词回显和敏感短值片段仍隐藏", () => {
    const text = "All checks passed.\nNo warnings.";
    const env = { LOG_LEVEL: "warn", PWD: "orch" };
    expect(projectHookOutput(text, hook, { env })).toEqual({ text, hidden: false, truncated: false });
    expect(projectHookOutput("warn", hook, { env }).hidden).toBe(true);
    expect(projectHookOutput("Level warn now", hook, { env }).hidden).toBe(true);
    expect(projectHookOutput("prefixorchsuffix", hook, { env }).hidden).toBe(true);
  });

  it("输入、条件、环境与执行参数分行时单行回显也须拦截", () => {
    const config = { ...hook, condition: "when ready\r\nmarble", commandTokens: ["check", "--check", "first\njasper"] };
    const details = {
      env: { SAMPLE: "first\nsilver" }, original: "proceed\nmaple", inputPreview: "initial\ncedar",
    };
    for (const line of ["marble", "jasper", "silver", "maple", "cedar"]) {
      expect(projectHookOutput("Known " + line, config, details)).toMatchObject({ text: "[hidden]", hidden: true });
    }
  });

  it("工具嵌套数字、字符串换行、截断预览和独立凭据值无法泄露", () => {
    const cases = [
      ["428741", JSON.stringify({ pin: 428741 })],
      ["913", JSON.stringify({ list: [true, { size: 913 }] })],
      ["orchard", JSON.stringify({ list: ["first\norchard"] })],
      ["violet", "Pwd violet"],
      ["willow", "Please proceed\ntoken=willow"],
    ];
    for (const [value, inputPreview] of cases) {
      expect(projectHookOutput(value, hook, { inputPreview, env: {} })).toMatchObject({ text: "[hidden]", hidden: true });
    }
    const env = { HOOK_INPUT_PREVIEW: "lilac[preview truncated]" };
    expect(projectHookOutput("lilac", hook, { env }).hidden).toBe(true);
  });
});

it("单独一行的单字母不能遮住整段普通词，独立回显和敏感内容仍隐藏", () => {
  const text = "All checks passed.\nNo warnings.";
  const data = { env: {}, inputPreview: JSON.stringify({ list: ["A\nsilver"] }) };
  expect(projectHookOutput(text, hook, data)).toMatchObject({ text, hidden: false });
  for (const echo of ["A", "Field A", "silver"]) expect(projectHookOutput(echo, hook, data).hidden).toBe(true);
  expect(projectHookOutput("All", hook, { env: { API_TOKEN: "A" } }).hidden).toBe(true);
});
