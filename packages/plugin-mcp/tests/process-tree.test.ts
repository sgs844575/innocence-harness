import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { StdioJsonRpcClient } from "../src/jsonrpc";

const fixture = fileURLToPath(new URL("./fixtures/echo-server.mjs", import.meta.url));

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

it("普通程序收到逐字的参数、指定目录、环境变量和原始标准输入", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "isolated service 独立目录 "));
  const script = [
    "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    "  const {id} = JSON.parse(line);",
    "  const result = { args:process.argv.slice(1), cwd:process.cwd(), sample:process.env.MCP_ARG_TEST, pid:process.pid };",
    "  console.log(JSON.stringify({jsonrpc:'2.0', id, result}));",
    "});",
  ].join("\n");
  const args = ["", "一 段文字", "a&b", "path with space\\", 'a\\"b', "ab' c", "%PATH%", "$(1+1)", "line\nbreak"];
  const sample = "SYNTHETIC_SAMPLE ' \" 中文 %PATH% ` $()";
  const client = new StdioJsonRpcClient({ command: process.execPath, args: ["-e", script, ...args], cwd, env: { MCP_ARG_TEST: sample } });
  const prior = process.cwd();
  try {
    await client.start();
    await expect(client.request("probe", {})).resolves.toEqual({ args, cwd, sample, pid: client.pid });
    expect(process.cwd()).toBe(prior);
  } finally {
    await client.dispose();
    await rmdir(cwd);
  }
});

it("启动时释放直接终止这次握手", async () => {
  const client = new StdioJsonRpcClient({ command: process.execPath, args: [fixture] });
  const start = client.start().catch(error => error);
  await client.dispose();
  expect(await start).toMatchObject({ kind: "disconnected" });
  expect(client.isExited).toBe(true);
});

it.each(["eof", "crash"])("stdio 父进程因 %s 自行退出，仍会回收未退出的后代", async mode => {
  const guard = await mkdtemp(join(tmpdir(), "isolated-server-"));
  const client = new StdioJsonRpcClient({
    command: process.execPath, args: [fixture], env: { MCP_FIXTURE_GUARD: guard, MCP_FIXTURE_EOF: mode === "eof" ? "1" : "" },
  });
  let child: number | undefined;
  try {
    await client.start();
    const result = await client.request<{ content: [{ text: string }] }>("tools/call", { name: "tree" });
    const match = /^parent=(\d+) child=(\d+)$/.exec(result.content[0].text);
    if (!match) throw new Error("Fixture did not report its processes.");
    const parent = Number(match[1]);
    child = Number(match[2]);
    expect(alive(parent)).toBe(true);
    expect(alive(child)).toBe(true);
    if (mode === "crash") await expect(client.request("tools/call", { name: "crash" })).rejects.toMatchObject({ kind: "disconnected" });
    else await client.dispose();
    await vi.waitFor(() => expect(alive(parent)).toBe(false));
    await vi.waitFor(() => expect(alive(child!)).toBe(false));
  } finally {
    // 夹具用独占临时目录作自退信号。即使断言失败也不按可能复用的 PID 杀进程。
    await rmdir(guard);
    await client.dispose();
    if (child) await vi.waitFor(() => expect(alive(child!)).toBe(false));
  }
}, 15_000);
