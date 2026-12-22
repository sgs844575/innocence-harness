import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { createTraceAdapter } from "@innocenceharness/harness-electron";
import { copyLogFiles } from "./exportLogs";

describe("copyLogFiles", () => {
  it("平铺复制日志目录下的全部文件并返回数量", async () => {
    const logs = await mkdtemp(path.join(os.tmpdir(), "logs-src-"));
    const target = await mkdtemp(path.join(os.tmpdir(), "logs-dst-"));
    await writeFile(path.join(logs, "main-1.log"), "one", "utf8");
    await writeFile(path.join(logs, "main-2.log"), "two", "utf8");
    await mkdir(path.join(logs, "subdir")); // 子目录不复制

    await expect(copyLogFiles(logs, target)).resolves.toBe(2);
    await expect(readFile(path.join(target, "main-1.log"), "utf8")).resolves.toBe("one");
    await expect(readFile(path.join(target, "main-2.log"), "utf8")).resolves.toBe("two");
  });

  it("日志目录不存在时返回 0", async () => {
    const target = await mkdtemp(path.join(os.tmpdir(), "logs-dst-"));
    await expect(copyLogFiles(path.join(os.tmpdir(), "logs-missing-nope"), target)).resolves.toBe(0);
  });

  it("does not export spans regardless of whether telemetry produced one", async () => {
    for (const enabled of [false, true]) {
      const logs = await mkdtemp(path.join(os.tmpdir(), "logs-src-"));
      const target = await mkdtemp(path.join(os.tmpdir(), "logs-dst-"));
      await writeFile(path.join(logs, "main-1.log"), "ordinary log", "utf8");

      if (enabled) {
        const exporter = new InMemorySpanExporter();
        const provider = new NodeTracerProvider({
          spanProcessors: [new SimpleSpanProcessor(exporter)],
        });
        const telemetry = createTraceAdapter(provider.getTracer("test"));
        telemetry.startSessionRoute({
          sessionId: "SENTINEL-SPAN-CONTENT",
          routeId: "main",
        }).complete({ finishReason: "stop", aborted: false });
        expect(exporter.getFinishedSpans()).toHaveLength(1);
        await provider.shutdown();
      }

      await expect(copyLogFiles(logs, target)).resolves.toBe(1);
      expect(await readdir(target)).toEqual(["main-1.log"]);
      expect(await readFile(path.join(target, "main-1.log"), "utf8")).not.toContain("SENTINEL-SPAN-CONTENT");
    }
  });
});
