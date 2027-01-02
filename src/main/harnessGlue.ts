import { createInstructionAuthority } from "./workspaceInstructions/authority";
import { createInstructionHost, type InstructionHost } from "./workspaceInstructions/host";
import { instructionInspector } from "./pluginBoot/instructionAccess";
import { connectionAccessChanged, routeConnections } from "./connections/route";
// Harness glue — owns settings persistence, the HarnessRuntime instance and
// the permission-ask registry. This module is the host composition root: it
// resolves each agent session's plugin set, kernel scope and spine suite
// through the session composition (pluginBoot/sessionComposition.ts — the
// staging kernel/spine boot, the dual-root resolver, builtin plugin loading
// and per-session assembly live there), so the active set comes from staging
// manifest.json descriptors + resolvePluginSet (local copy) over project
// .innocence/plugins.yml + user settings toggles. The runtime's UI-bridge
// hooks live in runtimeHooks.ts.
import { createAutomationHost } from "./automationHost";
import { createBudgetHost, type BudgetHost } from "./budgetHost";
import { createBudgetStore } from "./budgetStore";
import { createLazyNotifySink } from "./notifySink";
import { createCommitMessageService, createStructuredOutputPort, type CommitMessageService } from "@innocenceharness/harness-ai-runtime";
import { normalizeApiFormat } from "@innocenceharness/harness-providers";
import { app, dialog, Notification, powerMonitor, shell } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { openSecureStorage } from "@innocenceharness/secure-storage-node";
import {
  DEFAULT_ROUTE_ID,
  HarnessRuntime,
  DEFAULT_SETTINGS,
  listModels,
  permissionSettingsChanged,
  type HarnessSettings as PkgSettings,
  type ModelInfo,
} from "@innocenceharness/harness-electron";
import { IPC, attachmentPartsOf, type AgentModeInfo, type ChatAutomationStartedEvent, type ChatMessage, type ChatQuestionEvent, type ChatQuestionResponse, type ModelConnectionResult, type PluginInventory, type SkillInfo } from "../shared/ipc";
import { createPendingInputHost } from "./pendingInputHost";
import { createPendingApprovalService, type PendingApprovalService } from "./pendingApprovalService";
import { createApprovalPlanner } from "./pluginBoot/approvalPlanner";
import { attachmentInputIssue, attachmentStore, createAttachmentResolver, validateAttachmentsForSend } from "./attachments";
import { attachmentModel } from "./attachmentModel";
import type { PluginBoot } from "./pluginBoot";
import { createSessionComposition } from "./pluginBoot";
import { matchModelCatalog, resolveCatalogModel } from "./modelCatalog";
import { classifyModelConnectionError, probeModelConnection } from "./modelConnection";
import { connectionSettingsSnapshot, resolveConnectionTarget } from "./modelConnectionTarget";
import { isWorktreeSession } from "./taskWorktreePredicate";
import { buildProviderFromSettings } from "./pluginBoot/sessionComposition";
import { sessionPrecheck } from "./sessionPrecheck";
import { detectProjectTraits, type ProjectFacts } from "./pluginBoot/projectTraits";
import { createHostTelemetry } from "./telemetry";
import { createRuntimeHooks, cancelPendingAsks, shutdownPendingAsks, type PendingPermissionRegistry } from "./runtimeHooks";
import { createPermissionActions } from "./permissionActions";
import { publishProjectRules } from "./pluginBoot/projectRules";
import {
  cancelPendingQuestions,
  createAskUserPort,
  pendingQuestionEvents,
  rejectPendingQuestions,
  type AskUserQueueRegistry,
  type PendingQuestionRegistry,
} from "./askUserPort";
import { createSendToTeammate } from "./teammatePort";
import { createConnectionHost, type ConnectionHost } from "./connections/host";
import { createConnectionInteraction } from "./connections/interaction";
import { accountTokensRoot, createMcpAuthorizationPort, type AccountAuthServiceDeps } from "./accountAuth";
import { sessionHasFinishedTurn, summarizeSessionUsage } from "./sessionUsage";
import * as sessions from "./sessions";
import { ensureSessionScratchDir, projectRootForRules, sessionScratchDir } from "./sessionScratch";
import { createTurnReviewCapture } from "./turnReviewCapture";
import { saveTurnReview, turnReviewSummary } from "./turnReviewQuery";
import { filterTurnReview } from "./turnReviewBoundary";
import { createTurnRestoreHost, type TurnRestoreHost } from "./turnRestoreHost";
import { appDataRoot } from "./appDataRoot";
import { getMainWindow } from "./appWindow";
import { computerActivity } from "./computerActivity";
import { broadcastTheme, setTheme } from "./theme";
import { logger } from "./logger";
import { hostShutdownGate } from "./shutdown";
import { broadcastSessions, broadcastSidebar, onSessionMetadataChanged } from "./sessionEvents";
import { createHookHistoryHost } from "./hookHistoryHost";
import { createPendingRequestsHost } from "./pendingRequestsHost";
import { createFileWriteHost, type FileWriteHost } from "./fileWritesHost";
import { FileWriteChannels } from "../shared/fileWrites";
import { createCredentialStore } from "./credentialStore";
import { createDesktopNotifier } from "./desktopNotify";
import { applyCloseToTray } from "./tray";
import { applyKeepAwake } from "./powerBlocker";
import { applyBrowserEnabled } from "./browserSession";
import { createBackgroundJobs, type BackgroundJobsFacade } from "./backgroundJobs";
import { getWorkbenchFocus, setWorkbenchFocus, type WorkbenchDiagnostic } from "./workbenchFocus";
import { diagnoseFocusedFile, diagnosticFingerprint } from "@innocenceharness/harness-diagnostics";
import { createLspService, type LspService } from "./lspService";

/** 跨源诊断指纹（进程内 TS 与 LSP 两路同口径去重）。 */
function workbenchFingerprint(note: WorkbenchDiagnostic): string {
  return `${note.code ?? ""}:${note.line}:${note.column}:${note.message}`;
}

/** 语言服务器面（语言服务器波）：settings 声明驱动的懒单例。 */
let lspService: LspService | undefined;
function getLspService(): LspService {
  lspService ??= createLspService({
    getPluginServers: (root) => settingsRecovery.ready
      ? sessionComposition.bundleLanguageServers(root, settings.pluginToggles)
      : Promise.resolve([]),
    getSettings: () => settings,
    log: (level, message) => logger[level](`lsp ${message}`),
  });
  return lspService;
}

/** 宿主关机：释放语言服务器子进程（幂等）。 */
export async function disposeLspRuntime(): Promise<void> {
  const service = lspService;
  lspService = undefined;
  await service?.disposeAll();
}

