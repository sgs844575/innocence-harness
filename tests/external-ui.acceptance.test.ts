import fs from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { _electron as desktopDriver } from "playwright-core";
import { createMarketStore } from "../packages/harness-plugin-catalog/src/marketStore";
import { defaultPluginMarkets } from "../src/main/defaultPluginMarkets";
import { selectExternalUiRuntime, type ExternalUiRuntime } from "./externalUiRuntime";

type DesktopApp = Awaited<ReturnType<typeof desktopDriver.launch>>;
type DesktopWindow = Awaited<ReturnType<DesktopApp["firstWindow"]>>;

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = path.join(repoRoot, "tests", "fixtures", "external-ui-plugin");
const mainEntry = path.join(repoRoot, ".vite", "build", "main.js");
const stagingRoot = path.join(repoRoot, "build", "dist", "resources");
const stagedPluginRoot = path.join(stagingRoot, "plugins");
const requestedPackagedRuntimeDir = process.env.INNOCENCEHARNESS_TEST_EXTERNAL_UI_PACKAGE_DIR;
const packagedRuntimeDir = requestedPackagedRuntimeDir
  ? path.resolve(requestedPackagedRuntimeDir)
  : path.join(repoRoot, "out", "InnocenceHarness-win32-x64");
const apps: DesktopApp[] = [];
const tempRoots: string[] = [];
const runtimeDisabled = process.env.INNOCENCEHARNESS_TEST_EXTERNAL_UI_DISABLE_RUNTIME === "1";

function desktopRuntimeExecutable(): string | undefined {
  if (runtimeDisabled) return undefined;
  try {
    const packageDir = path.dirname(require.resolve("electron/package.json"));
    const executable = path.join(packageDir, "dist", process.platform === "win32" ? "electron.exe" : "electron");
    return existsSync(executable) ? executable : undefined;
  } catch {
    return undefined;
  }
}

const developmentExecutable = desktopRuntimeExecutable();
const executableName = process.platform === "win32" ? "InnocenceHarness.exe" : "InnocenceHarness";

function currentDevelopmentEntry(): string | undefined {
  if (!developmentExecutable || requestedPackagedRuntimeDir) return undefined;
  const main = statSync(mainEntry, { throwIfNoEntry: false });
  if (!main?.isFile()) return undefined;
  // 打包时可执行文件可能保留旧时间戳，以实际应用归档判断哪个构建更新。
  if (existsSync(path.join(packagedRuntimeDir, executableName))) {
    const archive = statSync(path.join(packagedRuntimeDir, "resources", "app.asar"), { throwIfNoEntry: false });
    if (archive?.isFile() && archive.mtimeMs >= main.mtimeMs) return undefined;
  }
  return developmentExecutable;
}

const runtimeSelection = selectExternalUiRuntime({
  defaultPackageDirectory: packagedRuntimeDir,
  developmentEntry: currentDevelopmentEntry(),
  executableName,
  isExecutable: (entry) => {
    try {
      const details = statSync(entry);
      return details.isFile() && (process.platform === "win32" || (details.mode & 0o111) !== 0);
    } catch {
      return false;
    }
  },
  requestedPackageDirectory: requestedPackagedRuntimeDir ? packagedRuntimeDir : undefined,
  runtimeDisabled,
});
const runtime = runtimeSelection.status === "available" ? runtimeSelection.runtime : undefined;
const runtimeReason = runtimeSelection.status === "unavailable" ? runtimeSelection.reason : undefined;

