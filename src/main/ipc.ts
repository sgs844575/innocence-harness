import { registerInstructionIpc } from "./workspaceInstructions/ipc";
import { isPermissionResponseOptions } from "../shared/permissionRulesIpc";
import { registerConnectionIpc } from "./connections/ipc";
import { connectionRoots, registerMcpSettingsIpc } from "./mcpSettingsIpc";
// IPC surface — one handler per channel defined in src/shared/ipc.ts.
import { app, dialog, ipcMain, shell } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { IPC, isChatQuestionResponse, isPermissionChoice, type AttachmentPart, type MenuId } from "../shared/ipc";
import { registerBrowserIpc } from "./browserIpc";
import { registerMemoryIpc } from "./memoryIpc";
import { registerSkillSettingsIpc } from "./skillSettingsIpc";
import { registerSessionSearchIpc } from "./sessionSearchIpc";
import { registerFileWriteIpc } from "./fileWritesIpc";
import { registerShortcutIpc } from "./shortcutIpc";
import { shortcutSettings } from "./shortcutSettings";
import { createSessionSearch } from "./sessionSearch";
import { registerCommandSettingsIpc } from "./commandSettingsIpc";
import { registerHookHistoryIpc } from "./hookHistoryIpc";
import { registerHookSettingsIpc } from "./hookSettingsIpc";
import { registerWorkbenchIpc } from "./workbenchIpc";
import { registerSubagentSettingsIpc } from "./subagentSettingsIpc";
import { registerSubagentRunIpc } from "./subagentRunIpc";
import { registerPluginCatalogIpc } from "./pluginCatalogIpc";
import { registerEditorIpc } from "./editorIpc";
import { discoverExternalSkills, importSkill, type DiscoveredSkill } from "./skillDiscovery";
import { importAttachmentFromBytes, importAttachmentFromPath } from "./attachments";
import { discoverMcpFile, importMcpServers, parseMcpImport } from "./mcpImport";
import { authorizeWorkspaceRoot } from "./mcpAuthorization";
import { TaskIpcChannels } from "../shared/taskIpc";
import { registerAutomationIpc } from "./automationHostIpc";
import { registerPendingRequestsIpc } from "./pendingRequestsIpc";
import { registerBudgetIpc } from "./budgetHostIpc";
import { broadcastTheme, getTheme, setTheme } from "./theme";
import * as sessions from "./sessions";
import { registerPendingRecoveryIpc } from "./pendingRecoveryHostIpc";
import { registerTurnReviewIpc } from "./turnRestoreHostIpc";
import { estimateSessionCost } from "@innocenceharness/harness-electron";
import {
  getAgentModes,
  fileWriteHost,
  getCommittedHarnessSettings,
  assertSettingsReady,
  getTurnRestoreHost,
  getHarnessSettings,
  getPluginInventory,
  migrateAutomations,
  generateCommitMessage,
  listProviderModelsById,
  testProviderConnection,
  enrichProviderModels,
  pickWorkspace,
  listPendingQuestionCards,
  permissionActions,
  respondPermission,
  respondQuestion,
  acceptResend,
  pendingInputHost,
  pendingApprovalHost,
  setHarnessSettings,
  getSkillCatalog,
  hasRunningAgentTasks,
  stopChatTurn,
  isSessionRunning,
  cancelSubagentRun,
  listLiveSubagents,
  updateProviderApiKey,
  deleteChatSession,
  getBackgroundJobs,
  budgetHost,
  hookHistory,
  workspaceInstructions,
  extensionConnections,
  pendingRequests,
} from "./harnessGlue";
import type { HarnessSettingsPatch } from "../shared/settingsPatch";
import { popupMenu } from "./menu";
import { getMainWindow } from "./appWindow";
import { appDataRoot } from "./appDataRoot";
import { currentLogFile, logger } from "./logger";
import { toAppProcessMetrics } from "./processMetrics";
import { copyLogFiles } from "./exportLogs";
import { listWorkspaceDir, listWorkspaceFiles, readWorkspaceFile } from "./workspaceFiles";
import { readDocumentPreview } from "./documentPreview";
import { broadcastSessions, broadcastSidebar } from "./sessionEvents";
import { TaskIpcHandlers } from "./taskIpcHandlers";
import { createGitAdapter, type GitAdapter } from "@innocenceharness/task-git";
import { resolveTerminalFont } from "@innocenceharness/terminal-pty";
import { workspaceGitChangesStat, workspaceReviewFileDiff, workspaceReviewFiles } from "./workspaceReview";
import { workspaceGitGraph } from "./workspaceGitGraph";
import { workspaceGitCommit, workspaceGitPush, workspaceGitStageAll, workspaceGitSummary } from "./workspaceCommit";
import zhCN from "./locales/zh-CN.json";
import enUS from "./locales/en-US.json";
import { getDataRoot, setDataRoot } from "./dataRoot";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 落地页分支胶囊用的 Git 探测（懒加载单例；非仓库/异常 → null）。 */
let gitAdapter: GitAdapter | undefined;
async function detectWorkspaceGitBranch(root: string): Promise<string | null> {
  try {
    gitAdapter ??= createGitAdapter();
    const info = await gitAdapter.detect(root);
    return info.branch ?? null;
  } catch {
    return null;
  }
}