/** S4：渲染层工作台焦点上报入口（ipc.ts 的 code:focus-changed 消费）。 */
export function handleWorkbenchFocusNotice(notice: {
  taskId: string;
  relativePath: string;
  line?: number;
}): void {
  const binding = getTaskHandle(notice.taskId);
  if (!binding || typeof notice.relativePath !== "string" || !notice.relativePath.trim()) {
    return;
  }
  const task = getTaskBridge().get(notice.taskId);
  const workspaceRoot = task?.workspaceRoot;
  const current = getWorkbenchFocus();
  const notes = workspaceRoot ? diagnoseFocusedFile(workspaceRoot, notice.relativePath) : [];
  // Only newly seen fingerprints are forwarded; a repeated focus change does
  // not keep re-announcing the same compiler errors on every Read.
  const previous = current?.sessionId === binding.sessionId && current.file === notice.relativePath
    ? new Set((current.diagnostics ?? []).map(workbenchFingerprint))
    : new Set<string>();
  const diagnostics: WorkbenchDiagnostic[] = notes
    .filter((note) => !previous.has(diagnosticFingerprint(note)))
    .map((note) => ({ ...note, source: "TS" }));
  setWorkbenchFocus({
    sessionId: binding.sessionId,
    file: notice.relativePath,
    ...(typeof notice.line === "number" && notice.line > 0 ? { line: notice.line } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
  });
  // 语言服务器波：LSP 诊断异步并流——首份快照落定后并入仍指向同一文件
  // 的焦点状态（新指纹口径同上；面板已切走则丢弃）。
  if (!workspaceRoot) return;
  void getLspService().focusDiagnostics(workspaceRoot, notice.relativePath).then((lspNotes) => {
    const live = getWorkbenchFocus();
    if (!live || live.sessionId !== binding.sessionId || live.file !== notice.relativePath) return;
    const seen = new Set((live.diagnostics ?? []).map(workbenchFingerprint));
    const fresh = lspNotes
      .map((note) => ({ code: note.code, line: note.line, column: note.column, message: note.message, ...(note.severity ? { severity: note.severity } : {}), ...(note.source ? { source: note.source } : {}) }) satisfies WorkbenchDiagnostic)
      .filter((note) => !seen.has(workbenchFingerprint(note)));
    if (fresh.length === 0) return;
    setWorkbenchFocus({ ...live, diagnostics: [...(live.diagnostics ?? []), ...fresh] });
  }).catch(() => {/* LSP 焦点失败静默：TS 诊断已就位 */});
}
import { secureSettingsUpdate, setProfileCredential } from "./settingsCredentials";
import { toModelMirror, toSettingsMirror } from "./settingsMirror";
import { createSettingsMutationGate } from "./settingsMutationGate";
import { assertProfileIds, createSettingsRecovery } from "./settingsRecovery";
import { writeSettingsAtomic } from "./writeSettingsAtomic";
import { sessionCatalogKey } from "./sessionCatalogRevision";
import { applySettingsPatch } from "./settingsPatchMutation";
import type { HarnessSettingsPatch } from "../shared/settingsPatch";
import { currentTestOverrides } from "./testOverrides";
import {
  createTaskRuntimeBridge,
  resolveTaskWorkspaceRoot,
  taskPluginsForRoute,
  type TaskRuntimeBridge,
} from "./taskRuntimeBridge";
import { reduceTask } from "@innocenceharness/task-core";

let settings: PkgSettings = DEFAULT_SETTINGS;
const settingsMutationGate = createSettingsMutationGate();
const settingsRecovery = createSettingsRecovery({
  gate: settingsMutationGate,
  read: () => fs.readFile(settingsFile(), "utf8"),
  credentials: credentialStore,
  persist: persistSettings,
  logError: (message) => logger.error(message),
  publish: (snapshot) => { settings = snapshot; },
  onRecovered() {
    setTheme(settings.themeMode ?? "system");
    applyHostSettingsSideEffects();
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      broadcastTheme(win);
      win.webContents.send(IPC.pluginsChanged);
    }
  },
});
const pendingAsks: PendingPermissionRegistry = new Map();
// 只接受会话实际绑定的项目，不能把全局工作区或临时目录当作授权目标。
const permissionRoot = (sessionId: string) => projectRootForRules(sessions.getSession(sessionId)?.workspaceRoot);
export const permissionActions = createPermissionActions(pendingAsks, permissionRoot, (root, snapshot) => {
  // 文件已提交，订阅者发布失败也不能使旧票据继续有效。
  pendingApprovalHost.invalidate();
  publishProjectRules(root, snapshot);
});
const pendingQuestions: PendingQuestionRegistry = new Map();
// 会话内询问串行化尾链：同一会话一次只浮出一张卡（渲染层单卡 UI）。
const askQueues: AskUserQueueRegistry = new Map();

export const hookHistory = createHookHistoryHost({
  session: (id) => sessions.getSession(id),
  changed(revision) {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.hookHistoryChanged, revision);
  },
});

export const pendingRequests = createPendingRequestsHost({
  pendingAsks, pendingQuestions,
  session: (id) => sessions.getSession(id),
  archived: (id) => sessions.isSessionArchived(id),
  changed(revision) {
    const win = getMainWindow();
    extensionConnections.requestsChanged();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.pendingRequestsChanged, revision);
  },
});
const questionPorts: AccountAuthServiceDeps = {
  pendingQuestions, askQueues, requests: pendingRequests,
  send: sendChatQuestionEvent, sendSettled: sendChatQuestionSettled,
  questionAutoContinue: () => settings.questionAutoContinue === true,
  notify: (id) => desktopNotifier.notify("permission", id),
  tokensRoot: () => accountTokensRoot(appDataRoot()),
  openExternal: (url) => shell.openExternal(url),
  locale: () => settings.locale || app.getLocale(),
  log: (level, message) => logger[level](message),
};
export const extensionConnections: ConnectionHost = createConnectionHost({
  session: id => sessions.getSession(id),
  pending: () => pendingRequests.list().items,
  interaction: createConnectionInteraction(questionPorts),
  changed(revision) {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.connectionsChanged, revision);
  },
});
const releaseRequestMetadata = onSessionMetadataChanged(() => {
  if (pendingAsks.size || pendingQuestions.size) pendingRequests.refresh();
  fileWriteHost.refresh();
  hookHistory.refresh();
  extensionConnections.refresh();
});

/** 广播一张询问卡（主窗口 webContents；无窗口时仍挂起等待应答）。 */
function sendChatQuestionEvent(event: ChatQuestionEvent): void {
  const win = getMainWindow();
  if (win && !win.isDestroyed()) win.webContents.send(IPC.chatQuestion, event);
}

/** 广播询问落定（超时跳过/停止/关机等非渲染层落定；渲染层据此清卡）。 */
function sendChatQuestionSettled(requestId: string, sessionId?: string): void {
  const win = getMainWindow();
  if (win && !win.isDestroyed()) win.webContents.send(IPC.chatQuestionSettled, { requestId, sessionId });
}

/** 会话激活时回放：该会话仍挂起的问题卡（切会话回来补卡）。 */
export function listPendingQuestionCards(sessionId: string): ChatQuestionEvent[] {
  return pendingQuestionEvents(pendingQuestions, sessionId);
}

export const budgetHost: BudgetHost = createBudgetHost({
  storage: () => createBudgetStore(appDataRoot()),
  sessionCreatedAt: (id) => sessions.durableSessionCreatedAt(id),
  automationCreatedAt: (id) => automationHost.createdAt(id),
  matchesAutomation: (check, target) => automationHost.matchesBudget(check, target),
  settings: committedSettings,
  closing: () => hostShutdownGate.isShuttingDown(),
  changed(event) {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.budgetChanged, event);
  },
});

const automationHost: ReturnType<typeof createAutomationHost> = createAutomationHost({
  checkRun: budgetHost.checkRun,
  runtime: {
    send({ automationId, ...request }) {
      if (!automationId) throw new Error("Missing automation identity");
      return runtime.send(budgetHost.bind(request, { automationId }));
    },
  },
  async model() {
    await settingsMutationGate.waitForPending();
    const provider = await buildProviderFromSettings(await ensureBoot(), committedSettings());
    if (!("model" in provider)) throw new Error("Configured provider does not expose a model");
    return provider.model;
  },
  ready: (id) => taskScanReady && pendingInputHost.available(id),
  closing: () => hostShutdownGate.isShuttingDown(),
  resolve: (id) => pendingInputHost.resolve(id),
  binding: (id) => sessionTaskRoutes.get(id),
  route: (taskId, routeId) => getTaskBridge().getRoute(taskId, routeId),
  publish(event) {
    if (event) pendingApprovalHost.invalidate(event.sessionId);
    publishChatMessages(event);
  },
  changed(id) {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.automationsChanged, id);
  },
  review: (query) => turnReviewSummary(query, (record) => filterTurnReview(reviewRoots, record)),
  isIdle: (ms) => powerMonitor.getSystemIdleTime() * 1_000 >= ms,
  onActivity: (listener) => {
    powerMonitor.on("user-did-become-active", listener);
    return () => powerMonitor.removeListener("user-did-become-active", listener);
  },
  warn: (message, details) => logger.warn(message, details),
});

