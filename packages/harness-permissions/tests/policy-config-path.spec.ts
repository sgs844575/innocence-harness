import { describe, expect, it } from "vitest";
import { parseRuleSpec, rulesFromConfig } from "../src/policy-config";

const actualPlatform = process.platform;

function withPlatform(platform: string, run: () => void): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    run();
  } finally {
    Object.defineProperty(process, "platform", { value: actualPlatform, configurable: true });
  }
}

function pathVote(spec: string, value: string) {
  return parseRuleSpec(spec, "allow").match({ toolName: "Read", args: { path: value } });
}

describe("project path rule validation and platform case sensitivity", () => {
  it("keeps Windows path matching case-insensitive for existing lowercase rules", () => {
    withPlatform("win32", () => {
      expect(pathVote("Read(docs/guide.md)", "Docs/Guide.MD")).toBe("allow");
      expect(pathVote("Read(Docs/Guide.MD)", "docs/guide.md")).toBe("allow");
      expect(pathVote("Read(docs/*.md)", "Docs\\Guide.MD")).toBe("allow");
      expect(pathVote("Read(docs/guide.md)", "docs/other.md")).toBe("skip");
    });
  });

  it("keeps POSIX path matching case-sensitive", () => {
    withPlatform("linux", () => {
      expect(pathVote("Read(docs/guide.md)", "Docs/Guide.MD")).toBe("skip");
      expect(pathVote("Read(Docs/Guide.MD)", "docs/guide.md")).toBe("skip");
      expect(pathVote("Read(docs/*.md)", "docs/guide.md")).toBe("allow");
      expect(pathVote("Read(docs/*.MD)", "docs/guide.md")).toBe("skip");
      expect(pathVote("Read(docs/*.md)", "Docs/Guide.MD")).toBe("skip");
    });
  });

  it.each(["Read", "Write", "Edit", "read_file", "write_file", "edit_file"])(
    "rejects malformed %s path globs at parse time",
    (toolName) => {
      expect(() => parseRuleSpec(`${toolName}(docs/{guide,summary.md)`, "allow")).toThrow();
      expect(() => parseRuleSpec(`${toolName}(src/\\)`, "deny")).toThrow();
    },
  );

  it("does not apply path-glob validation to arbitrary command specs", () => {
    expect(() => parseRuleSpec("Bash(demo {)", "allow")).not.toThrow();
    expect(() => parseRuleSpec("Custom(demo {)", "deny")).not.toThrow();
  });

  it("restores lazy path matching for custom tool names and every path argument alias", () => {
    const rule = parseRuleSpec("Inspect(docs/**)", "allow");
    for (const key of ["path", "file_path", "filePath", "absolute_path"]) {
      expect(rule.match({ toolName: "Inspect", args: { [key]: "docs/guide.md" } })).toBe("allow");
    }
    expect(rule.match({ toolName: "Inspect", args: { path: "docs/guide.md" } })).toBe("allow");
    expect(rule.match({ toolName: "Other", args: { path: "docs/guide.md" } })).toBe("skip");
    expect(parseRuleSpec("Inspect(docs/**)", "deny").match({
      toolName: "Inspect",
      args: { path: "docs/blocked.md" },
    })).toBe("deny");
  });

  it("keeps custom path glob validation lazy until a path is matched", () => {
    const rule = parseRuleSpec("Inspect(docs/{guide,summary.md)", "allow");
    expect(() => rule.match({ toolName: "Inspect", args: {} })).not.toThrow();
    expect(() => rule.match({ toolName: "Inspect", args: { command: "demo-value" } })).not.toThrow();
    expect(() => rule.match({ toolName: "Inspect", args: { path: "docs/guide.md" } })).toThrow();
  });

  it("uses the command branch before lazy path fallback for non-file tools", () => {
    const rule = parseRuleSpec("Custom(demo)", "allow");
    expect(rule.match({ toolName: "Custom", args: { command: "demo --flag" } })).toBe("allow");
    expect(rule.match({ toolName: "Custom", args: { command: "demo", path: "other.md" } })).toBe("allow");
    expect(rule.match({ toolName: "Custom", args: { path: "demo" } })).toBe("allow");
    expect(rule.match({ toolName: "Custom", args: { path: "other.md" } })).toBe("skip");
  });

  it("matches known file tools only against their path when command text is incidental", () => {
    const rule = parseRuleSpec("Read(docs/guide.md)", "allow");
    expect(rule.match({
      toolName: "Read",
      args: { path: "docs/guide.md", command: "unrelated-command" },
    })).toBe("allow");
    expect(rule.match({
      toolName: "Read",
      args: { path: "docs/other.md", command: "docs/guide.md" },
    })).toBe("skip");
    expect(parseRuleSpec("Read(docs/guide.md)", "deny").match({
      toolName: "Read",
      args: { path: "docs/guide.md", command: "unrelated-command" },
    })).toBe("deny");
  });

  it("keeps valid legacy rules when another rule is parsed independently", () => {
    const validDeny = parseRuleSpec("Read(blocked.md)", "deny");
    const validAllow = parseRuleSpec("Read(docs/guide.md)", "allow");
    expect(validDeny.match({ toolName: "Read", args: { path: "blocked.md" } })).toBe("deny");
    expect(validAllow.match({ toolName: "Read", args: { path: "docs/guide.md" } })).toBe("allow");
    expect(() => rulesFromConfig({ allow: ["Read(docs/{broken.md)"] })).toThrow();
  });
});
