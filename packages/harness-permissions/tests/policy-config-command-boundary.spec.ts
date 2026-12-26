import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rulesFromConfig, type ProjectPermissionConfig } from "../src/policy-config";

function vote(
  config: ProjectPermissionConfig,
  call: { toolName: string; args: Record<string, unknown> },
) {
  const rules = rulesFromConfig(config);
  const votes = rules.map((rule) => rule.match(call));
  return {
    votes,
    // 与引擎相同的优先级：任一拒绝先于允许，均无意见时才询问。
    decision: votes.includes("deny") ? "deny" : votes.includes("allow") ? "allow" : "ask",
  };
}

const bash = (command: string) => ({ toolName: "Bash", args: { command } });
const allowPrefix: ProjectPermissionConfig = { allow: ["Bash(tool-subcmd)"] };
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

/** AC-8：边界不明时只收回前缀允许，不能改变普通命令、拒绝规则或路径规则。 */
describe("project command-prefix allow boundaries", () => {
  it.each([
    ["a plain command", "tool-subcmd"],
    ["a plain prefix with extra plain arguments", "tool-subcmd --label benign-value"],
    ["ordinary horizontal and leading/trailing whitespace", "  tool-subcmd   --label   benign-value  "],
    ["a plain command with a hyphenated executable", "./tools/demo-run --label benign-value"],
    ["a plain command with a dotted script path", "tool-subcmd ./fixtures/demo.input --label benign-value"],
    ["a plain wildcard-prefixed command", "tool-subcmd ./fixtures/demo.input --label benign-value"],
  ])("keeps the existing allow for %s", (_label, command) => {
    const spec = command.startsWith("./tools/")
      ? "Bash(./tools/demo-run)"
      : command.startsWith("tool-subcmd ./fixtures/")
        ? "Bash(tool-subcmd *)"
        : "Bash(tool-subcmd)";
    expect(vote({ allow: [spec] }, bash(command)).decision).toBe("allow");
  });

  it.each(["", " ", "   ", "\t"])(
    "does not let a blank or whitespace-only allow prefix match every command (%j)",
    (prefix) => {
      expect(vote({ allow: [`Bash(${prefix})`] }, bash("tool-subcmd --label benign-value")).decision).toBe(
        "ask",
      );
    },
  );

  it("keeps legacy bare Bash and exact path specs unchanged", () => {
    expect(vote({ allow: ["Bash"] }, bash("tool-subcmd && demo-value")).decision).toBe("allow");
    expect(vote({ allow: ["Read(docs/demo.md)"] }, { toolName: "Read", args: { path: "docs/demo.md" } }).decision).toBe(
      "allow",
    );
    expect(vote({ allow: ["Read(docs/demo.md)"] }, { toolName: "Read", args: { path: "docs/other.md" } }).decision).toBe(
      "ask",
    );
  });

  it("keeps plain wildcard matching without treating wildcard as a substring", () => {
    const config = { allow: ["Bash(tool-subcmd *)"] };
    expect(vote(config, bash("tool-subcmd fixture-a")).decision).toBe("allow");
    expect(vote(config, bash("tool-subcmd")).decision).toBe("ask");
    expect(vote(config, bash("tool-subcmd-extra fixture-a")).decision).toBe("ask");
  });

  it.each([
    ["a single-quoted token", "tool-subcmd 'benign value'"],
    ["a double-quoted token", 'tool-subcmd "benign value"'],
    ["an unterminated quote", "tool-subcmd 'benign-value"],
    ["an empty quoted token", "tool-subcmd ''"],
    ["a backslash escape", "tool-subcmd benign\\ value"],
    ["a trailing escape", "tool-subcmd benign-value\\"],
    ["an environment assignment before the command", "DEMO=benign tool-subcmd"],
    ["an environment expansion", "tool-subcmd $DEMO_VALUE"],
    ["a braced environment expansion", "tool-subcmd ${DEMO_VALUE}"],
    ["an arithmetic expansion", "tool-subcmd $((DEMO_VALUE))"],
    ["a parameter expansion with a default", "tool-subcmd ${DEMO_VALUE:-benign-value}"],
    ["a command substitution", "tool-subcmd $(demo-value)"],
    ["a legacy command substitution", "tool-subcmd `demo-value`"],
    ["an encoded separator", "tool-subcmd %3B%26%26%20demo-value"],
    ["a hexadecimal escape sequence", "tool-subcmd \\x3b demo-value"],
    ["a shell comment", "tool-subcmd # benign-value"],
    ["a logical-and separator", "tool-subcmd && demo-value"],
    ["a logical-or separator", "tool-subcmd || demo-value"],
    ["a pipeline", "tool-subcmd | demo-value"],
    ["a semicolon separator", "tool-subcmd ; demo-value"],
    ["an ampersand separator", "tool-subcmd & demo-value"],
    ["output redirection", "tool-subcmd > demo.out"],
    ["input redirection", "tool-subcmd < demo.in"],
    ["an append-redirection token", "tool-subcmd >>demo.out"],
    ["a file-descriptor redirection token", "tool-subcmd 2>demo.out"],
    ["a here-document", "tool-subcmd <<DEMO\nbenign-value\nDEMO"],
    ["an escaped separator", "tool-subcmd \\; demo-value"],
    ["a quoted separator", "tool-subcmd ';' demo-value"],
    ["a newline after the prefix", "tool-subcmd\ndemo-value"],
    ["a carriage return after the prefix", "tool-subcmd\rdemo-value"],
    ["a line continuation", "tool-subcmd \\\ndemo-value"],
    ["an absolute executable path", "/opt/demo/tool-subcmd --label benign-value"],
    ["a Windows executable path", "C:\\demo\\tool-subcmd --label benign-value"],
    ["a bare executable with an extension", "tool-subcmd.exe --label benign-value"],
    ["a dotted relative executable path", "./tool-subcmd --label benign-value"],
  ])("does not prefix-allow a command containing %s", (_label, command) => {
    expect(vote(allowPrefix, bash(command)).decision).toBe("ask");
  });

  it("does not prefix-allow when the rule itself contains an ambiguous argument", () => {
    expect(vote({ allow: ["Bash(tool-subcmd 'demo-value')"] }, bash("tool-subcmd 'demo-value'")).decision).toBe(
      "ask",
    );
    expect(
      vote({ allow: ["Bash(tool-subcmd $DEMO_VALUE)"] }, bash("tool-subcmd $DEMO_VALUE")).decision,
    ).toBe("ask");
    expect(vote({ allow: ["Bash(tool-subcmd $(demo-value))"] }, bash("tool-subcmd $(demo-value)")).decision).toBe(
      "ask",
    );
  });

  it("does not let malformed command args fall through to an allow", () => {
    expect(vote(allowPrefix, { toolName: "Bash", args: {} }).decision).toBe("ask");
    expect(vote(allowPrefix, { toolName: "Bash", args: { command: 7 } }).decision).toBe("ask");
  });

  it.each([
    ["a quoted denial prefix", "demo-denied 'benign value'"],
    ["a chained denial prefix", "demo-denied && demo-value"],
    ["a newline denial prefix", "demo-denied\ndemo-value"],
    ["a redirection denial prefix", "demo-denied > demo.out"],
    ["an expansion denial prefix", "demo-denied $(demo-value)"],
  ])("keeps the existing deny for %s", (_label, command) => {
    expect(vote({ deny: ["Bash(demo-denied)"] }, bash(command)).decision).toBe("deny");
  });

  it("keeps an executable-qualified deny literal and its priority over allow", () => {
    expect(vote({ deny: ["Bash(./demo-denied)"] }, bash("./demo-denied benign-value")).decision).toBe(
      "deny",
    );
    expect(vote({ deny: ["Bash(demo-denied)"] }, bash("./demo-denied && demo-value")).decision).toBe(
      "ask",
    );
    expect(
      vote(
        { allow: ["Bash(*)"], deny: ["Bash(./demo-denied)"] },
        bash("./demo-denied && demo-value"),
      ).decision,
    ).toBe("deny");
  });

  it("keeps bare deny and deny ordering unchanged", () => {
    expect(vote({ deny: ["Bash"] }, bash("tool-subcmd && demo-value")).decision).toBe("deny");
    expect(vote({ allow: ["Bash"], deny: ["Bash"] }, bash("tool-subcmd")).decision).toBe("deny");
  });

  it("keeps path rules and unknown tool calls independent of command parsing", () => {
    const pathCall = { toolName: "Read", args: { path: "docs/demo;guide.md" } };
    expect(vote({ allow: ["Read(docs/demo;guide.md)"] }, pathCall).decision).toBe("allow");
    expect(vote({ allow: ["Read(docs/*.md)"] }, pathCall).decision).toBe("allow");
    expect(vote(allowPrefix, pathCall).decision).toBe("ask");
    expect(vote({ allow: ["Bash"] }, { toolName: "Other", args: { command: "tool-subcmd" } }).decision).toBe(
      "ask",
    );
  });

  it("keeps a qualified allow literal rather than resolving an executable alias", () => {
    const config = { allow: ["Bash(./demo-run)"] };
    expect(vote(config, bash("./demo-run")).decision).toBe("allow");
    expect(vote(config, bash("./demo-other")).decision).toBe("ask");
  });

  it("does not resolve a directory symlink or junction alias to broaden its plain prefix", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "permission-command-alias-"));
    tempRoots.push(root);
    const realDir = path.join(root, "demo-run");
    const aliasDir = path.join(root, "demo-link");
    await fs.mkdir(realDir);
    // 仅创建并核对目录身份，不写入或执行任何命令；Windows 无特权时用 junction。
    try {
      await fs.symlink(realDir, aliasDir, "junction");
    } catch (error) {
      if (process.platform !== "win32") throw error;
      await fs.symlink(realDir, aliasDir, "dir");
    }
    expect(await fs.realpath(aliasDir)).toBe(await fs.realpath(realDir));

    const realPath = realDir.replace(/\\/g, "/");
    const aliasPath = aliasDir.replace(/\\/g, "/");
    const config = { allow: [`Bash(${realPath})`] };
    expect(vote(config, bash(`${realPath} --label benign-value`)).decision).toBe("allow");
    expect(vote(config, bash(`${aliasPath} --label benign-value`)).decision).toBe("ask");
    expect(vote({ allow: [`Bash(${aliasPath})`] }, bash(`${aliasPath} --label benign-value`)).decision).toBe(
      "allow",
    );
  });
});