export const {
  startAutomationLifecycle, disposeAutomationLifecycle, generateAutomationCandidate, confirmAutomation,
  updateAutomation, setAutomationEnabled, deleteAutomation, listAutomations, triggerAutomation, runAutomationOnce,
  saveAutomation, automationHistory, locateAutomationRun, getAutomationTarget, migrate: migrateAutomations,
} = automationHost;
const manualAutomation = automationHost.manual;

function publishChatMessages(event?: ChatAutomationStartedEvent) {
  // 真实启动后才插入一对消息，保留当前输入框与聊天流顺序。
  if (event) {
    sessions.insertAutomationTurn(event.sessionId, event.index, event.prompt, event.assistant);
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      const messageOrder = sessions.listMessages(event.sessionId).map((message) => message.id);
      win.webContents.send(IPC.chatAutomationStarted, { ...event, messageOrder });
    }
  }
  broadcastSessions();
  broadcastSidebar();
}

// S1 后台作业（懒建）：会话走会话存储（blocked 后用户可选中继续对话），
// 暂存目录在 userData/background/<jobId>，通知复用 notify 汇，回复观察复用
// 4D 同一基础设施（增量镜像 + 错误旗标）。
let backgroundJobsFacade: BackgroundJobsFacade | undefined;
const backgroundNotifySink = createLazyNotifySink();
// A:58：后台作业会话登记（写隔离武装集）。会话 id 全局唯一，陈旧条目对新
// 会话惰性无害（id 不复用）；体积为字符串集，接受常驻。
const backgroundIsolatedSessions = new Set<string>();

/** 生产装配的后台作业面（IPC background:start 消费）。 */
export function getBackgroundJobs(): BackgroundJobsFacade {
  backgroundJobsFacade ??= createBackgroundJobs({
    locale: () => committedSettings().locale || app.getLocale(),
    defaultWorkspace: () => committedSettings().workspaceRoot,
    runtime: { send: (request) => runtime.send(budgetHost.bind(request, "background")) },
    createSession: (title, workspaceRoot, budget) => {
      if (!budgetHost.available()) throw new Error("Background work unavailable");
      const session = sessions.createSession({ title, workspaceRoot, bindScratch: !workspaceRoot });
      if (budget !== undefined) {
        const result = budgetHost.update({ target: { kind: "session", id: session.id }, expectedRevision: 0, policy: budget });
        if (!result.ok) {
          sessions.deleteSession(session.id);
          throw new Error("Unable to set background budget");
        }
      }
      backgroundIsolatedSessions.add(session.id);
      broadcastSessions();
      broadcastSidebar();
      return session;
    },
    // 与 chat:send 同形的落账（含广播），令钩子更新与侧边
    // 排序对后台回合同样生效。
    appendUserMessage: (sessionId, text) => {
      sessions.appendMessage(sessionId, {
        id: messageId(),
        role: "user",
        parts: [{ type: "text", text }],
        createdAt: Date.now(),
      });
      broadcastSessions();
      broadcastSidebar();
    },
    appendAssistantPlaceholder: (sessionId, assistantMessageId) => {
      sessions.appendMessage(sessionId, {
        id: assistantMessageId,
        role: "assistant",
        parts: [],
        createdAt: Date.now(),
        streaming: true,
      });
      broadcastSessions();
    },
    scratchRoot: () => path.join(appDataRoot(), "background"),
    // 退出窗口不通知：关机中止的运行会被判失败，此时免打扰。
    notify: (message) =>
      hostShutdownGate.isShuttingDown()
        ? Promise.resolve()
        : backgroundNotifySink.send(message),
    onNotifyError: (error) => logger.warn("background job notify failed", error),
    log: (level, msg, data) => logger[level](msg, data),
  });
  return backgroundJobsFacade;
}

let commitMessageService: CommitMessageService | undefined;

/** Git 提交信息生成：活动供应商模型 + 结构化输出端口（同 automation candidate 的惰性解析）。 */
export async function generateCommitMessage(context: string): Promise<string> {
  const provider = await buildProviderFromSettings(await ensureBoot(), settings);
  if (!("model" in provider)) throw new Error("configured provider does not expose a model");
  commitMessageService ??= createCommitMessageService(createStructuredOutputPort());
  return (await commitMessageService.generate({ model: provider.model, context })).message;
}

function settingsFile(): string {
  return path.join(appDataRoot(), "harness-settings.json");
}

function persistSettings(snapshot: PkgSettings): Promise<void> {
  return writeSettingsAtomic(settingsFile(), JSON.stringify(snapshot, null, 2));
}

function credentialsDir(): string {
  return path.join(appDataRoot(), "provider-credentials");
}

async function credentialStore() {
  return createCredentialStore(await openSecureStorage(credentialsDir(), { dirs: ["keys"] }));
}

// ---------------------------------------------------------------------------
// Plugin boot（内核化装载）
// ---------------------------------------------------------------------------

/** dev：仓库 staging 树；prod：打包 resources 下的同一布局（forge
 *  extraResource 把 build/dist/resources/{plugins,node_modules} 复制到
 *  resources/）。内核与脊柱经动态 import 装载（单实例），src/main 不再静态
 *  import vendor/kernel 的运行时值。插件协议接线（innocenceharness-plugin:// 的
 * 内置根）复用同一双分支，消除打包态 cwd 相对路径的 404。 */
export function bootPaths(): { kernelPath: string; builtinRoot: string } {
  const builtinOverride = currentTestOverrides(app.isPackaged).builtinPluginRoot;
  if (app.isPackaged) {
    const resources = process.resourcesPath;
    return {
      kernelPath: path.join(resources, "node_modules", "@innocenceharness", "kernel", "dist", "index.js"),
      builtinRoot: builtinOverride ?? path.join(resources, "plugins"),
    };
  }
  const staging = path.resolve(process.cwd(), "build", "dist", "resources");
  return {
    kernelPath: path.join(staging, "node_modules", "@innocenceharness", "kernel", "dist", "index.js"),
    builtinRoot: builtinOverride ?? path.join(staging, "plugins"),
  };
}

/** Session composition: the boot singleton (retry-on-failure), builtin
 *  plugin loading and per-session plugin assembly live in pluginBoot/
 *  sessionComposition (Electron-free, Node-testable); this module injects
 *  the Electron-side path/workspace/log ports. The teammate port factory
 *  closes over runtime/getTaskBridge() below — it only ever runs at session
 *  build time, long after both are initialized. */
const reviewRoots = { dataRoot: appDataRoot, cacheRoot: () => app.getPath("userData") };
const turnReviewCapture = createTurnReviewCapture(saveTurnReview, reviewRoots);
export const fileWriteHost: FileWriteHost = createFileWriteHost({
  session: id => sessions.readableSession(id),
  archived: id => sessions.isSessionArchived(id),
  workspace: route => routeWorkspace(route, true) ??
    (!route.taskId && !sessionTaskRoutes.has(route.sessionId) && !unverifiedTaskOwner(route.sessionId)
      ? sessionScratchDir(route.sessionId) : undefined),
  canNavigate: route => {
    const selected = sessionTaskRoutes.get(route.sessionId);
    return selected ? selected.taskId === route.taskId && selected.routeId === route.routeId
      : !route.taskId && route.routeId === DEFAULT_ROUTE_ID;
  },
  runs: listLiveSubagents,
  history: id => sessions.listSubagentHistory(id),
  changed(snapshot) {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(FileWriteChannels.onFileWrites, snapshot);
  },
});

