import { existsSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { stagingBootPaths } from "./staging-paths";

const { builtinRoot, kernelPath } = stagingBootPaths();

// 独立进程沿实际入口加载，阻止开发工作区的上级依赖掩盖分发缺项。
const resolver = `
  import path from "node:path";
  import { fileURLToPath } from "node:url";
  let root;
  export function initialize(value) { root = value; }
  export async function resolve(name, context, next) {
    const found = await next(name, context);
    if (found.url.startsWith("file:")) {
      const rel = path.relative(root, fileURLToPath(found.url));
      if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))
        throw new Error("Module outside distribution: " + name);
    }
    return found;
  }
`;

it.skipIf(!existsSync(kernelPath))("独立分发的扩展入口和授权配置校验只从分发目录解析", () => {
  const source = `
    import { register } from "node:module";
    import { pathToFileURL } from "node:url";
    import assert from "node:assert/strict";
    register("data:text/javascript," + encodeURIComponent(${JSON.stringify(resolver)}), { data: process.cwd() });
    const m = await import(pathToFileURL(process.argv[1]));
    assert.equal(typeof m.createMcpPlugin, "function");
    const auth = await import("@innocenceharness/harness-auth/config");
    assert.throws(() => auth.parseServerAuthorizationConfig({ callbackPort: -1 }));
    assert.deepEqual(auth.parseServerAuthorizationConfig({ scopes: ["read"] }), { scopes: ["read"] });
    console.log("loaded");
  `;
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", source,
    path.join(builtinRoot, "mcp", "dist", "index.js")], {
    encoding: "utf8", cwd: path.dirname(builtinRoot), windowsHide: true, stdio: "pipe",
  });
  expect(result.trim()).toBe("loaded");
});
