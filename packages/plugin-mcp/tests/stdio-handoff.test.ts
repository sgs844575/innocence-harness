import { existsSync, mkdirSync, renameSync } from "node:fs";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { StdioJsonRpcClient } from "../src/jsonrpc";
import { deferred, kernels } from "./connection-fixture";

const script = [
  "require('node:fs').writeFileSync(process.env.MCP_TEST_WITNESS, 'started', { flag: 'wx' });",
  "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
  "  const {id} = JSON.parse(line);",
  "  const result = { args:process.argv.slice(2), value:process.env.MCP_TEST_VALUE, cwd:process.cwd() };",
  "  if (id) console.log(JSON.stringify({jsonrpc:'2.0', id, result}));",
  "});",
].join("\n");

async function isolated() {
  const root = await mkdtemp(join(tmpdir(), "isolated startup "));
  const cwd = join(root, "work");
  const retired = join(root, "retired");
  const witness = join(root, "started");
  const wrapper = join(root, "launch.cmd");
  const entry = join(root, "inspect.cjs");
  mkdirSync(cwd);
  await writeFile(entry, script, "utf8");
  const config = { command: process.execPath, args: [entry], cwd, env: {
    MCP_TEST_WITNESS: witness, MCP_TEST_VALUE: "SYNTHETIC_PRIVATE_VALUE",
  } };
  const cleanup = async () => {
    for (const file of [entry, witness, wrapper]) await rm(file, { force: true });
    if (existsSync(retired)) await rmdir(retired);
    await rmdir(cwd);
    await rmdir(root);
  };
  return { config, root, cwd, retired, witness, wrapper, entry, cleanup };
}

describe.skipIf(process.platform !== "win32")("作业准备后、交付启动数据前", () => {
  it.each(["directory", "config"])("已变更的 %s 不能收到旧参数和环境", async mode => {
    const { config, root, cwd, retired, witness, cleanup } = await isolated();
    const env = kernels();
    const start = StdioJsonRpcClient.prototype.start;
    const launch = vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementationOnce(function (this: StdioJsonRpcClient) {
      const opening = start.call(this);
      if (mode === "directory") {
        renameSync(cwd, retired);
        mkdirSync(cwd);
      } else config.env.MCP_TEST_VALUE = "changed";
      return opening;
    });
    try {
      const owner = await env.mount({ root, options: { servers: { sample: config } } });
      expect(launch).toHaveBeenCalledOnce();
      expect(existsSync(witness)).toBe(false);
      expect(owner.get()).toBeUndefined();
      expect(owner.close).toHaveBeenCalledOnce();
    } finally {
      launch.mockRestore();
      await env.drain();
      await cleanup();
    }
  });

  it.each(["denied", "error", "released"])("重核 %s 时不发送，异常不带原始数据", async mode => {
    const { config, witness, cleanup } = await isolated();
    const checking = deferred();
    const decision = deferred<boolean>();
    const current = vi.fn(async () => {
      checking.resolve();
      if (mode === "error") throw new Error("SYNTHETIC_PRIVATE_VALUE");
      return decision.promise;
    });
    const client = new StdioJsonRpcClient(config, { current, closed: vi.fn(), toolsChanged: vi.fn() });
    try {
      const start = client.start().catch(error => error);
      await Promise.race([start, checking.promise]);
      expect(current).toHaveBeenCalledOnce();
      if (mode === "released") await client.dispose();
      decision.resolve(mode === "released");
      const result = await start;
      expect(result).toBeInstanceOf(Error);
      expect(String(result)).not.toContain("SYNTHETIC_PRIVATE_VALUE");
      expect(client.pid).toBeUndefined();
      expect(client.isExited).toBe(true);
      expect(existsSync(witness)).toBe(false);
    } finally {
      decision.resolve(false);
      await client.dispose();
      await cleanup();
    }
  });

  it("真实 .cmd 垫片通过复核后才会启动，参数与目录逐字交付", async () => {
    const { config, wrapper, entry, witness, cleanup } = await isolated();
    await writeFile(wrapper, '@echo off\r\n"%MCP_TEST_EXECUTABLE%" "%MCP_TEST_SCRIPT%" %*\r\n', "utf8");
    const args = ["normal", "two words", "a&b", "one|two", "中文"];
    const current = vi.fn(async () => !existsSync(witness));
    const client = new StdioJsonRpcClient({
      command: wrapper, cwd: config.cwd, args,
      env: { ...config.env, MCP_TEST_EXECUTABLE: process.execPath, MCP_TEST_SCRIPT: entry },
    }, { current, closed: vi.fn(), toolsChanged: vi.fn() });
    try {
      await client.start();
      await expect(client.request("probe", {})).resolves.toEqual({ args, cwd: config.cwd, value: config.env.MCP_TEST_VALUE });
      expect(current).toHaveBeenCalledOnce();
    } finally {
      await client.dispose();
      await cleanup();
    }
  });
});