export const workspaceInstructions: InstructionHost = createInstructionHost({
  ...reviewRoots,
  session: id => sessions.readableSession(id),
  sessions: () => sessions.listSessions(),
  verified: createInstructionAuthority(id => sessions.getSessionTranscriptPath(id)),
  worktreeDir: () => getTaskBridge().worktreeDir ?? path.join(getTaskStorageDir(), "worktrees"),
  transcript: (id, routeId) => sessions.runtimeTranscriptFileFor(id, routeId),
  ready: id => settingsRecovery.ready && !hostShutdownGate.isShuttingDown() &&
    (taskScanReady || sessions.createdInCurrentStore(id) || sessionTaskRoutes.has(id)),
  persistedTask: id => persistedTaskSessions.has(id),
  binding: id => sessionTaskRoutes.get(id),
  task: (task, route) => getTaskBridge().getRoute(task, route),
  fallback: () => committedSettings().workspaceRoot,
  blocked: id => !!restoreHost?.transitioning(id) || !!restoreHost?.busy(id) || pendingInputHost.busy(id),
  inspector: async root => instructionInspector(await ensureBoot(), root, committedSettings().pluginToggles),
});
const sessionComposition = createSessionComposition({
  currentSettings: committedSettings,
  callGate: budgetHost.gate,
  observeWrite: turnReviewCapture.observeWrite,
  writeLeases: fileWriteHost.writeLeases,
  bindWriteActivity: fileWriteHost.bind,
  storePreview: (bytes, mediaType) => attachmentStore().put(bytes, mediaType),
  getMemoryUserRoot: appDataRoot,
  getMemoryWorkspaceRoot: (runtimeRoot, identity) => identity
    ? (identity.taskId ? getTaskBridge().get(identity.taskId)?.workspaceRoot : sessions.getSession(identity.sessionId)?.workspaceRoot) ?? ""
    : runtimeRoot,
  computerActivity,
  isComputerEnabled: () => settings.computerEnabled !== false && settings.pluginToggles?.computer !== false,
  resolvePaths: bootPaths,
  getWorkspaceRoot: () => settings.workspaceRoot || undefined,
  getSystemLocale: () => app.getLocale(),
  getUserPluginRoot: () => currentTestOverrides(app.isPackaged).userPluginRoot ?? undefined,
  enableHmrWatcher: !app.isPackaged && process.env.NODE_ENV !== "production",
  createTeammatePort: (identity) =>
    createSendToTeammate(
      {
        runtime: {
          send: (request) => runtime.send(budgetHost.bind(request, "teammate")),
          isRouteRunning: (id, route) => runtime.isRouteRunning(id, route),
        },
        listTeammateRoutes: async (taskId) => [
          ...reduceTask(await getTaskBridge().listEvents(taskId)).routes.keys(),
        ],
      },
      identity,
    ),
  // ask_user 询问端口（绑定当次路由会话身份）：一轮提问 = 一次 chat:question
  // 推送 + pendingQuestions 挂起，渲染层作答/停止/超时经 askUserPort 落定；
  // 同一会话的提问串行（一次一张卡）。
  createAskUserPort: (identity) => createAskUserPort(questionPorts, identity),
  onPluginClientChange: (id) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.pluginsChanged, id);
  },
  // MCP 账号授权端口（交互式授权波）：同意卡复用 ask_user 的聊天问题卡
  // 面与同一 pendingQuestions 注册表（同会话串行）；令牌落 appDataRoot 下
  // 的 auth-tokens 加固存储；浏览器打开走系统默认浏览器。
  createMcpAuthorizer: (identity) => createMcpAuthorizationPort(questionPorts, identity),
  // reminders 工厂的会话状态端口（批次 4F）：两者都从会话存储现算（最小面
  // ——不另维护累计 Map）：runtimeHooks onCompleted 已把每轮 completion.usage
  // 写进消息，listMessages 惰性水合同一 transcript，读写同源。usage 逐轮求和
  // （每条助手消息的 usage 即该轮各步之和——loop 在发 done 前累加）；
  // continuation 以"已存在带 completion 的助手轮"判定（重建会话首轮恰为
  // transcript 种子的存储侧镜像）。
  getSessionUsage: (sessionId) => summarizeSessionUsage(sessions.listMessages(sessionId)),
  isContinuationSession: (sessionId) => sessionHasFinishedTurn(sessions.listMessages(sessionId)),
  // 宿主关机旗标（批次 5 修复 1）：before-quit 握手闸的查询面经组合根穿线
  // 到 hooks 工厂的 stop 面——关机态下 sessionStop 整面跳过，退出进程不再
  // 孵化钩子子进程（闸为 shutdown.ts 的进程级单例：组合根在 import 期构建，
  // 早于主入口注册 quit 处理器，getter 逐调用现读闸态）。
  isHostShuttingDown: () => hostShutdownGate.isShuttingDown(),
  log: (level, msg, data) => logger[level](msg, data),
});

function ensureBoot(): Promise<PluginBoot> {
  return sessionComposition.ensureBoot();
}

export async function getSubagentCatalog(): Promise<import("@innocenceharness/plugin-subagent").PresetCatalog> {
  const plugin = await (await ensureBoot()).importPlugin("subagent") as { catalog?: import("@innocenceharness/plugin-subagent").PresetCatalog };
  if (!plugin?.catalog) throw new Error("Subagent settings are unavailable.");
  return plugin.catalog;
}

/** Loads the management port through the same approved roots as session tools. */
export async function getMemoryFiles(): Promise<import("@innocenceharness/plugin-memory").MemoryFiles> {
  const plugin = await (await ensureBoot()).importPlugin("memory") as { files?: import("@innocenceharness/plugin-memory").MemoryFiles };
  if (!plugin?.files?.list || !plugin.files.read || !plugin.files.resolve) throw new Error("The memory plugin does not support file browsing.");
  return plugin.files;
}

/** App shutdown: unwinds the boot root (cascades into live route scopes).
 *  Never rejects — failures surface through the harness log. */
export async function disposePluginBoot(): Promise<void> {
  await sessionComposition.disposePluginBoot();
}

/** Bridge + storage dir for the host's task-runtime IPC composition (Task 12).
 *  惰性求值：启动早期才注入应用数据根（~/.innocence），模块加载期取值会
 *  钉死未初始化的回落根。 */
let taskStorageDirCache: string | undefined;
let taskBridgeCache: TaskRuntimeBridge | undefined;

export function getTaskBridge(): TaskRuntimeBridge {
  taskBridgeCache ??= createTaskRuntimeBridge({
    taskStorageDir: getTaskStorageDir(),
    log: (level, msg, data) => logger[level]("task bridge", { msg, data: String(data) }),
  });
  return taskBridgeCache;
}

export function getTaskStorageDir(): string {
  taskStorageDirCache ??= path.join(appDataRoot(), "tasks");
  return taskStorageDirCache;
}

const telemetry = createHostTelemetry({ enabled: () => settings.telemetryOptIn === true });

/** S2a：任务路由会话是否运行在宿主管理的工作树中（纯判定见
 *  taskWorktreePredicate——isolated 模式或有效根位于工作树存储目录下）。 */
function isTaskWorktreeSession(
  bridge: TaskRuntimeBridge,
  context: { taskId?: string; routeId: string },
): boolean {
  if (!context.taskId) return false;
  return isWorktreeSession(
    bridge.getRoute(context.taskId, context.routeId),
    path.join(getTaskStorageDir(), "worktrees"),
  );
}

