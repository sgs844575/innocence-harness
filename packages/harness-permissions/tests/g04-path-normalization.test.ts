import { describe, expect, it } from "vitest";
import { PermissionEngine, type PermissionRequest } from "@innocenceharness/harness-permissions";

const meta = { readOnly: true, sideEffect: "none" as const };

function request(file: string): PermissionRequest {
  return {
    toolName: "Read",
    resource: { action: "read", kind: "path", scope: file },
    args: { path: file },
  };
}

async function resolvePath(workspaceRoot: string, file: string) {
  const seen: string[] = [];
  let grantCalls = 0;
  const engine = new PermissionEngine({
    mode: "ask",
    workspaceRoot,
    decider: {
      ask: async () => {
        grantCalls += 1;
        return "allowSession";
      },
    },
  });
  engine.addRules([
    {
      name: "observe normalized path",
      match: (call) => {
        seen.push(String(call.args.path));
        return "skip";
      },
    },
  ]);
  const resolution = await engine.resolve(request(file), meta);
  return { seen, resolution, grantCalls };
}

describe("permission path normalization", () => {
  it.each([
    ["Windows drive root", "D:/Work/Project", "D:/Work/Project/Docs/Guide.md", "Docs/Guide.md"],
    ["Windows backslash root", "D:\\Work\\Project", "./Docs/Guide.md", "Docs/Guide.md"],
    ["Windows explicit dot root", "D:/Work/Project", "D:/Work/Project/Other/../Docs/Guide.md", "Docs/Guide.md"],
    ["UNC root", "\\\\server\\share\\Project", "\\\\server\\share\\Project\\Docs\\Guide.md", "Docs/Guide.md"],
    ["POSIX root", "/work/Project", "/work/Project/Docs/Guide.md", "Docs/Guide.md"],
    ["POSIX dot-relative path", "/work/Project", "./Docs/Guide.md", "Docs/Guide.md"],
    ["POSIX mixed separators", "/work/Project", "Docs\\Guide.md", "Docs/Guide.md"],
  ])("preserves file case for %s", async (_label, root, file, expected) => {
    const { seen } = await resolvePath(root, file);

    expect(seen).toEqual([expected, expected]);
  });

  it("keeps a mixed-case relative path case-sensitive for matching", async () => {
    const { seen } = await resolvePath("/work/Project", "Docs/Guide.md");

    expect(seen).toEqual(["Docs/Guide.md", "Docs/Guide.md"]);
  });

  it("does not conflate case-distinct POSIX paths", async () => {
    const { seen } = await resolvePath("/work/Project", "Docs/guide.md");

    expect(seen).toEqual(["Docs/guide.md", "Docs/guide.md"]);
  });

  it("uses the target spelling under a case-only root difference on Windows", async () => {
    const { seen } = await resolvePath("d:/work/project", "D:/Work/Project/Docs/Guide.md");

    expect(seen).toEqual(["Docs/Guide.md", "Docs/Guide.md"]);
  });

  it("normalizes the root itself to a dot", async () => {
    const { seen } = await resolvePath("D:/Work/Project", "D:\\Work\\Project");

    expect(seen).toEqual([".", "."]);
  });

  it.each([
    ["Windows external path", "D:/Work/Project", "D:/Work/Other/Guide.md", "D:/Work/Other/Guide.md"],
    ["Windows parent escape", "D:/Work/Project", "../Other/Guide.md", "D:/Work/Other/Guide.md"],
    ["UNC external path", "\\\\server\\share\\Project", "\\\\server\\other\\Guide.md", "//server/other/Guide.md"],
    ["POSIX external path", "/work/Project", "/work/Other/Guide.md", "/work/Other/Guide.md"],
    ["POSIX parent escape", "/work/Project", "../Other/Guide.md", "/work/Other/Guide.md"],
  ])("keeps %s conservative and outside the workspace-relative namespace", async (_label, root, file, expected) => {
    const { seen } = await resolvePath(root, file);

    expect(seen).toEqual([expected, expected]);
  });

  it("does not mutate the persisted request arguments", async () => {
    const engine = new PermissionEngine({
      mode: "auto",
      workspaceRoot: "D:/Work/Project",
      decider: { ask: async () => "deny" },
    });
    const req = request("D:\\Work\\Project\\Docs\\Guide.md");

    await engine.resolve(req, meta);

    expect(req.args).toEqual({ path: "D:\\Work\\Project\\Docs\\Guide.md" });
  });
});