/** 分支面板：本地分支短名列表 + 当前分支（非仓库/失败 → null）。 */
async function workspaceGitBranchList(
  root: string,
): Promise<{ current: string | null; branches: string[] } | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", root, "branch", "--format=%(refname:short)"], { windowsHide: true });
    gitAdapter ??= createGitAdapter();
    const info = await gitAdapter.detect(root);
    return {
      current: info.branch ?? null,
      branches: stdout.split("\n").map((line) => line.trim()).filter(Boolean),
    };
  } catch {
    return null;
  }
}

/** 分支面板：检出（create=true 时先建）分支。失败回传 stderr 末行摘要。 */
async function workspaceGitCheckoutBranch(
  root: string,
  branch: string,
  create: boolean,
): Promise<{ ok: boolean; branch?: string; error?: string }> {
  const name = branch.trim();
  // execFile 不过 shell，但仍挡掉会被 git 当成选项的名字。
  if (name === "" || name.startsWith("-")) return { ok: false, error: "invalid branch name" };
  try {
    const args = create ? ["-C", root, "checkout", "-b", name] : ["-C", root, "checkout", name];
    await execFileAsync("git", args, { windowsHide: true });
    return { ok: true, branch: name };
  } catch (error) {
    const stderr =
      typeof error === "object" && error !== null && "stderr" in error
        ? String((error as { stderr: unknown }).stderr).trim()
        : "";
    return { ok: false, error: stderr.split("\n").pop() || "checkout failed" };
  }
}

/** Task IPC handlers — wired by registerTaskIpcHandlers after bridge composition. */
let taskHandlers: TaskIpcHandlers | undefined;

/**
 * Wires task IPC handlers after the TaskRuntimeBridge is created.
 * Called from the host composition root (harnessGlue / index.ts).
 */
export function registerTaskIpcHandlers(handlers: TaskIpcHandlers): void {
  taskHandlers = handlers;
}

function requireTaskHandlers(): TaskIpcHandlers {
  if (!taskHandlers) throw new Error("task bridge not wired yet");
  return taskHandlers;
}