/** A:95 工作树分叉会话：会话根位于 .innocence/worktrees/ 命名空间即视为
 *  隔离工作树会话（S2a 隔离纪律片段由此注入；父工作树因根切换天然禁入）。 */
function isForkWorktreeSession(sessionId: string): boolean {
  const root = sessions.getSession(sessionId)?.workspaceRoot ?? "";
  const normalized = root.replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/.innocence/worktrees/");
}

/** 桌面通知器（taskNotifications 设置）：回合完成/失败与权限请求在主窗口
 *  未聚焦时发系统通知；点击通知显示并聚焦主窗口。设置惰性读取，live 跟随
 *  设置变更；关机静默（退出窗口不通知，与后台作业同一纪律）。 */
const desktopNotifier = createDesktopNotifier({
  settings: () => settings,
  windowFocused: () => {
    const win = getMainWindow();
    return Boolean(win && !win.isDestroyed() && win.isFocused() && win.isVisible() && !win.isMinimized());
  },
  sessionTitle: (sessionId) => sessions.getSession(sessionId)?.title,
  appName: () => app.getName(),
  send: ({ title, body, silent }) => {
    if (hostShutdownGate.isShuttingDown()) return;
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title, body, silent });
    notification.on("click", () => {
      const win = getMainWindow();
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    });
    notification.show();
  },
});

function routeWorkspace(context: { sessionId: string; routeId: string; taskId?: string }, requireTask = false) {
  if (context.taskId) {
    const task = getTaskBridge().getRoute(context.taskId, context.routeId);
    if (task && task.sessionId === context.sessionId && task.taskId === context.taskId &&
        task.routeId === context.routeId && path.isAbsolute(task.workspaceRoot)) return task.workspaceRoot;
    if (requireTask) return;
    throw new Error("Task workspace unavailable");
  }
  if (unverifiedTaskOwner(context.sessionId) || sessionTaskRoutes.has(context.sessionId)) {
    if (requireTask) return;
    throw new Error("Task workspace unavailable");
  }
  return resolveTaskWorkspaceRoot(context.sessionId, {
    getSessionWorkspaceRoot: (id) => sessions.getSession(id)?.workspaceRoot || undefined,
    fallbackRoot: settings.workspaceRoot,
  }) || undefined;
}

const runtime = new HarnessRuntime({
  liveSettings: true,
  runWithTurn: turnReviewCapture.runWithTurn,
  inputRecord: workspaceInstructions.record,
  configurationKey: sessionCatalogKey,
  settings: committedSettings,
  // 动态步骤传入本次模型的图片能力。独立旧式调用缺少能力参数时才读取活动设置。
  resolveAttachment: createAttachmentResolver(activeModelVision),
  // 会话转写落盘端口：宿主持有 sessions/ 日期树布局（id → 文件映射由
  // 会话外观解析），主/路由文件、实时快照与终稿行都走同一解析。
  transcriptFileFor: sessions.runtimeTranscriptFileFor,
  // 主路由首次计量时恢复完整窗口和累计。尚无容量也须接续已派发的请求次数。
  contextUsageBaseFor: (sessionId) => sessions.getContextUsage(sessionId, { includeCacheOnly: true }) ?? undefined,
  telemetry,
  // Route scopes: every session build mounts into a fresh kernel scope below
  // the plugin-boot root (dynamic staging kernel) — session dispose unwinds
  // the whole scope; the root and sibling routes stay untouched.
  sessionScope: async () => (await ensureBoot()).createSessionScope(),
  // Route spines: every session build mounts the SAME spine suite the boot
  // loaded from the staging tree (dynamic module identities shared with the
  // disk-loaded capability plugins; one spine per process).
  sessionSpine: async () => (await ensureBoot()).spine,
  // Authoritative per-route workspace root: a live task's effective workspace
  // (the isolated worktree) wins, then the session-bound project root, then
  // settings — settings.workspaceRoot is never the sole task root. The last
  // stop for project-less sessions is a per-session scratch dir under
  // ~/.innocence/tmp/<sessionId> (created on demand), so fs/shell tools never
  // anchor to the process install dir; unsafe ids keep the in-package
  // fallback (settings root || process.cwd()).
  workspaceRootFor: async context => routeWorkspace(context) || await ensureSessionScratchDir(context.sessionId),
  forkRoute: (input) => getTaskBridge().forkRoute(input),
  // S2a 工作树会话判定：与 workspaceRootFor 同一谓词（isolated 模式或有效
  // 根位于任务工作树存储目录下），供 buildSession 驱动子代理片段注册。
  isolatedWorktreeFor: (context) =>
    isTaskWorktreeSession(getTaskBridge(), {
      taskId: context.taskId || undefined,
      routeId: context.routeId,
    }) || isForkWorktreeSession(context.sessionId),
  permissionClassifierFor: (snapshot) => sessionPrecheck(
    snapshot,
    async (current) => buildProviderFromSettings(await ensureBoot(), current, { callGate: budgetHost.gate(current) }),
    { log: (level, msg, data) => logger[level](msg, data) },
  ),
  // Project traits for the session's effective workspace: reads the root
  // package.json + directory listing + lockfiles, then derives the trait set
  // (pure detection lives in pluginBoot/projectTraits). Every read degrades
  // silently — a partially probed root yields partial facts, never a failed
  // session build.
  projectTraitsFor: async (workspaceRoot) => {
    const [pkgRaw, entries] = await Promise.all([
      // A non-object parse (array/primitive) degrades inside the detector:
      // every field is read optionally, so the cast needs no runtime guard.
      fs.readFile(path.join(workspaceRoot, "package.json"), "utf8")
        .then((text) => JSON.parse(text) as ProjectFacts["rootPackageJson"])
        .catch(() => undefined),
      fs.readdir(workspaceRoot, { withFileTypes: true })
        .then((dirents) => dirents.map((entry) => entry.name))
        .catch(() => [] as string[]),
    ]);
    const lockfiles = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb"]
      .filter((file) => entries.includes(file));
    return detectProjectTraits({
      platform: {
        os: process.platform,
        shell: process.platform === "win32" ? "cmd" : "bash",
      },
      rootPackageJson: pkgRaw,
      lockfiles,
      topEntries: entries,
    });
  },
  pluginsForSession: async (context) => [
    // S2a 工作树会话判定：任务路由的有效根 ≠ 用户根 = 工作树会话（隔离主
    // 路由与分叉路由皆命中；baseline 主路由两根相等不命中）。
    ...(await sessionComposition.composePlugins(
      context.workspaceRoot,
      context.settings.pluginToggles,
      context.settings,
      // 会话身份（批次 4E）：team 工厂的队友端口绑定到当次构建的路由会话。
      {
        sessionId: context.sessionId,
        routeId: context.routeId,
        ...(context.taskId ? { taskId: context.taskId } : {}),
      },
      {
        onReuse: context.onReuse,
        instructions: workspaceInstructions.surface(context),
        connections: routeConnections(extensionConnections, context, committedSettings,
          () => !hostShutdownGate.isShuttingDown() &&
            (routeWorkspace(context, true) ?? (!context.taskId && sessionScratchDir(context.sessionId))) === context.workspaceRoot),
        observeHooks: hookHistory.scope(context.sessionId, context.routeId, context.currentMessageId),
        authorization: { messageId: context.messageId, origin: context.origin, signal: context.buildSignal },
        isolatedWorktree: isTaskWorktreeSession(getTaskBridge(), context),
        workbenchFocus: () => getWorkbenchFocus(),
        backgroundIsolation:
          !context.taskId && backgroundIsolatedSessions.has(context.sessionId),
      },
    )),
    // Route-scoped task sessions get the change-capture middleware bound to
    // the live task's port; plain chat contexts contribute nothing.
    ...taskPluginsForRoute(getTaskBridge(), context),
  ],
  hooks: {
    ...createRuntimeHooks(
      pendingAsks,
      (kind, sessionId, options) =>
        desktopNotifier.notify(kind, sessionId, options),
      // questionAutoContinue：提问超时策略现读当前设置快照（5 分钟自动
      // 拒绝 vs 一直等待），不随会话构建快照冻结。
      () => settings.questionAutoContinue === true,
      permissionRoot,
      (id, messageId) => pendingInputHost.provisional(id, messageId),
      {
        closing: () => hostShutdownGate.isShuttingDown(),
        open: (...args) => pendingApprovalHost.lifecycle.open(...args),
        finished: (...args) => pendingApprovalHost.lifecycle.finished?.(...args),
      },
      pendingRequests,
    ),
  },
});