function hasGraphics(): boolean {
  if (process.platform === "win32" || process.platform === "darwin") return true;
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function runFixtureBuild(userRoot: string): Promise<void> {
  await execFileAsync(process.execPath, [path.join(fixtureDir, "build.mjs"), userRoot], { cwd: repoRoot });
}

async function prepareRoots(userRoot: string, builtinRoot: string, userData: string): Promise<void> {
  await fs.cp(stagedPluginRoot, builtinRoot, { recursive: true });
  await runFixtureBuild(userRoot);

  // 在临时配置中移除默认市场，避免打开插件设置时远程同步阻塞本地开关。
  const markets = createMarketStore(() => path.join(userData, "plugin-catalog", "marketplaces.json"), defaultPluginMarkets);
  await markets.read();
  await markets.write([]);
}

async function launchApp(runtime: ExternalUiRuntime, userRoot: string, builtinRoot: string, userData: string): Promise<DesktopWindow> {
  const args = [
    `--user-data-dir=${userData}`,
    ...(runtime.packaged ? ["--innocence-controlled-test"] : [mainEntry]),
  ];
  console.info(
    `[external-ui] runtime source=${runtime.source} packaged=${runtime.packaged} controlledTest=${args.includes("--innocence-controlled-test")} entry=${runtime.entry}`,
  );
  const app = await desktopDriver.launch({
    executablePath: runtime.entry,
    args,
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: userData,
      USERPROFILE: userData,
      INNOCENCEHARNESS_TEST_USER_PLUGIN_ROOT: userRoot,
      INNOCENCEHARNESS_TEST_BUILTIN_PLUGIN_ROOT: builtinRoot,
      INNOCENCEHARNESS_TEST_USER_DATA: userData,
      INNOCENCEHARNESS_TEST_MODE: "1",
      ELECTRON_ENABLE_LOGGING: "1",
    } as Record<string, string>,
  });
  apps.push(app);
  const page = await app.firstWindow();
  page.setDefaultTimeout(20_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  return page;
}

async function enterConversation(page: DesktopWindow): Promise<void> {
  const onboarding = page.getByRole("dialog", { name: /^(快速开始|Quick start)$/ });
  await onboarding.getByText(/^(跳过|Skip)$/).click();
  await onboarding.waitFor({ state: "detached" });

  // 只有会话页提供侧面板入口。通过真实桥接创建空会话，避免发起模型请求。
  const title = "Workspace session";
  await page.evaluate((title) => window.innocencecode.createSession({ title }), title);
  await page.getByTestId("full-sidebar").getByText(title, { exact: true }).click();
}

async function openDockHome(page: DesktopWindow): Promise<void> {
  const name = /^(侧面板|Side panel)$/;
  await page.getByRole("button", { name, pressed: false }).click();
  await page.getByRole("button", { name, pressed: true }).waitFor();
  await page.getByText(/^(打开标签页|Open a tab)$/).waitFor();
}

async function fixtureState(page: DesktopWindow) {
  return page.evaluate(async () => {
    const inventory = await window.innocencecode.getPluginInventory();
    return inventory.find((entry) => entry.id === "external-ui-fixture")?.state;
  });
}

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close().catch(() => app.process().kill());
  }
  for (const root of tempRoots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const graphicsAvailable = hasGraphics();
// 已安装开发运行时或显式指定了包时，缺失构建产物应使验收失败。
const buildRequired = !runtimeDisabled && Boolean(developmentExecutable || requestedPackagedRuntimeDir);
const acceptanceSkipReason = !graphicsAvailable
  ? "graphical environment unavailable (set DISPLAY/WAYLAND_DISPLAY for real desktop acceptance)"
  : buildRequired ? undefined : runtimeReason;
const acceptanceIt = acceptanceSkipReason === undefined ? it : it.skip;
if (acceptanceSkipReason !== undefined) {
  console.warn(`[external-ui] SKIP: ${acceptanceSkipReason}`);
}

describe("external UI plugin real Electron acceptance", () => {
  acceptanceIt("loads panel/settings through innocenceharness-plugin and revokes both after disabling the fixture", async () => {
    if (runtime === undefined) throw new Error(runtimeReason);
    if (!existsSync(stagedPluginRoot)) throw new Error(`staging plugin root missing: ${stagedPluginRoot}`);
    const userRoot = await tempDir("ic-external-ui-user-");
    const builtinRoot = await tempDir("ic-external-ui-builtin-");
    const userData = await tempDir("ic-external-ui-data-");
    await prepareRoots(userRoot, builtinRoot, userData);
    const page = await launchApp(runtime, userRoot, builtinRoot, userData);
    await enterConversation(page);
    expect(await fixtureState(page)).toBe("active");

    const panelLabel = /^fixture[.-]panel$/;
    const panel = page.getByRole("button", { name: panelLabel });
    const panelContent = page.getByText("Fixture panel content", { exact: true });
    const settings = page.getByTestId("full-sidebar").getByRole("button", { name: /^(设置|Settings)$/ });
    const sidebar = page.getByTestId("settings-sidebar");
    const section = sidebar.getByRole("button", { name: "fixture.settings", exact: true });
    const sectionContent = page.getByText("Fixture settings content", { exact: true });
    const plugins = sidebar.getByRole("button", { name: /^(插件|Plugins)$/ });

    await openDockHome(page);
    await panel.click();
    await panelContent.waitFor();

    await settings.click();
    await section.click();
    await sectionContent.waitFor();

    await plugins.click();
    const pluginSettings = page.getByTestId("plugin-settings");
    const name = /^(启用|Enable) External UI fixture$/;
    await pluginSettings.getByRole("switch", { name, checked: true }).click();
    await pluginSettings.getByRole("switch", { name, checked: false }).waitFor();
    expect(await fixtureState(page)).toBe("disabled-by-config");
    await section.waitFor({ state: "detached" });

    // 重新打开两处入口，防止只因切换视图而误判卸载成功。
    await sidebar.getByRole("button", { name: /^(返回工作区|Back to workspace)$/ }).click();
    await openDockHome(page);
    expect(await panel.count()).toBe(0);
    expect(await page.getByText(panelLabel).count()).toBe(0);
    expect(await panelContent.count()).toBe(0);

    await settings.click();
    await plugins.waitFor();
    expect(await section.count()).toBe(0);
    expect(await page.getByText("fixture.settings", { exact: true }).count()).toBe(0);
    expect(await sectionContent.count()).toBe(0);
  }, 90_000);
});