export function registerIpcHandlers(): void {
  const needWindow = () => {
    const w = getMainWindow();
    if (!w) throw new Error("main window not ready");
    return w;
  };

  ipcMain.handle(IPC.appInfo, () => ({
    version: app.getVersion(),
    platform: process.platform,
    locale: app.getLocale(),
  }));

  ipcMain.handle(IPC.themeGet, () => getTheme());
  ipcMain.handle(IPC.themeSet, (_e, mode) => {
    setTheme(mode);
    broadcastTheme(needWindow());
  });

  // 自绘窗口控制（TitleBar 的最小化/最大化切换/关闭）。
  ipcMain.handle(IPC.windowMinimize, () => needWindow().minimize());
  ipcMain.handle(IPC.windowToggleMaximize, () => {
    const win = needWindow();
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.handle(IPC.windowClose, () => needWindow().close());
  ipcMain.handle(IPC.windowMaximizedGet, () => needWindow().isMaximized());

  // 顶栏应用菜单：进程监视器快照（映射在 processMetrics.ts）。
  ipcMain.handle(IPC.appMetrics, () => toAppProcessMetrics(app.getAppMetrics()));

  // 顶栏应用菜单「导出日志」：用户选目录后平铺复制应用数据根 logs 的日志文件。
  ipcMain.handle(IPC.appExportLogs, async () => {
    const picked = await dialog.showOpenDialog(needWindow(), {
      properties: ["openDirectory", "createDirectory"],
    });
    const target = picked.filePaths[0];
    if (picked.canceled || !target) return null;
    const exported = await copyLogFiles(path.join(appDataRoot(), "logs"), target);
    return exported > 0 ? { exported } : null;
  });

  // 常规设置「数据存储位置」：当前/默认数据根查询、目录选择、迁移并重启。
  ipcMain.handle(IPC.appGetDataRoot, () => getDataRoot());
  ipcMain.handle(IPC.appPickDirectory, async () => {
    const picked = await dialog.showOpenDialog(needWindow(), {
      properties: ["openDirectory", "createDirectory"],
    });
    const target = picked.filePaths[0];
    return picked.canceled || !target ? null : target;
  });
  ipcMain.handle(IPC.appSetDataRoot, (_e, parentDir: string) => {
    const review = getTurnRestoreHost();
    if (hasRunningAgentTasks()) return { ok: false, error: "Session busy" };
    const transition = () => review.transition(undefined, async () => {
      pendingApprovalHost.invalidate();
      if (!budgetHost.canTransfer()) return { ok: false, error: "Budget unavailable" };
      const result = await shortcutSettings.migrate(() => setDataRoot(parentDir));
      if (result.ok) await review.dispose();
      return result;
    });
    return budgetHost.migrate(() => migrateAutomations(() => pendingInputHost.migrate(transition)));
  });

  // 常规设置「终端字体」：生效字体解析（覆盖/系统终端探测；无 → null）。
  ipcMain.handle(IPC.terminalResolvedFont, () => resolveTerminalFont(getHarnessSettings()));

  ipcMain.handle(IPC.sessionsList, () => sessions.listSessions());
  ipcMain.handle(IPC.sessionRename, (_e, id: string, title: string) => {
    const session = sessions.renameSession(id, title);
    broadcastSessions();
    broadcastSidebar();
    return session;
  });
  ipcMain.handle(IPC.sidebarGet, () => sessions.getSidebarState());
  ipcMain.handle(IPC.sidebarArchive, (_e, id: string, archived: boolean) => {
    sessions.archiveSession(id, archived);
    pendingApprovalHost.invalidate(id);
    broadcastSidebar();
  });
  ipcMain.handle(IPC.sidebarPin, (_e, id: string, pinned: boolean) => {
    sessions.pinSession(id, pinned);
    broadcastSidebar();
  });
  ipcMain.handle(IPC.sidebarUnread, (_e, id: string, unread: boolean) => {
    sessions.markSessionUnread(id, unread);
    broadcastSidebar();
  });
  ipcMain.handle(IPC.sidebarReorder, (_e, container, orderedIds: string[]) => {
    sessions.reorderSessions(container, orderedIds);
    broadcastSidebar();
  });
  ipcMain.handle(IPC.sidebarMove, (_e, id: string, target, beforeId?: string) => {
    sessions.moveSession(id, target, beforeId);
    broadcastSidebar();
  });
  ipcMain.handle(IPC.sidebarContainersReorder, (_e, kind: "projects" | "groups", orderedIds: string[]) => {
    sessions.reorderSidebarContainers(kind, orderedIds);
    broadcastSidebar();
  });
  ipcMain.handle(IPC.sidebarGroupUpsert, (_e, group) => {
    sessions.upsertSidebarGroup(group);
    broadcastSidebar();
  });
  ipcMain.handle(IPC.sidebarGroupDelete, (_e, id: string) => {
    sessions.deleteSidebarGroup(id);
    broadcastSidebar();
  });
  ipcMain.handle(IPC.sidebarGroupCollapse, (_e, id: string, collapsed: boolean) => {
    sessions.setSidebarGroupCollapsed(id, collapsed);
    broadcastSidebar();
  });
  ipcMain.handle(IPC.sessionCreate, (_e, options?: { title?: string; workspaceRoot?: string; aux?: boolean }) => {
    const session = sessions.createSession({ title: options?.title, workspaceRoot: options?.workspaceRoot, aux: options?.aux });
    broadcastSessions();
    broadcastSidebar();
    return session;
  });
  ipcMain.handle(
    IPC.sessionFork,
    async (_e, id: string, options?: { upToMessageId?: string; worktree?: boolean }) => {
      // 入口可能先于运行状态打开；创建前复核，运行中拒绝分叉。
      if (isSessionRunning(id)) throw new Error("session is streaming");
      // M1 会话 fork：无效切口/父会话缺失返回 null，由渲染层提示。
      const session = await sessions.forkSession(id, options);
      if (session) {
        broadcastSessions();
        broadcastSidebar();
      }
      return session ?? null;
    },
  );
  registerInstructionIpc(getMainWindow, () => workspaceInstructions);
  registerConnectionIpc(() => getMainWindow()?.webContents, () => extensionConnections, connectionRoots);
  registerHookHistoryIpc(() => getMainWindow()?.webContents, () => hookHistory);
  registerPendingRequestsIpc(() => getMainWindow()?.webContents, () => pendingRequests);
  registerBudgetIpc(() => getMainWindow()?.webContents, () => budgetHost, () => getBackgroundJobs());
  ipcMain.handle(IPC.sessionDelete, async (_e, id: string) => {
    await deleteChatSession(id);
    broadcastSessions();
    broadcastSidebar();
  });
  ipcMain.handle(IPC.messagesList, (_e, sessionId: string) => sessions.listMessages(sessionId));
  registerPendingRecoveryIpc(() => getMainWindow()?.webContents, () => pendingInputHost, () => pendingApprovalHost);
  registerSessionSearchIpc(() => getMainWindow()?.webContents, () => createSessionSearch({ provisional: pendingInputHost.provisional }));
  registerFileWriteIpc(() => getMainWindow()?.webContents, () => fileWriteHost);
  registerShortcutIpc(getMainWindow);
  registerTurnReviewIpc(() => getMainWindow()?.webContents, () => getTurnRestoreHost());
  // 上下文容量指示器：按会话查当前计量快照（未水合先惰性水合；无 → null）。
  ipcMain.handle(IPC.contextUsageQuery, (_e, sessionId: string) => sessions.getContextUsage(sessionId));
  registerSubagentRunIpc(
    () => getMainWindow()?.webContents, () => listLiveSubagents(),
    (session, child, invocation) => cancelSubagentRun(session, child, invocation),
  );

  ipcMain.handle(IPC.chatSend, (_e, sessionId: string, text: string, userMessageId?: string, attachments?: AttachmentPart[]) => {
    needWindow();
    assertSettingsReady();
    const parts = Array.isArray(attachments) ? attachments : [];
    return pendingInputHost.send(sessionId, text, userMessageId, parts).then(({ messageId }) => {
      logger.info("chat:send", { sessionId, messageId, attachments: parts.length });
      return { messageId };
    });
  });

  // 附件导入：路径（资源管理器拖放/选择器）与字节（渲染层 File：粘贴/Web 拖
  // 放）。返回 canonical part + 预览 DTO；超限/不可读抛结构化错误由渲染层提示。
  ipcMain.handle(IPC.attachmentsImportPath, (_e, absPath: unknown) => {
    if (typeof absPath !== "string" || absPath.trim() === "") {
      throw new Error("attachments: invalid path");
    }
    return importAttachmentFromPath(absPath);
  });
  ipcMain.handle(IPC.attachmentsImportBytes, (_e, name: unknown, bytes: unknown) => {
    if (typeof name !== "string" || !(bytes instanceof Uint8Array)) {
      throw new Error("attachments: invalid payload");
    }
    return importAttachmentFromBytes(name, bytes);
  });

  // 编辑重发（替换语义）：主进程截断存储/转录并回退运行时历史后重开一轮；
  // 运行中/任务绑定/未知消息 id 抛错，由渲染层提示并回读存储恢复。
  // newMessageId 为渲染层乐观新气泡的 id，落账沿用同一 id（见 adoptMessageId）。
  ipcMain.handle(IPC.chatResend, async (_e, sessionId: string, fromMessageId: string, text: string, newMessageId?: string) => {
    needWindow();
    assertSettingsReady();
    const messageId = await acceptResend(sessionId, fromMessageId, text, newMessageId);
    broadcastSessions();
    broadcastSidebar();
    logger.info("chat:resend", { sessionId, messageId, fromMessageId });
    return { messageId };
  });

  ipcMain.handle(IPC.chatStop, (_e, sessionId: string) => {
    stopChatTurn(sessionId);
  });

  ipcMain.handle(IPC.chatPermissionRespond, async (_e, requestId: string, choice: unknown, options?: unknown) => {
    if (!isPermissionChoice(choice)) throw new Error("invalid permission choice");
    if (typeof requestId !== "string" || !isPermissionResponseOptions(choice, options)) {
      throw new Error("invalid permission response");
    }
    return options === undefined ? respondPermission(requestId, choice) : respondPermission(requestId, choice, options);
  });
  ipcMain.handle(IPC.chatPendingPermissions, (_e, sessionId: unknown) =>
    typeof sessionId === "string" ? permissionActions.listPending(sessionId) : []);
  ipcMain.handle(IPC.permissionRulePreview, (_e, requestId: unknown, kind: unknown) =>
    typeof requestId === "string" && (kind === "allow" || kind === "deny")
      ? permissionActions.preview(requestId, kind) : { ok: false, reasonCode: "invalid" });
  ipcMain.handle(IPC.permissionRulesList, (_e, sessionId: unknown) =>
    typeof sessionId === "string" ? permissionActions.list(sessionId) : { ok: false, reasonCode: "invalid" });
  ipcMain.handle(IPC.permissionRuleRevoke, (_e, sessionId: unknown, token: unknown) =>
    typeof sessionId === "string" && typeof token === "string"
      ? permissionActions.revoke(sessionId, token) : { ok: false, reasonCode: "invalid" });

  // 询问卡作答：载荷校验后直达 harnessGlue 的挂起问题注册表（未知 id 幂等）。
  ipcMain.handle(IPC.chatQuestionRespond, async (_e, requestId: string, response: unknown): Promise<void> => {
    if (!isChatQuestionResponse(response)) throw new Error("invalid question response");
    if (typeof requestId !== "string" || !await respondQuestion(requestId, response))
      throw new Error("Question unavailable");
  });

  // 询问卡回放：会话激活时拉取该会话仍挂起的问题卡（切会话回来补卡）。
  ipcMain.handle(IPC.chatPendingQuestions, (_e, sessionId: string) =>
    typeof sessionId === "string" && sessionId.trim() !== ""
      ? listPendingQuestionCards(sessionId)
      : [],
  );

  ipcMain.handle(IPC.workspacePick, () => pickWorkspace());

  ipcMain.handle(IPC.workspaceGitBranch, (_e, root: string) =>
    typeof root === "string" && root.trim() !== "" ? detectWorkspaceGitBranch(root.trim()) : null,
  );

  ipcMain.handle(IPC.workspaceGitChanges, (_e, root: string) =>
    typeof root === "string" && root.trim() !== "" ? workspaceGitChangesStat(root.trim()) : null,
  );

  ipcMain.handle(IPC.workspaceGitBranches, (_e, root: string) =>
    typeof root === "string" && root.trim() !== "" ? workspaceGitBranchList(root.trim()) : null,
  );

  ipcMain.handle(IPC.workspaceGitCheckout, (_e, root: string, branch: string, create?: boolean) =>
    typeof root === "string" && root.trim() !== "" && typeof branch === "string"
      ? workspaceGitCheckoutBranch(root.trim(), branch, create === true)
      : { ok: false, error: "invalid arguments" },
  );

  // Git 图谱对话框：全分支拓扑序提交数据（只读 git 查询，见 workspaceGitGraph.ts）。
  ipcMain.handle(IPC.workspaceGitGraph, (_e, root: string) =>
    typeof root === "string" && root.trim() !== "" ? workspaceGitGraph(root.trim()) : null,
  );

  // 更改页：全部暂存（含未跟踪文件）；失败回传结果对象，不抛到渲染层。
  ipcMain.handle(IPC.workspaceGitStageAll, (_e, root: string) =>
    typeof root === "string" && root.trim() !== ""
      ? workspaceGitStageAll(root.trim())
      : { ok: false, error: "invalid arguments" },
  );

  // 提交面板：AI 生成提交信息（无更改 → nothing to commit；模型/供应商失败 → error）。
  ipcMain.handle(IPC.workspaceGitCommitMessage, async (_e, root: string, includeUnstaged?: boolean) => {
    if (typeof root !== "string" || root.trim() === "") return { ok: false, error: "invalid arguments" };
    try {
      const summary = await workspaceGitSummary(root.trim(), { stagedOnly: includeUnstaged === false });
      if (summary === null) return { ok: false, error: "nothing to commit" };
      return { ok: true, message: await generateCommitMessage(summary) };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  });

  ipcMain.handle(IPC.workspaceGitCommit, async (_e, root: string, message: unknown, stageAll: unknown) => {
    if (typeof root !== "string" || !root.trim()) return { ok: false, error: "invalid arguments" };
    const result = await workspaceGitCommit(root.trim(), typeof message === "string" ? message : "", stageAll === true, {
      generate: generateCommitMessage,
    });
    if (!result.scopeError) return result;
    const locale = getHarnessSettings().locale || app.getLocale();
    const dictionary = locale.toLowerCase().startsWith("zh") ? zhCN : enUS;
    return { ok: false, error: dictionary[`commit.${result.scopeError}`] };
  });

  // 提交面板：推送（无上游时自动 --set-upstream origin HEAD）。
  ipcMain.handle(IPC.workspaceGitPush, (_e, root: string) =>
    typeof root === "string" && root.trim() !== "" ? workspaceGitPush(root.trim()) : { ok: false, error: "invalid arguments" },
  );

  // 侧栏文件树：目录列举 / 文件预览 / 全量清单（路径防护在 workspaceFiles.ts）。
  const validRoot = (root: unknown): root is string => typeof root === "string" && root.trim() !== "";
  ipcMain.handle(IPC.workspaceListDir, (_e, root: string, relDir: string) =>
    validRoot(root) && typeof relDir === "string" ? listWorkspaceDir(root.trim(), relDir) : [],
  );
  ipcMain.handle(IPC.workspaceReadFile, (_e, root: string, rel: string) => {
    if (!validRoot(root) || typeof rel !== "string" || rel.trim() === "") {
      throw new Error("workspace files: invalid arguments");
    }
    return readWorkspaceFile(root.trim(), rel);
  });
  ipcMain.handle(IPC.documentPreview, (_e, key: unknown) => readDocumentPreview(key));
  ipcMain.handle(IPC.workspaceListFiles, (_e, root: string) =>
    validRoot(root) ? listWorkspaceFiles(root.trim()) : [],
  );

  // 审查面板：改动文件列表与单文件 diff（只读 git 查询，见 workspaceReview.ts）。
  ipcMain.handle(IPC.workspaceGitReviewFiles, (_e, root: string, scope: unknown) =>
    typeof root === "string" && root.trim() !== ""
      ? workspaceReviewFiles(root.trim(), scope === "staged" ? "staged" : "unstaged")
      : null,
  );
  ipcMain.handle(IPC.workspaceGitReviewDiff, (_e, root: string, scope: unknown, relPath: string) =>
    typeof root === "string" && root.trim() !== "" && typeof relPath === "string" && relPath.trim() !== ""
      ? workspaceReviewFileDiff(root.trim(), scope === "staged" ? "staged" : "unstaged", relPath)
      : null,
  );

  registerBrowserIpc(() => getMainWindow()?.webContents);
  const editors = registerEditorIpc();
  registerMemoryIpc(editors.openFile);
  registerSubagentSettingsIpc();
  registerSkillSettingsIpc();
  registerCommandSettingsIpc();
  registerHookSettingsIpc();
  registerWorkbenchIpc();
  registerMcpSettingsIpc();
  registerPluginCatalogIpc(() => extensionConnections.revalidate());

  // 会话「…」菜单宿主动作：文件管理器打开目录 / 外部链接（仅 http(s)）。
  ipcMain.handle(IPC.hostRevealPath, async (_e, target: string) => {
    if (typeof target !== "string" || target.trim() === "") return;
    await shell.openPath(target.trim());
  });
  ipcMain.handle(IPC.hostOpenExternal, async (_e, url: string) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return;
    await shell.openExternal(url);
  });
  ipcMain.handle(IPC.sessionPaths, (_e, id: string) => ({
    taskPath: typeof id === "string" ? sessions.getSessionTranscriptPath(id) : null,
    logPath: currentLogFile(),
  }));

  ipcMain.handle(IPC.settingsGet, () => getCommittedHarnessSettings({ recover: true }));
  ipcMain.handle(IPC.settingsSet, (_e, next: HarnessSettingsPatch) => setHarnessSettings(next));
  ipcMain.handle(IPC.settingsApiKeySet, (_e, profileId: string, apiKey: string) =>
    updateProviderApiKey(profileId, apiKey),
  );
  // 插件清单投影：main 按当前 toggles 现算（无 boot 时阻塞到 boot 完成）。
  ipcMain.handle(IPC.pluginsList, () => getPluginInventory());
  // Agent 模式目录：manifest 直读 + 用户根扫描现算（无 boot 依赖）。
  ipcMain.handle(IPC.agentsModes, () => getAgentModes());
  // 技能目录（输入卡 / 补全）：内置常驻 + 缺省双根扫描现算；空 root = 仅用户根。
  ipcMain.handle(IPC.skillsList, (_e, root: unknown) =>
    typeof root === "string" ? getSkillCatalog(root) : getSkillCatalog(""),
  );
  registerAutomationIpc(() => getMainWindow()?.webContents);
  // 技能发现/导入：main 直连 discovery 模块（无会话状态，无需 boot）。
  ipcMain.handle(IPC.skillsDiscover, () =>
    getHarnessSettings().externalSkillDiscovery === false ? [] : discoverExternalSkills(),
  );
  ipcMain.handle(IPC.skillsImport, (_e, discovered: DiscoveredSkill) => {
    if (getHarnessSettings().externalSkillDiscovery === false) {
      throw new Error("external skill discovery is disabled");
    }
    return importSkill(discovered);
  });
  // MCP 标准格式导入：解析在 main 侧。text 非空 = 显式内容；text 为空 =
  // 渲染层无文件读权，main 代读 <root>/.mcp.json（发现文件一键导入流）。
  ipcMain.handle(IPC.mcpImport, async (_e, root: string, text: string) => {
    const authorizedRoot = await authorizeWorkspaceRoot(root, getHarnessSettings().workspaceRoot);
    const content = text || await fs.readFile(path.join(authorizedRoot, ".mcp.json"), "utf8");
    const parsed = parseMcpImport(content);
    const result = await importMcpServers(parsed.servers, authorizedRoot, parsed.invalid);
    if (result.imported.length) await extensionConnections.revalidate();
    return result;
  });
  ipcMain.handle(IPC.mcpDiscover, async (_e, root: string) =>
    discoverMcpFile(await authorizeWorkspaceRoot(root, getHarnessSettings().workspaceRoot)),
  );
  ipcMain.handle(IPC.settingsTestConnection, (_e, profileId: string, modelId: string) =>
    testProviderConnection(profileId, modelId),
  );
  ipcMain.handle(IPC.sessionCost, async (_e, sessionId: string) => {
    const { profiles } = await getCommittedHarnessSettings();
    return estimateSessionCost(sessions.listMessages(sessionId), profiles);
  });
  ipcMain.handle(IPC.settingsModelsList, async (_e, profileId: string) => {
    try {
      return await listProviderModelsById(profileId);
    } catch {
      // 提供方的异常可能带请求地址或凭据，界面使用本地化的拉取失败提示。
      throw new Error("Could not fetch models");
    }
  });
  ipcMain.handle(IPC.settingsEnrichModels, (_e, providerName: string, ids: string[], apiFormat?: unknown) =>
    enrichProviderModels(providerName, ids, apiFormat),
  );

  ipcMain.handle(IPC.menuPopup, (_e, id: MenuId) => {
    popupMenu(needWindow(), id);
  });

  // -- Task review/route/complete channels (Task 7) ------------------------
  // Each handler delegates to TaskIpcHandlers which validates the calling
  // session, resolves task/route ownership, and delegates mutations to the
  // TaskCommandPort.  The handlers are wired after bridge composition.
  ipcMain.handle(TaskIpcChannels.taskStart, (_e, req) => {
    if (pendingInputHost.busy(req?.sessionId) || workspaceInstructions.busy(req?.sessionId))
      throw new Error("Session busy");
    return getTurnRestoreHost().transition(req?.sessionId, () => requireTaskHandlers().start(req));
  });
  ipcMain.handle(TaskIpcChannels.taskGet, (_e, req) => requireTaskHandlers().getTask(req));
  ipcMain.handle(TaskIpcChannels.taskChanges, (_e, req) => requireTaskHandlers().changes(req));
  ipcMain.handle(TaskIpcChannels.taskChange, (_e, req) => requireTaskHandlers().changeTask(req));
  ipcMain.handle(TaskIpcChannels.taskCheckpoint, (_e, req) => requireTaskHandlers().checkpoint(req));
  ipcMain.handle(TaskIpcChannels.taskReview, (_e, req) => requireTaskHandlers().review(req));
  ipcMain.handle(TaskIpcChannels.taskRestore, (_e, req) => requireTaskHandlers().restore(req));
  ipcMain.handle(TaskIpcChannels.taskListRoutes, (_e, req) => requireTaskHandlers().listRoutes(req));
  ipcMain.handle(TaskIpcChannels.taskSwitchRoute, (_e, req) => requireTaskHandlers().switchRoute(req));
  ipcMain.handle(TaskIpcChannels.taskForkRoute, (_e, req) => requireTaskHandlers().forkRoute(req));
  ipcMain.handle(TaskIpcChannels.taskEditUserMessage, (_e, req) => requireTaskHandlers().editUserMessage(req));
  ipcMain.handle(TaskIpcChannels.taskRetryAssistant, (_e, req) => requireTaskHandlers().retryAssistant(req));
  ipcMain.handle(TaskIpcChannels.taskComplete, (_e, req) => requireTaskHandlers().complete(req));
  ipcMain.handle(TaskIpcChannels.taskApply, (_e, req) => requireTaskHandlers().applyAccepted(req));
  ipcMain.handle(TaskIpcChannels.taskResolveConflict, (_e, req) => requireTaskHandlers().resolveConflict(req));
  ipcMain.handle(TaskIpcChannels.taskValidate, (_e, req) => requireTaskHandlers().validate(req));
  ipcMain.handle(TaskIpcChannels.taskRecoveryWarnings, (_e, req) => requireTaskHandlers().recoveryWarnings(req));
  // Recovery retry (Task 12): renderer re-runs worktree/replay recovery.
  ipcMain.handle(TaskIpcChannels.taskRecover, (_e, req) => requireTaskHandlers().recover(req));
}