/** Loads persisted settings; call once at app start (idempotent). Runs
 *  before the window exists, so applying the theme needs no broadcast —
 *  the renderer pulls the resolved theme on load. */
export async function initHarness(): Promise<void> {
  await settingsRecovery.initialize();
  setTheme(settings.themeMode ?? "system");
  logger.info("harness initialized", { activeProfile: settings.activeProfileId });
}

export const assertSettingsReady = settingsRecovery.assertReady;

/** 设置读取失败时的默认值不能替用户开启自动更新。每次调度都重新检查恢复状态。 */
export function autoDownloadEnabled(): boolean {
  return settingsRecovery.ready && settings.autoDownloadUpdates !== false;
}

export function getHarnessSettings() {
  return toSettingsMirror(settings);
}

/** Serializes IPC reads behind pending mutations without recursively queuing from a mutation. */
export async function getCommittedHarnessSettings(options?: { recover: boolean }) {
  if (options?.recover && !settingsRecovery.ready) await settingsRecovery.retry();
  return settingsMutationGate.read(() => toSettingsMirror(committedSettings()));
}

function committedSettings(): PkgSettings {
  settingsRecovery.assertReady();
  return settings;
}

/** 插件清单投影（IPC plugins:list）：按当前 settings 现算——工作区取
 *  settings（空 = 无项目层），用户开关取 pluginToggles；每次调用重跑
 *  解析，设置写入后的重拉立即反映新状态。 */
export async function getPluginInventory(selectedWorkspace?: string): Promise<PluginInventory> {
  await settingsMutationGate.waitForPending();
  settingsRecovery.assertReady();
  const inventory = await sessionComposition.pluginInventory({
    workspaceRoot: (selectedWorkspace ?? settings.workspaceRoot) || undefined,
    userToggles: settings.pluginToggles,
  });
  return settings.computerEnabled === false
    ? inventory.map((entry) => entry.id === "computer" ? { ...entry, state: "disabled-by-config" as const, via: "user" as const } : entry)
    : inventory;
}

/** Agent 模式目录（IPC agents:modes）：staging manifest + 用户根扫描现算
 *  投影（去重合并、恒含 default 兜底）——与 getPluginInventory 同构，经
 *  sessionComposition 面现算，不缓存。 */
export function getAgentModes(): Promise<AgentModeInfo[]> {
  return sessionComposition.agentModes();
}

/** 技能目录（IPC skills:list）：内置常驻 + 缺省双根磁盘扫描现算投影（磁盘
 *  同名遮蔽内置、按名排序）——同 getAgentModes 形态现算，不缓存、不滤开关。 */
export async function getSkillCatalog(root: string): Promise<SkillInfo[]> {
  await settingsMutationGate.waitForPending();
  return sessionComposition.skillCatalog(root, settings);
}

/** 活跃模型的视觉能力（true=显式标记支持；false/undefined=unknown/否）。
 *  附件发送门控与模型步解析器共用同一口径（设置快照现读，随切换生效）。 */
export function activeModelVision(): boolean | undefined {
  return attachmentModel(settings).inputImage;
}

export async function setHarnessSettings(next: HarnessSettingsPatch) {
  // 在排队前判断，避免用读取失败期间生成的补丁覆盖刚刚恢复的设置。
  settingsRecovery.assertReady();
  return settingsMutationGate.enqueue(async () => {
    const previous = settings;
    const candidate = applySettingsPatch(settings, next);
    assertProfileIds(candidate);
    try {
      settings = await secureSettingsUpdate(previous, candidate, await credentialStore(), settingsRecovery.persist);
    } catch {
      throw new Error("Could not save settings");
    }
    if (permissionSettingsChanged(previous, settings) || next.pluginToggleChanges !== undefined) {
      pendingApprovalHost.invalidate();
    }
    runtime.refreshSettings(previous);
    if (next.pluginToggleChanges?.instructions !== undefined || previous.workspaceRoot !== settings.workspaceRoot)
      workspaceInstructions.invalidate();
    if (next.pluginToggleChanges !== undefined || connectionAccessChanged(previous, settings) ||
        previous.workspaceRoot !== settings.workspaceRoot) await extensionConnections.revalidate();
    const prevTheme = previous.themeMode ?? "system";
    const nextTheme = settings.themeMode ?? "system";
    if (nextTheme !== prevTheme) {
      setTheme(nextTheme);
      const win = getMainWindow();
      if (win && !win.isDestroyed()) broadcastTheme(win);
    }
    // 常规设置的主进程副作用（托盘/电源阻止）：无条件幂等应用。
    applyHostSettingsSideEffects();
    return toSettingsMirror(settings);
  });
}

/** 常规设置的主进程副作用：关闭到托盘（仅 Windows 建托盘）与阻止系统休
 *  眠。幂等——启动后（initHarness 之后）与每次设置提交后各应用一次。 */
export function applyHostSettingsSideEffects(): void {
  applyBrowserEnabled(settings.browserEnabled !== false);
  applyCloseToTray(settings.closeToTray === true);
  applyKeepAwake(settings.keepAwake === true);
}

/** 重启前使用运行时全量状态，不依赖当前活动会话或任务绑定。 */
export function hasRunningAgentTasks(): boolean {
  return runtime.hasRunningRoutes() || pendingInputHost.busy() || workspaceInstructions.busy() ||
    restoreHost?.busy() === true || budgetHost.busy();
}

/** 会话是否有存活回合（主路由 + 任务绑定路由；自动归档的排除条件）。 */
export function isSessionRunning(sessionId: string): boolean {
  if (workspaceInstructions.busy(sessionId) || restoreHost?.busy(sessionId) || pendingInputHost.busy(sessionId) || pendingInputHost.active(sessionId)) return true;
  if (runtime.isRouteRunning(sessionId)) return true;
  const binding = sessionTaskRoutes.get(sessionId);
  return binding !== undefined && runtime.isRouteRunning(sessionId, binding.routeId);
}

/** Stores a key in host storage and returns the complete settings projection. */
export async function updateProviderApiKey(profileId: string, apiKey: string) {
  settingsRecovery.assertReady();
  return settingsMutationGate.enqueue(async () => {
    const previous = settings;
    try {
      settings = await setProfileCredential(previous, profileId, apiKey, await credentialStore(), settingsRecovery.persist);
    } catch {
      throw new Error("Could not save provider key");
    }
    if (permissionSettingsChanged(previous, settings)) pendingApprovalHost.invalidate();
    runtime.refreshSettings(previous);
    if (connectionAccessChanged(previous, settings)) await extensionConnections.revalidate();
    return toSettingsMirror(settings);
  });
}

/** Fetches a platform's model list (runs in main, where network is available). */
export async function listProviderModels(
  profile: Pick<PkgSettings["profiles"][number], "kind" | "apiKey" | "baseURL">,
): Promise<string[]> {
  return listModels(profile);
}

