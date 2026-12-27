import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readProjectRules, updateProjectRule } from "./projectRuleStore";

const active = () => true;
const original = `{
  "counter": 9007199254740993,
  "custom": [0.123456789012345678901, {"offset": -0}, "9007199254740993"],
  "mcpServers": {"local": {"timeout": 1e400}},
  "permissions": {"allow": ["Read"], "limits": [1.000E-010, -9007199254740995]}
}`;

let root: string;
let file: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-rule-numbers-"));
  file = path.join(root, ".innocence", "config.json");
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, original, "utf8");
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(root, { recursive: true, force: true });
});

describe("项目规则配置的数字保真", () => {
  it.each([
    { op: "add", spec: "Edit", allow: ["Read", "Edit"] },
    { op: "remove", spec: "Read", allow: [] },
  ] as const)("$op 只修改指定规则，保留各层原始数字及类型", async ({ op, spec, allow }) => {
    const before = await readProjectRules(root);
    const saved = await updateProjectRule(root, before.version, { op, kind: "allow", spec, index: 0 }, active);
    expect(saved.allow).toEqual(allow);
    expect(await readProjectRules(root)).toEqual(saved);

    const raw = await fs.readFile(file, "utf8");
    const config = JSON.parse(raw, (_key, value: unknown, context?: { source?: string }) =>
      typeof value === "number" ? { number: context?.source } : value);
    expect(config).toEqual({
      counter: { number: "9007199254740993" },
      custom: [{ number: "0.123456789012345678901" }, { offset: { number: "-0" } }, "9007199254740993"],
      mcpServers: { local: { timeout: { number: "1e400" } } },
      permissions: { allow, limits: [{ number: "1.000E-010" }, { number: "-9007199254740995" }] },
    });
  });

  it("重复规则保留原始字节", async () => {
    const before = await readProjectRules(root);
    const saved = await updateProjectRule(root, before.version, { op: "add", kind: "allow", spec: "Read" }, active);
    expect(saved).toEqual(before);
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });

  it.each(["1e400", '{"permissions":9007199254740993}', '{"permissions":{"deny":[-0]}}'])(
    "数字出现在非法位置时拒绝写入 %s",
    async (invalid) => {
      await fs.writeFile(file, invalid, "utf8");
      await expect(updateProjectRule(root, "any", { op: "add", kind: "allow", spec: "Read" }, active))
        .rejects.toMatchObject({ code: "configInvalid" });
      expect(await fs.readFile(file, "utf8")).toBe(invalid);
    },
  );

  it("运行时不能按原文写出数字时保留原文件并报告写入失败", async () => {
    const before = await readProjectRules(root);
    vi.stubGlobal("JSON", { parse: JSON.parse, stringify: JSON.stringify });
    await expect(updateProjectRule(root, before.version, { op: "add", kind: "deny", spec: "Write" }, active))
      .rejects.toMatchObject({ code: "writeFailed" });
    expect(await fs.readFile(file, "utf8")).toBe(original);
    expect(await fs.readdir(path.dirname(file))).toEqual(["config.json"]);
  });
});
