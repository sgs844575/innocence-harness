// QA 独立验证（G-17 · 第二轮）：F-8 声明服务名收集——auth-service /
// jwt-server / key-server / token-api 这类会被展示名过滤器丢弃的常见名
// 必须按声明标识原样收集（用户 config.json 与 bundle .mcp.json 两条来源），
// 停用/解析失败的声明仍在 declared 集合；未激活插件不贡献声明。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginInventory } from "../shared/ipc";
import { declaredMcpServices } from "./skillValidationEnvironment";
import { publicName } from "./connections/display";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-declarations-")); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

const input = () => ({
  workspaceRoot: path.join(root, "workspace"),
  userDataRoot: path.join(root, "app-data"),
  builtinRoot: path.join(root, "builtin"),
  pluginRoot: path.join(root, "plugins"),
});
const entry = (id: string, state: string) => ({ id, title: id, state, core: false, client: false, toggleable: true, via: "default" }) as PluginInventory[number];

describe("QA F-8 declared service identifiers survive collection", () => {
  it("keeps the four credential-shaped service names the display filter would drop", async () => {
    const names = ["auth-service", "jwt-server", "key-server", "token-api"];
    // 前提成立：展示名过滤器确实会丢弃这些名字（F-8 的根因）。
    for (const name of names) expect(publicName(name)).toBeUndefined();
    const c = input();
    await fs.mkdir(c.userDataRoot, { recursive: true });
    await fs.writeFile(path.join(c.userDataRoot, "config.json"), JSON.stringify({ mcpServers: Object.fromEntries(names.map((name) => [name, { command: "unused" }])) }), "utf8");
    const collected = await declaredMcpServices(c, [entry("mcp", "active")]);
    expect(collected.sort()).toEqual([...names].sort());
  });

  it("collects bundle-declared names including disabled and unparseable declarations, and skips inactive plugins", async () => {
    const c = input();
    const plugin = path.join(c.pluginRoot, "installed-tools");
    await fs.mkdir(plugin, { recursive: true });
    await fs.writeFile(path.join(plugin, "plugin.json"), JSON.stringify({ name: "tools" }), "utf8");
    await fs.writeFile(path.join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: {
      "auth-service": { command: "unused" },
      "jwt-server": { command: "unused", disabled: true },
      "key-server": { command: "" },
    } }), "utf8");
    const off = path.join(c.pluginRoot, "installed-off");
    await fs.mkdir(off, { recursive: true });
    await fs.writeFile(path.join(off, "plugin.json"), JSON.stringify({ name: "off" }), "utf8");
    await fs.writeFile(path.join(off, ".mcp.json"), JSON.stringify({ mcpServers: { "token-api": { command: "unused" } } }), "utf8");
    const collected = await declaredMcpServices(c, [entry("installed-tools", "active"), entry("installed-off", "disabled-by-config")]);
    expect(collected.sort()).toEqual(["auth-service", "jwt-server", "key-server"]);
  });

  it("returns no user declarations when the mcp plugin is inactive", async () => {
    const c = input();
    await fs.mkdir(c.userDataRoot, { recursive: true });
    await fs.writeFile(path.join(c.userDataRoot, "config.json"), JSON.stringify({ mcpServers: { "auth-service": { command: "unused" } } }), "utf8");
    expect(await declaredMcpServices(c, [])).toEqual([]);
    expect(await declaredMcpServices(c, [entry("mcp", "disabled-by-config")])).toEqual([]);
  });
});