/** Fetches a configured profile's models by id. */
export async function listProviderModelsById(profileId: string): Promise<string[]> {
  await settingsMutationGate.waitForPending();
  const profile = settings.profiles.find((candidate) => candidate.id === profileId);
  if (!profile) throw new Error("profile not found");
  return listProviderModels(profile);
}

/** 只读探测已提交且已水合的配置；目标与会话选择隔离，异常只回安全分类。 */
export async function testProviderConnection(
  profileId: string,
  modelId: string,
): Promise<ModelConnectionResult> {
  const snapshot = await settingsMutationGate.read(() => settings);
  const target = resolveConnectionTarget(snapshot, profileId, modelId);
  if (!target.ok) return { ok: false, code: target.code };
  try {
    const provider = await buildProviderFromSettings(await ensureBoot(), connectionSettingsSnapshot(snapshot, target));
    if (!("model" in provider) || provider.model.providerId !== target.profile.id || provider.model.modelId !== target.modelId) {
      return { ok: false, code: "unknown" };
    }
    return await probeModelConnection(provider.model);
  } catch (error) {
    return { ok: false, code: classifyModelConnectionError(error) };
  }
}

/**
 * 设置侧模型元数据补全（渲染层无法 import harness-electron）：cherry 预设层
 * 之上叠加模型清单插件（plugin-model-catalog，经批准双根装载）的按字段覆
 * 盖——拉取模型自动勾选配置与添加模型智能配置共用此口径。boot 装载失败
 * 按"无清单"降级（cherry 层照常），未命中两层 → 最小 fetch 对象（不再误标
 * preset）。
 */
export async function enrichProviderModels(providerName: string, ids: string[], format?: unknown): Promise<ModelInfo[]> {
  const apiFormat = normalizeApiFormat(format);
  let boot: Pick<PluginBoot, "importPlugin"> | undefined;
  try {
    boot = await ensureBoot();
  } catch {
    boot = undefined; // 清单层降级：cherry 层仍可用
  }
  return Promise.all(
    ids.map(async (id) => {
      const catalog = boot ? await matchModelCatalog(boot, id) : undefined;
      return toModelMirror({ name: providerName, apiFormat }, resolveCatalogModel(providerName, id, apiFormat, catalog));
    }),
  );
}

export async function pickWorkspace(): Promise<string> {
  const win = getMainWindow();
  if (!win) return "";
  const result = await dialog.showOpenDialog(win, {
    properties: ["openDirectory", "createDirectory"],
  });
  return result.canceled || result.filePaths.length === 0 ? "" : result.filePaths[0];
}

export const respondPermission = permissionActions.respond;

/** 迟到答复不产生副作用，窗口须区分已经撤卡与本次应答成功。 */
export async function respondQuestion(requestId: string, response: ChatQuestionResponse): Promise<boolean> {
  const pending = pendingQuestions.get(requestId);
  if (!pending) return false;
  return pending.finish(response) === true;
}

let nextMsg = 0;
const messageId = () => `msg_${Date.now().toString(36)}_${(nextMsg++).toString(36)}`;

/**
 * Session -> task-route binding (task:start / switchRoute / restart recovery
 * keep it current): a bound session's chat sends run task-scoped, so tool
 * effects are captured, checkpointed and reviewable — the P1 loop.
 */
const sessionTaskRoutes = new Map<string, { taskId: string; routeId: string }>();
const persistedTaskSessions = new Set<string>();
let taskScanReady = false;
let restoreHost: TurnRestoreHost | undefined;

/** 启动中的旧任务尚不能按普通项目处理。新建会话和已验证的任务路由各自独立。 */
function unverifiedTaskOwner(id: string) {
  return !sessionTaskRoutes.has(id) && (persistedTaskSessions.has(id) || (!taskScanReady && !sessions.createdInCurrentStore(id)));
}

export function setTaskScanReady(ready: boolean): void {
  taskScanReady = ready;
}

export function notePersistedTaskSession(sessionId: string): void {
  persistedTaskSessions.add(sessionId);
}

export function getTurnRestoreHost(): TurnRestoreHost {
  return restoreHost ??= createTurnRestoreHost({
    ...reviewRoots,
    fallbackRoot: () => committedSettings().workspaceRoot,
    unavailable: (id) => workspaceInstructions.busy(id) || pendingInputHost.busy(id) || !taskScanReady || hostShutdownGate.isShuttingDown() || !settingsRecovery.ready ||
      sessionTaskRoutes.has(id) || persistedTaskSessions.has(id) || runtime.isRouteRunning(id),
    mode: () => committedSettings().permissionMode,
    permissions: async () => (await ensureBoot()).spine.permissions,
    rules: (id) => runtime.routePolicyRules(id),
  });
}

export function assertRestoreIdle(sessionId?: string): void {
  if (workspaceInstructions.busy(sessionId) || restoreHost?.busy(sessionId)) throw new Error("File operation in progress");
}

/** Host-side binding port the task command service calls on task activation. */
export function bindSessionTaskRoute(sessionId: string, taskId: string, routeId: string): void {
  pendingApprovalHost.invalidate(sessionId);
  sessionTaskRoutes.set(sessionId, { taskId, routeId });
}

/** S4：按任务查句柄（taskId → sessionId 绑定，供工作台焦点上报解析会话）。 */
export function getTaskHandle(taskId: string): { sessionId: string } | undefined {
  const handle = getTaskBridge().get(taskId);
  return handle ? { sessionId: handle.sessionId } : undefined;
}

function pendingChanged(id: string) {
  const win = getMainWindow();
  if (win && !win.isDestroyed()) win.webContents.send(IPC.pendingRecoveryChanged, id);
}

export const pendingInputHost: ReturnType<typeof createPendingInputHost> = createPendingInputHost({
  nextId: messageId,
  vision: activeModelVision,
  inputLimits: () => attachmentModel(committedSettings()),
  mode: () => committedSettings().interactionMode ?? "queue",
  running: (id) => runtime.isRouteRunning(id, sessionTaskRoutes.get(id)?.routeId),
  unavailable: (id) => !settingsRecovery.ready || hostShutdownGate.isShuttingDown() ||
    unverifiedTaskOwner(id) || workspaceInstructions.busy(id) || !!restoreHost?.busy(id) || !!restoreHost?.transitioning(id),
  resolve(id) {
    const binding = sessionTaskRoutes.get(id);
    const taskId = binding?.taskId ?? "";
    const routeId = binding?.routeId ?? DEFAULT_ROUTE_ID;
    const route = binding && getTaskBridge().getRoute(taskId, routeId);
    const root = binding
      ? (route?.sessionId === id && route.taskId === taskId && route.routeId === routeId ? route.workspaceRoot : "")
      : sessions.requireSessionHistory(id).workspaceRoot || committedSettings().workspaceRoot || sessionScratchDir(id);
    return {
      taskId, routeId, workspaceRoot: root && path.isAbsolute(root) ? path.normalize(root) : "",
      background: !taskId && backgroundIsolatedSessions.has(id),
      recoverable: taskScanReady && !binding && !persistedTaskSessions.has(id),
    };
  },
  submit: (request) => {
    pendingApprovalHost.invalidate(request.sessionId);
    return pendingApprovalHost.run(request, () => runtime.send(budgetHost.bind(request)));
  },
  steered: (id) => manualAutomation.steered(id),
  withdrawn: manualAutomation.withdrawn,
  returned(event) {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.chatInputReturned, event);
  },
  publish(event) {
    if (event) manualAutomation.inserted(event.sessionId, event.index);
    publishChatMessages(event);
  },
  changed: pendingChanged,
});

