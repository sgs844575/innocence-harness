import { existsSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const workflow = parse(readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8"));

describe("桌面发行流水线", () => {
  it("仅版本标签触发，构建无写入权限，发布等待验证完成", () => {
    expect(workflow.on).toEqual({ push: { tags: ["v[0-9]+.[0-9]+.[0-9]+"] } });
    expect(workflow.permissions).toEqual({ contents: "read" });
    const { build, publish } = workflow.jobs;
    expect(build.permissions).toBeUndefined();
    expect(build.if).toContain("!github.event.deleted");
    expect(publish.needs).toBe("build");
    expect(publish.permissions).toEqual({ contents: "write" });
    expect(build.steps[0].with["persist-credentials"]).toBe(false);
    expect(JSON.stringify(build)).not.toContain("secrets.");
    expect(JSON.stringify(publish)).not.toContain("actions/checkout");
    for (const step of [...build.steps, ...publish.steps]) {
      if (step.uses) expect(step.uses).toMatch(/^actions\/[a-z-]+@[a-f0-9]{40}$/);
      if (step.run) expect(step.run).not.toContain("${{");
    }
  });

  it("制作后验证同一份程序，发布前核对校验清单和远程标签", () => {
    const { build, publish } = workflow.jobs;
    const commands = JSON.stringify(build.steps);
    expect(commands).toMatch(/npm ci.*releaseAssets\.ts version.*npm run make.*npm run package:smoke.*tests\/packaged-exit.*releaseAssets\.ts stage.*7z\.exe t.*upload-artifact/);
    expect(commands).not.toMatch(/npm run package[" ]/);
    expect(JSON.stringify(publish.steps)).toMatch(/download-artifact.*sha256sum.*GITHUB_SHA.*gh release create.*--verify-tag/);
  });

  it("发布只允许向导程序、差分图、便携包、两套更新文件和校验清单", () => {
    const { build, publish } = workflow.jobs;
    expect(build.steps.at(-1).with).toMatchObject({ path: "out/release/", "if-no-files-found": "error" });
    expect(publish.steps[0].with["digest-mismatch"]).toBe("error");
    const command: string = publish.steps.at(-1).run;
    const names = command.match(/assets=\(([^)]+)\)/)?.[1]?.trim().split(/\s+/);
    expect(names).toEqual([
      '"InnocenceHarness-$version-win-x64.exe"',
      '"InnocenceHarness-$version-win-x64.exe.blockmap"',
      "latest.yml",
      '"InnocenceHarness-win32-x64-$version.zip"',
      '"InnocenceHarness-$version-full.nupkg"',
      "RELEASES",
    ]);
    expect(command).toContain("set -euo pipefail");
    expect(command).toContain('sha256sum "${assets[@]}" | cmp - SHA256SUMS');
    expect(command).toContain('gh release create "$GITHUB_REF_NAME" "${assets[@]}" SHA256SUMS');
    expect(command).not.toContain("InnocenceHarnessSetup.exe");
  });

  it("制作前加载真实插件并运行稳定性回归，制作后核验成品资源与窗口", () => {
    const steps: { run?: string; env?: Record<string, string>; if?: string; "continue-on-error"?: boolean }[] = workflow.jobs.build.steps;
    const index = (pattern: RegExp) => steps.findIndex((step) => pattern.test(step.run ?? ""));
    const stage = index(/npm run build:plugins/);
    const regression = index(/vitest run.*harness-agent-loop/);
    const make = index(/^npm run make -- --platform=win32 --arch=x64$/);
    const installer = index(/^node --experimental-strip-types scripts\/packaging\/verifyInstaller\.ts$/);
    const legacy = index(/^npm run make:legacy-feed$/);
    const resources = index(/verifyRuntimeResources\.ts/);
    const smoke = index(/npm run package:smoke/);
    const ui = index(/vitest run.*external-ui/);
    const exit = index(/vitest run.*packaged-exit/);
    const release = index(/releaseAssets\.ts stage/);
    const order = [stage, regression, make, installer, legacy, resources, smoke, ui, exit, release];
    for (const [i, step] of order.entries()) {
      expect(step).toBeGreaterThan(order[i - 1] ?? -1);
      expect(steps[step]?.["continue-on-error"]).not.toBe(true);
      expect(steps[step]?.if).toBeUndefined();
    }
    const command = steps[regression]!.run!;
    expect(command).not.toMatch(/passWithNoTests|--exclude|\|\|/);
    const filters = command.split(/\s+/).filter((value) => /^(src|packages)\//.test(value));
    expect(filters).toContain("src/main/appUpdate");
    for (const file of [
      "src/main/sessionHistoryRead.test.ts", "src/main/sessionDeletion.test.ts", "src/main/sessionFork.test.ts",
      "src/main/automationCancellation.integration.test.ts", "src/main/harnessGlue.settings.test.ts",
      "src/main/writeSettingsAtomic.test.ts", "src/main/settingsRecovery.test.ts", "src/main/manualAutomation.test.ts",
      "src/main/permissionPrecheck.integration.test.ts", "src/main/appUpdateFeed.test.ts", "src/main/appUpdateHost.test.ts",
      "src/main/appUpdateService.test.ts", "src/main/ipc.sidebar.test.ts", "packages/secure-storage-node/tests/private-path.test.ts",
      "packages/harness-electron/tests/runtime-appearance.test.ts", "packages/harness-electron/tests/runtime-turn-writes.test.ts",
      "packages/harness-electron/tests/modelCost.test.ts", "packages/harness-agent-loop/tests/invocation-correlation.test.ts",
      "packages/harness-agent-loop/tests/turn-usage.test.ts", "packages/harness-ai-runtime/tests/usage-coverage.test.ts",
      "packages/harness-ai-runtime/tests/missing-results.test.ts", "packages/harness-automation/tests/cancellation.test.ts",
      "packages/tools-fs/tests/readImage.test.ts", "packages/tools-fs/tests/readPdf.test.ts",
      "src/webview/src/App.modelCost.test.tsx", "src/webview/src/components/AutomationView.run.test.tsx",
      "src/webview/src/components/CallTraceDialog.test.ts",
      "src/webview/src/components/chat/toolPairing.test.ts", "src/webview/src/state/useChatStream.test.ts",
    ]) {
      expect(existsSync(new URL("../../" + file, import.meta.url)), file).toBe(true);
      expect(filters.some((filter) => file.startsWith(filter)), file).toBe(true);
    }
    const directory = workflow.jobs.build.env.INNOCENCEHARNESS_PACKAGE_DIR;
    expect(directory).toContain("InnocenceHarness-win32-x64");
    expect(steps[ui]?.env?.INNOCENCEHARNESS_TEST_EXTERNAL_UI_PACKAGE_DIR).toBe(directory);
  });
});