export const pendingApprovalHost: PendingApprovalService = createPendingApprovalService({
  ...reviewRoots,
  closing: () => hostShutdownGate.isShuttingDown(),
  resolve: pendingInputHost.resolve,
  ordered: pendingInputHost.ordered,
  available: pendingInputHost.available,
  running: (id) => runtime.isRouteRunning(id) || pendingInputHost.active(id),
  changed: pendingChanged,
  mode: () => committedSettings().permissionMode,
  permissions: async () => (await ensureBoot()).spine.permissions,
  rules: (id) => runtime.routePolicyRules(id),
  planner: createApprovalPlanner({
    boot: ensureBoot, toggles: () => committedSettings().pluginToggles,
    recorded: (...args) => runtime.recordedTool(...args),
  }),
});

export function stopChatTurn(sessionId: string): void {
  cancelPendingAsks(pendingAsks, sessionId);
  cancelPendingQuestions(pendingQuestions, sessionId);
  runtime.stop(sessionId);
}

export function listLiveSubagents() {
  return runtime.listLiveSubagents();
}

/** 旧调用号不能作用于已经续跑的同一子代理。 */
export function cancelSubagentRun(sessionId: string, childId: string, parentInvocationId: string): boolean {
  return !!parentInvocationId && runtime.cancelSubagent(sessionId, childId, parentInvocationId);
}

/**
 * Edit-and-resend (replace semantics): truncates the edited message and
 * everything after it (store + rewritten transcript), rewinds the route's
 * in-memory history, then starts a fresh turn with the edited text. The
 * edited message's attachment parts are preserved verbatim onto the resent
 * turn (replace the text, keep the images). Guards: a running route and a
 * task-bound session both refuse — a live turn would race the rewind, and
 * the task layer's checkpoints cannot be rewound with the text layer.
 * `newMessageId` is the renderer's optimistic bubble id, adopted for the
 * persisted user message so a later resend can find it. Returns the new
 * assistant message id.
 */
function checkRewind(sessionId: string, fromMessageId: string, text: string) {
  assertSettingsReady();
  assertRestoreIdle(sessionId);
  if (hostShutdownGate.isShuttingDown() || restoreHost?.transitioning(sessionId)) throw new Error("Session unavailable");
  if (runtime.isRouteRunning(sessionId)) throw new Error("session is streaming");
  if (sessionTaskRoutes.has(sessionId) || persistedTaskSessions.has(sessionId)) throw new Error("task-bound session cannot rewind");
  if (unverifiedTaskOwner(sessionId)) throw new Error("Session unavailable");
  const { messages } = sessions.requireSessionHistory(sessionId);
  const original = messages.find((m) => m.id === fromMessageId);
  if (original?.role !== "user") throw new Error("message not found");
  if (!text.trim() && !attachmentPartsOf(original.parts).length) throw new Error("empty message");
  return original;
}

/** 涉及附件时，先复核对象和当前能力，再让旧队列失效及截断历史。 */
export function acceptResend(sessionId: string, fromMessageId: string, text: string, newMessageId?: string) {
  let verified: ChatMessage | undefined;
  return pendingInputHost.rewind(sessionId,
    async () => {
      verified = checkRewind(sessionId, fromMessageId, text);
      const parts = attachmentPartsOf(verified.parts);
      await validateAttachmentsForSend(parts, activeModelVision());
      assertResendInput(parts, text.trim());
    },
    () => commitResend(sessionId, fromMessageId, text, newMessageId, verified));
}

function assertResendInput(parts: ReturnType<typeof attachmentPartsOf>, text: string) {
  if (!parts.length) return;
  const limits = attachmentModel(committedSettings());
  const reason = attachmentInputIssue(parts, limits.inputImage, text, limits);
  if (reason) throw new Error(reason);
}

export function resendChatTurn(sessionId: string, fromMessageId: string, text: string, newMessageId?: string) {
  const original = checkRewind(sessionId, fromMessageId, text);
  if (attachmentPartsOf(original.parts).length) return acceptResend(sessionId, fromMessageId, text, newMessageId);
  return commitResend(sessionId, fromMessageId, text, newMessageId, original);
}

function commitResend(sessionId: string, fromMessageId: string, text: string, newMessageId: string | undefined, verified?: ChatMessage) {
  const original = checkRewind(sessionId, fromMessageId, text);
  if (original !== verified) throw new Error("message changed");
  const trimmed = text.trim();
  const preserved = attachmentPartsOf(original.parts);
  assertResendInput(preserved, trimmed);
  const rewind = sessions.truncateMessagesFrom(sessionId, fromMessageId);
  if (!rewind) throw new Error("message not found");
  runtime.rewindHistory(sessionId, rewind.keptUserTurns);
  sessions.appendMessage(sessionId, {
    id: sessions.adoptMessageId(sessionId, newMessageId),
    role: "user",
    parts: [...(trimmed ? [{ type: "text" as const, text: trimmed }] : []), ...preserved],
    createdAt: Date.now(),
  });
  return pendingInputHost.resend(sessionId, trimmed, preserved);
}

/** 转录与索引提交删除之后再解除任务绑定。失败时原会话仍须保留重发保护。 */
export async function deleteChatSession(sessionId: string): Promise<void> {
  assertRestoreIdle(sessionId);
  if (pendingInputHost.busy(sessionId)) throw new Error("Message submission in progress");
  pendingApprovalHost.invalidate(sessionId);
  await sessions.deleteAfterDispose(sessionId, async () => {
    stopChatTurn(sessionId);
    await runtime.dispose(sessionId);
  });
  sessionTaskRoutes.delete(sessionId);
  persistedTaskSessions.delete(sessionId);
  fileWriteHost.forget(sessionId);
}


/** Rejects every unanswered permission ask (app shutdown): pending turns
 *  must not block on dialogs that will never be answered. */
export async function rejectPendingPermissionAsks(): Promise<void> {
  pendingApprovalHost.dispose();
  await shutdownPendingAsks(pendingAsks, (id) => runtime.stop(id));
}

/** Skips every unanswered question card (app shutdown; same rule as asks). */
export function rejectAllPendingQuestions(): void {
  rejectPendingQuestions(pendingQuestions);
}

/** Releases every agent session's resources (app shutdown): aborts active
 *  runs, disposes all plugins (MCP child trees included). Never rejects. */
export async function disposeAllRuntime(): Promise<void> {
  pendingApprovalHost.dispose();
  await workspaceInstructions.dispose();
  await restoreHost?.dispose();
  try { await runtime.disposeAll(); }
  finally {
    releaseRequestMetadata();
    fileWriteHost.dispose();
    pendingRequests.dispose();
    hookHistory.dispose();
    await extensionConnections.dispose();
  }
  await budgetHost.dispose().catch(() => logger.warn("Budget settlement unavailable"));
  await pendingInputHost.settled();
}

/** Flushes and releases the host-owned tracing processors during app shutdown. */
export async function disposeTelemetry(): Promise<void> {
  await telemetry.dispose();
}

/** Releases every live task's runtime resources (app shutdown): watchers and
 *  worktree lease records. Worktrees survive restarts; explicit task
 *  deletion (destroyWorktree) runs only through the task flows. */
export async function disposeTaskRuntime(): Promise<void> {
  await getTaskBridge().disposeAll();
}

/** Route-bound terminals / code surfaces (Task 9/11): the authoritative
 *  per-route workspace root — the live handle first, then the persisted task
 *  state (restart recovery skips snapshot tasks, but their code panel and
 *  terminals still resolve). Renderer requests carry ids only, never paths. */
export async function resolveRouteWorkspaceRoot(
  taskId: string,
  routeId: string,
): Promise<string | undefined> {
  return getTaskBridge().durableRouteRoot(taskId, routeId);
}
