import { McpSettingsChannels } from "../shared/mcpSettingsIpc";
// Preload — the only bridge between the sandboxed renderer and the main
// process. Exposes a minimal, typed API surface (contextBridge) with
// sandbox + contextIsolation and no Node in the renderer.
import { contextBridge, ipcRenderer } from "electron";
import { appUpdateChannels } from "../shared/appUpdateIpc";
import { MemoryIpcChannels } from "../shared/memoryIpc";
import { SubagentSettingsChannels } from "../shared/subagentIpc";
import { PluginCatalogChannels } from "../shared/pluginCatalogIpc";
import { SessionSearchChannels } from "../shared/sessionSearchIpc";
import { ShortcutChannels } from "../shared/shortcuts";
import { FileWriteChannels } from "../shared/fileWrites";
import { EditorIpcChannels } from "../shared/editorIpc";
import { IPC, type AgentModeInfo, type DiscoveredSkillMirror, type InnocenceCodeApi, type SkillInfo, type ThemeMode } from "../shared/ipc";
import {
  TaskIpcChannels,
  type TaskIpcApi,
  type TaskUiEvent,
  type TaskUiNotice,
} from "../shared/taskIpc";
import {
  CodeIpcChannels,
  type CodeIpcApi,
} from "../shared/codeIpc";
import {
  TerminalIpcChannels,
  type TerminalIpcApi,
  type TerminalExitEvent,
  type TerminalOutputEvent,
  type ShellTranscriptEvent,
  type DockTerminalExitEvent,
  type DockTerminalOutputEvent,
} from "../shared/terminalIpc";

function subscribe(channel: string, listener: (...args: never[]) => void): () => void {
  const wrapped = (_e: unknown, ...args: unknown[]) => (listener as (...a: unknown[]) => void)(...args);
  ipcRenderer.on(channel, wrapped as never);
  return () => ipcRenderer.removeListener(channel, wrapped as never);
}

const subscribeTask = <T>(channel: string, cb: (payload: T) => void): (() => void) =>
  subscribe(channel, cb as never);

import { SkillSettingsChannels as skillChannels } from "../shared/skillSettingsIpc";
import { CommandSettingsChannels as commandChannels } from "../shared/commandSettingsIpc";
import { HookSettingsChannels as hookChannels } from "../shared/hookSettingsIpc";
import { WorkbenchChannels as workbenchChannels } from "../shared/workbenchIpc";
const api: InnocenceCodeApi = {
  getShortcuts: () => ipcRenderer.invoke(ShortcutChannels.getShortcuts),
  fileWrites: () => ipcRenderer.invoke(FileWriteChannels.fileWrites),
  onFileWrites: (listener) => subscribe(FileWriteChannels.onFileWrites, listener as never),
  locateFileWrite: (sessionId, invocationId) => ipcRenderer.invoke(FileWriteChannels.locateFileWrite, sessionId, invocationId),
  saveShortcuts: (value) => ipcRenderer.invoke(ShortcutChannels.saveShortcuts, value),
  searchSessions: (request) => ipcRenderer.invoke(SessionSearchChannels.searchSessions, request),
  verifySearchHit: (query, hit) => ipcRenderer.invoke(SessionSearchChannels.verifySearchHit, query, hit),
  cancelSessionSearch: () => ipcRenderer.invoke(SessionSearchChannels.cancelSessionSearch),
  skillSettingsList: (target) => ipcRenderer.invoke(skillChannels.skillSettingsList, target),
  skillSettingsEnable: (target, id, enabled) => ipcRenderer.invoke(skillChannels.skillSettingsEnable, target, id, enabled),
  skillSettingsRemove: (target, id) => ipcRenderer.invoke(skillChannels.skillSettingsRemove, target, id),
  skillSettingsDiscover: (target) => ipcRenderer.invoke(skillChannels.skillSettingsDiscover, target),
  skillSettingsImport: (target, source) => ipcRenderer.invoke(skillChannels.skillSettingsImport, target, source),
  skillSettingsPlugins: (target) => ipcRenderer.invoke(skillChannels.skillSettingsPlugins, target),
  skillSettingsValidate: (target) => ipcRenderer.invoke(skillChannels.skillSettingsValidate, target),
  commandSettingsList: (target) => ipcRenderer.invoke(commandChannels.commandSettingsList, target),
  commandSettingsCreate: (target, input) => ipcRenderer.invoke(commandChannels.commandSettingsCreate, target, input),
  commandSettingsRemove: (target, id) => ipcRenderer.invoke(commandChannels.commandSettingsRemove, target, id),
  commandSettingsDiscover: (target) => ipcRenderer.invoke(commandChannels.commandSettingsDiscover, target),
  commandSettingsImport: (target, sourceFile) => ipcRenderer.invoke(commandChannels.commandSettingsImport, target, sourceFile),
  readHookHistory: (target, current) => ipcRenderer.invoke(IPC.readHookHistory, target, current),
  clearHookHistory: (request, current) => ipcRenderer.invoke(IPC.clearHookHistory, request, current),
  onHookHistoryChanged: (cb) => subscribe(IPC.hookHistoryChanged, cb as never),
  hookSettingsList: (target) => ipcRenderer.invoke(hookChannels.hookSettingsList, target),
  hookSettingsCreate: (target, hook) => ipcRenderer.invoke(hookChannels.hookSettingsCreate, target, hook),
  hookSettingsRemove: (target, index) => ipcRenderer.invoke(hookChannels.hookSettingsRemove, target, index),
  workbenchList: () => ipcRenderer.invoke(workbenchChannels.workbenchList),
  workbenchCreate: (name) => ipcRenderer.invoke(workbenchChannels.workbenchCreate, name),
  workbenchRemove: (id) => ipcRenderer.invoke(workbenchChannels.workbenchRemove, id),
  workbenchWatch: (id) => ipcRenderer.invoke(workbenchChannels.workbenchWatch, id),
  workbenchUnwatch: (id) => ipcRenderer.invoke(workbenchChannels.workbenchUnwatch, id),
  onWorkbenchChanged: (cb) => subscribe(workbenchChannels.workbenchChanged, cb as never),
  pluginCatalogSnapshot: (force?: boolean) => ipcRenderer.invoke(PluginCatalogChannels.pluginCatalogSnapshot, force === true),
  pluginMarketAdd: (source) => ipcRenderer.invoke(PluginCatalogChannels.pluginMarketAdd, source),
  pluginMarketRefresh: (id) => ipcRenderer.invoke(PluginCatalogChannels.pluginMarketRefresh, id),
  pluginMarketRemove: (id) => ipcRenderer.invoke(PluginCatalogChannels.pluginMarketRemove, id),
  pluginPreview: (source) => ipcRenderer.invoke(PluginCatalogChannels.pluginPreview, source),
  pluginInstall: (token) => ipcRenderer.invoke(PluginCatalogChannels.pluginInstall, token),
  pluginDiscard: (token) => ipcRenderer.invoke(PluginCatalogChannels.pluginDiscard, token),
  pluginUninstall: (id) => ipcRenderer.invoke(PluginCatalogChannels.pluginUninstall, id),
  pluginSetEnabled: (id, enabled) => ipcRenderer.invoke(PluginCatalogChannels.pluginSetEnabled, id, enabled),
  editorsList: (refresh) => ipcRenderer.invoke(EditorIpcChannels.editorsList, refresh),
  editorsSelect: (id) => ipcRenderer.invoke(EditorIpcChannels.editorsSelect, id),
  editorOpenWorkspace: (target) => ipcRenderer.invoke(EditorIpcChannels.editorOpenWorkspace, target),
  memoryWorkspaces: () => ipcRenderer.invoke(MemoryIpcChannels.memoryWorkspaces),
  instructionSessions: () => ipcRenderer.invoke(IPC.instructionSessions),
  readInstructions: (ref, mode) => ipcRenderer.invoke(IPC.readInstructions, ref, mode),
  instructionSources: (id) => ipcRenderer.invoke(IPC.instructionSources, id),
  pickInstructionFile: (id) => ipcRenderer.invoke(IPC.pickInstructionFile, id),
  previewInstructionImport: (id, file) => ipcRenderer.invoke(IPC.previewInstructionImport, id, file),
  decideInstructionImport: (ticket, decision) => ipcRenderer.invoke(IPC.decideInstructionImport, ticket, decision),
  listConnections: (target, current) => ipcRenderer.invoke(IPC.listConnections, target, current),
  retryConnection: (request) => ipcRenderer.invoke(IPC.retryConnection, request),
  connectionWorkspace: (target) => ipcRenderer.invoke(IPC.connectionWorkspace, target),
  onConnectionsChanged: (cb) => subscribe(IPC.connectionsChanged, cb as never),
  mcpSettingsWorkspaces: () => ipcRenderer.invoke(McpSettingsChannels.mcpSettingsWorkspaces),
  mcpSettingsList: (root) => ipcRenderer.invoke(McpSettingsChannels.mcpSettingsList, root),
  mcpSettingsSave: (root, name, entry, create) => ipcRenderer.invoke(McpSettingsChannels.mcpSettingsSave, root, name, entry, create),
  mcpSettingsImport: (root, text) => ipcRenderer.invoke(McpSettingsChannels.mcpSettingsImport, root, text),
  subagentWorkspaces: () => ipcRenderer.invoke(SubagentSettingsChannels.subagentWorkspaces),
  subagentCatalog: (target) => ipcRenderer.invoke(SubagentSettingsChannels.subagentCatalog, target),
  subagentSave: (target, preset, create) => ipcRenderer.invoke(SubagentSettingsChannels.subagentSave, target, preset, create),
  subagentRemove: (target, id) => ipcRenderer.invoke(SubagentSettingsChannels.subagentRemove, target, id),
  memoryFiles: (target) => ipcRenderer.invoke(MemoryIpcChannels.memoryFiles, target),
  memoryReadFile: (target, name) => ipcRenderer.invoke(MemoryIpcChannels.memoryReadFile, target, name),
  memoryOpenFile: (target, name, action) => ipcRenderer.invoke(MemoryIpcChannels.memoryOpenFile, target, name, action),
  getAppInfo: () => ipcRenderer.invoke(IPC.appInfo),
  getAppUpdate: () => ipcRenderer.invoke(appUpdateChannels.get),
  checkAppUpdate: () => ipcRenderer.invoke(appUpdateChannels.check),
  downloadAppUpdate: () => ipcRenderer.invoke(appUpdateChannels.download),
  installAppUpdate: () => ipcRenderer.invoke(appUpdateChannels.install),
  onAppUpdate: (cb) => subscribe(appUpdateChannels.changed, cb as never),
  getAppMetrics: () => ipcRenderer.invoke(IPC.appMetrics),
  exportLogs: () => ipcRenderer.invoke(IPC.appExportLogs),
  getDataRoot: () => ipcRenderer.invoke(IPC.appGetDataRoot),
  pickDirectory: () => ipcRenderer.invoke(IPC.appPickDirectory),
  previewDataRoot: (parentDir) => ipcRenderer.invoke(IPC.appPreviewDataRoot, parentDir),
  cancelDataRootPreview: () => ipcRenderer.invoke(IPC.appCancelDataRoot),
  onDataRootCopying: (listener) => subscribe(IPC.appCopyingDataRoot, listener as never),
  setDataRoot: (parentDir, token) => ipcRenderer.invoke(IPC.appSetDataRoot, parentDir, token),
  getTerminalFont: () => ipcRenderer.invoke(IPC.terminalResolvedFont),
  getTheme: () => ipcRenderer.invoke(IPC.themeGet),
  setTheme: (mode: ThemeMode) => ipcRenderer.invoke(IPC.themeSet, mode),
  onThemeChanged: (cb) => subscribe(IPC.themeChanged, cb as never),
  minimizeWindow: () => ipcRenderer.invoke(IPC.windowMinimize),
  toggleMaximizeWindow: () => ipcRenderer.invoke(IPC.windowToggleMaximize),
  closeWindow: () => ipcRenderer.invoke(IPC.windowClose),
  isWindowMaximized: () => ipcRenderer.invoke(IPC.windowMaximizedGet),
  onWindowMaximizedChanged: (cb) => subscribe(IPC.windowMaximizedChanged, cb as never),
  listSessions: () => ipcRenderer.invoke(IPC.sessionsList),
  createSession: (options?: { title?: string; workspaceRoot?: string }) =>
    ipcRenderer.invoke(IPC.sessionCreate, options),
  deleteSession: (id) => ipcRenderer.invoke(IPC.sessionDelete, id),
  renameSession: (id, title) => ipcRenderer.invoke(IPC.sessionRename, id, title),
  forkSession: (id, options?: { upToMessageId?: string; worktree?: boolean }) =>
    ipcRenderer.invoke(IPC.sessionFork, id, options),
  startBackgroundJob: (prompt, options) =>
    ipcRenderer.invoke(IPC.backgroundStart, prompt, options),
  listPendingRequests: () => ipcRenderer.invoke(IPC.listPendingRequests),
  locatePendingRequest: (ref) => ipcRenderer.invoke(IPC.locatePendingRequest, ref),
  onPendingRequestsChanged: (cb) => subscribe(IPC.pendingRequestsChanged, cb as never),
  getBudget: (target) => ipcRenderer.invoke(IPC.getBudget, target),
  updateBudget: (request) => ipcRenderer.invoke(IPC.updateBudget, request),
  onBudgetChanged: (cb) => subscribe(IPC.budgetChanged, cb as never),
  onSessionsChanged: (cb) => subscribe(IPC.sessionsChanged, cb as never),
  getSidebarState: () => ipcRenderer.invoke(IPC.sidebarGet),
  archiveSession: (id, archived) => ipcRenderer.invoke(IPC.sidebarArchive, id, archived),
  pinSession: (id, pinned) => ipcRenderer.invoke(IPC.sidebarPin, id, pinned),
  markSessionUnread: (id, unread) => ipcRenderer.invoke(IPC.sidebarUnread, id, unread),
  reorderSessions: (container, orderedIds) => ipcRenderer.invoke(IPC.sidebarReorder, container, orderedIds),
  moveSession: (id, target, beforeId) => ipcRenderer.invoke(IPC.sidebarMove, id, target, beforeId),
  reorderContainers: (kind, orderedIds) => ipcRenderer.invoke(IPC.sidebarContainersReorder, kind, orderedIds),
  upsertSidebarGroup: (group) => ipcRenderer.invoke(IPC.sidebarGroupUpsert, group),
  deleteSidebarGroup: (id) => ipcRenderer.invoke(IPC.sidebarGroupDelete, id),
  setSidebarGroupCollapsed: (id, collapsed) => ipcRenderer.invoke(IPC.sidebarGroupCollapse, id, collapsed),
  onSidebarChanged: (cb) => subscribe(IPC.sidebarChanged, cb as never),
  listMessages: (sessionId) => ipcRenderer.invoke(IPC.messagesList, sessionId),
  turnReview: (request) => ipcRenderer.invoke(IPC.turnReview, request),
  turnReviewCommand: (command) => ipcRenderer.invoke(IPC.turnReviewCommand, command),
  pendingRecoveryList: (sessionId) => ipcRenderer.invoke(IPC.pendingRecoveryList, sessionId),
  pendingRecoveryCommand: (command) => ipcRenderer.invoke(IPC.pendingRecoveryCommand, command),
  pendingApprovalCommand: (command) => ipcRenderer.invoke(IPC.pendingApprovalCommand, command),
  onPendingRecoveryChanged: (cb) => subscribe(IPC.pendingRecoveryChanged, cb as never),
  sendMessage: (sessionId, text, userMessageId, attachments) =>
    ipcRenderer.invoke(IPC.chatSend, sessionId, text, userMessageId, attachments),
  resendMessage: (sessionId, fromMessageId, text, newMessageId) =>
    ipcRenderer.invoke(IPC.chatResend, sessionId, fromMessageId, text, newMessageId),
  stopMessage: (sessionId, messageId) => ipcRenderer.invoke(IPC.chatStop, sessionId, messageId),
  onChatDelta: (cb) => subscribe(IPC.chatDelta, cb as never),
  onChatAutomationStarted: (cb) => subscribe(IPC.chatAutomationStarted, cb as never),
  onChatInputReturned: (cb) => subscribe(IPC.chatInputReturned, cb as never),
  onChatDone: (cb) => subscribe(IPC.chatDone, cb as never),
  onChatContextUsage: (cb) => subscribe(IPC.chatContextUsage, cb as never),
  queryContextUsage: (sessionId) => ipcRenderer.invoke(IPC.contextUsageQuery, sessionId),
  onChatError: (cb) => subscribe(IPC.chatError, cb as never),
  onChatTool: (cb) => subscribe(IPC.chatTool, cb as never),
  onChatThinking: (cb) => subscribe(IPC.chatThinking, cb as never),
  onSubagentLifecycle: (cb) => subscribe(IPC.subagentLifecycle, cb as never),
  listLiveSubagents: () => ipcRenderer.invoke(IPC.subagentLive),
  listSubagentHistory: (sessionId) => ipcRenderer.invoke(IPC.subagentHistory, sessionId),
  cancelSubagent: (sessionId, childId, parentInvocationId) =>
    ipcRenderer.invoke(IPC.subagentCancel, sessionId, childId, parentInvocationId),
  onChatPermission: (cb) => subscribe(IPC.chatPermission, cb as never),
  respondChatPermission: (requestId, choice, options) =>
    options === undefined
      ? ipcRenderer.invoke(IPC.chatPermissionRespond, requestId, choice)
      : ipcRenderer.invoke(IPC.chatPermissionRespond, requestId, choice, options),
  onChatPermissionSettled: (cb) => subscribe(IPC.chatPermissionSettled, cb as never),
  chatPendingPermissions: (sessionId) => ipcRenderer.invoke(IPC.chatPendingPermissions, sessionId),
  previewPermissionRule: (requestId, kind) => ipcRenderer.invoke(IPC.permissionRulePreview, requestId, kind),
  listPermissionRules: (sessionId) => ipcRenderer.invoke(IPC.permissionRulesList, sessionId),
  revokePermissionRule: (sessionId, token) => ipcRenderer.invoke(IPC.permissionRuleRevoke, sessionId, token),
  onChatQuestion: (cb) => subscribe(IPC.chatQuestion, cb as never),
  respondChatQuestion: (requestId, response) =>
    ipcRenderer.invoke(IPC.chatQuestionRespond, requestId, response),
  onChatQuestionSettled: (cb) => subscribe(IPC.chatQuestionSettled, cb as never),
  listPendingQuestions: (sessionId) =>
    ipcRenderer.invoke(IPC.chatPendingQuestions, sessionId),
  pickWorkspace: () => ipcRenderer.invoke(IPC.workspacePick),
  workspaceGitBranch: (root) => ipcRenderer.invoke(IPC.workspaceGitBranch, root),
  workspaceGitChanges: (root) => ipcRenderer.invoke(IPC.workspaceGitChanges, root),
  workspaceGitBranches: (root) => ipcRenderer.invoke(IPC.workspaceGitBranches, root),
  workspaceGitCheckout: (root, branch, create) =>
    ipcRenderer.invoke(IPC.workspaceGitCheckout, root, branch, create),
  workspaceGitGraph: (root) => ipcRenderer.invoke(IPC.workspaceGitGraph, root),
  workspaceGitStageAll: (root) => ipcRenderer.invoke(IPC.workspaceGitStageAll, root),
  workspaceGitCommit: (root, message, stageAll) =>
    ipcRenderer.invoke(IPC.workspaceGitCommit, root, message, stageAll),
  workspaceGitPush: (root) => ipcRenderer.invoke(IPC.workspaceGitPush, root),
  workspaceGitCommitMessage: (root, includeUnstaged) => ipcRenderer.invoke(IPC.workspaceGitCommitMessage, root, includeUnstaged),
  listWorkspaceDir: (root, relDir) => ipcRenderer.invoke(IPC.workspaceListDir, root, relDir),
  readWorkspaceFile: (root, rel) => ipcRenderer.invoke(IPC.workspaceReadFile, root, rel),
  readDocumentPreview: (key) => ipcRenderer.invoke(IPC.documentPreview, key),
  listWorkspaceFiles: (root) => ipcRenderer.invoke(IPC.workspaceListFiles, root),
  workspaceGitReviewFiles: (root, scope) =>
    ipcRenderer.invoke(IPC.workspaceGitReviewFiles, root, scope),
  workspaceGitReviewDiff: (root, scope, path) =>
    ipcRenderer.invoke(IPC.workspaceGitReviewDiff, root, scope, path),
  browserEmulate: (request) => ipcRenderer.invoke(IPC.browserEmulate, request),
  browserClearData: (kind) => ipcRenderer.invoke(IPC.browserClearData, kind),
  revealPath: (path) => ipcRenderer.invoke(IPC.hostRevealPath, path),
  openExternal: (url) => ipcRenderer.invoke(IPC.hostOpenExternal, url),
  getSessionPaths: (id) => ipcRenderer.invoke(IPC.sessionPaths, id),
  getHarnessSettings: () => ipcRenderer.invoke(IPC.settingsGet),
  setHarnessSettings: (settings) => ipcRenderer.invoke(IPC.settingsSet, settings),
  setProviderApiKey: (profileId, apiKey) => ipcRenderer.invoke(IPC.settingsApiKeySet, profileId, apiKey),
  getPluginInventory: () => ipcRenderer.invoke(IPC.pluginsList),
  listAgentModes: (): Promise<AgentModeInfo[]> => ipcRenderer.invoke(IPC.agentsModes),
  listSkills: (root: string): Promise<SkillInfo[]> => ipcRenderer.invoke(IPC.skillsList, root),
  importAttachmentFromPath: (absPath: string) =>
    ipcRenderer.invoke(IPC.attachmentsImportPath, absPath),
  importAttachmentBytes: (name: string, bytes: Uint8Array) =>
    ipcRenderer.invoke(IPC.attachmentsImportBytes, name, bytes),
  getScannedPageCount: (source) => ipcRenderer.invoke(IPC.scannedPageCount, source),
  renderScannedPage: (source, page) => ipcRenderer.invoke(IPC.scannedPageRender, source, page),
  generateAutomationCandidate: (...args) => ipcRenderer.invoke(IPC.automationCandidate, ...args),
  cancelAutomationCandidate: (id) => ipcRenderer.invoke(IPC.automationCancelCandidate, id),
  getAutomationTarget: (sessionId) => ipcRenderer.invoke(IPC.automationTarget, sessionId),
  confirmAutomation: (request) => ipcRenderer.invoke(IPC.automationConfirm, request),
  updateAutomation: (request) => ipcRenderer.invoke(IPC.automationUpdate, request),
  deleteAutomation: (...args) => ipcRenderer.invoke(IPC.automationDelete, ...args),
  listAutomations: () => ipcRenderer.invoke(IPC.automationList),
  triggerAutomation: (request) => ipcRenderer.invoke(IPC.automationTrigger, request),
  runAutomationOnce: (request) => ipcRenderer.invoke(IPC.automationRunOnce, request),
  saveAutomation: (request) => ipcRenderer.invoke(IPC.automationSave, request),
  automationHistory: (id) => ipcRenderer.invoke(IPC.automationHistory, id),
  locateAutomationRun: (id, runId) => ipcRenderer.invoke(IPC.automationLocate, id, runId),
  onAutomationsChanged: (cb) => subscribe(IPC.automationsChanged, cb as never),
  watchAutomationDraft: (active) => ipcRenderer.invoke(IPC.automationDraft, active),
  onAutomationCloseRequested: (cb) => subscribe(IPC.automationCloseRequested, cb as never),
  confirmAutomationClose: (requestId) => ipcRenderer.invoke(IPC.automationCloseConfirmed, requestId),
  onPluginsChanged: (cb) => subscribe(IPC.pluginsChanged, cb as never),
  discoverSkills: (): Promise<DiscoveredSkillMirror[]> => ipcRenderer.invoke(IPC.skillsDiscover),
  importSkill: (discovered: DiscoveredSkillMirror) =>
    ipcRenderer.invoke(IPC.skillsImport, discovered),
  importMcpServers: (root, text) => ipcRenderer.invoke(IPC.mcpImport, root, text),
  discoverMcpFile: (root) => ipcRenderer.invoke(IPC.mcpDiscover, root),
  testProviderConnection: (profileId, modelId) => ipcRenderer.invoke(IPC.settingsTestConnection, profileId, modelId),
  getSessionCost: (sessionId) => ipcRenderer.invoke(IPC.sessionCost, sessionId),
  listProviderModels: (profileId) => ipcRenderer.invoke(IPC.settingsModelsList, profileId),
  enrichModels: (providerName, ids, apiFormat) =>
    ipcRenderer.invoke(IPC.settingsEnrichModels, providerName, ids, apiFormat),
  onMenuNewSession: (cb) => subscribe(IPC.uiNewSession, cb as never),
  popupMenu: (id) => ipcRenderer.invoke(IPC.menuPopup, id),
};

/** Task review/route/complete API — narrow subset exposed to the renderer. */
const taskApi: TaskIpcApi = {
  start: (req) => ipcRenderer.invoke(TaskIpcChannels.taskStart, req),
  getTask: (req) => ipcRenderer.invoke(TaskIpcChannels.taskGet, req),
  changes: (req) => ipcRenderer.invoke(TaskIpcChannels.taskChanges, req),
  changeTask: (req) => ipcRenderer.invoke(TaskIpcChannels.taskChange, req),
  checkpoint: (req) => ipcRenderer.invoke(TaskIpcChannels.taskCheckpoint, req),
  review: (req) => ipcRenderer.invoke(TaskIpcChannels.taskReview, req),
  restore: (req) => ipcRenderer.invoke(TaskIpcChannels.taskRestore, req),
  listRoutes: (req) => ipcRenderer.invoke(TaskIpcChannels.taskListRoutes, req),
  switchRoute: (req) => ipcRenderer.invoke(TaskIpcChannels.taskSwitchRoute, req),
  forkRoute: (req) => ipcRenderer.invoke(TaskIpcChannels.taskForkRoute, req),
  editUserMessage: (req) => ipcRenderer.invoke(TaskIpcChannels.taskEditUserMessage, req),
  retryAssistant: (req) => ipcRenderer.invoke(TaskIpcChannels.taskRetryAssistant, req),
  complete: (req) => ipcRenderer.invoke(TaskIpcChannels.taskComplete, req),
  applyAccepted: (req) => ipcRenderer.invoke(TaskIpcChannels.taskApply, req),
  resolveConflict: (req) => ipcRenderer.invoke(TaskIpcChannels.taskResolveConflict, req),
  validate: (req) => ipcRenderer.invoke(TaskIpcChannels.taskValidate, req),
  recoveryWarnings: (req) => ipcRenderer.invoke(TaskIpcChannels.taskRecoveryWarnings, req),
  recoverTask: (req) => ipcRenderer.invoke(TaskIpcChannels.taskRecover, req),
  onTaskEvent: (cb) => subscribeTask<TaskUiEvent>(TaskIpcChannels.taskEvent, cb),
  onTaskNotice: (cb) => subscribeTask<TaskUiNotice>(TaskIpcChannels.taskNotice, cb),
};

/** Read-only code panel API — route-scoped reads/search/external editor. */
const codeApi: CodeIpcApi = {
  readFile: (req) => ipcRenderer.invoke(CodeIpcChannels.codeReadFile, req),
  listFiles: (req) => ipcRenderer.invoke(CodeIpcChannels.codeListFiles, req),
  search: (req) => ipcRenderer.invoke(CodeIpcChannels.codeSearch, req),
  openExternalEditor: (req) => ipcRenderer.invoke(CodeIpcChannels.codeOpenExternalEditor, req),
  notifyFocus: (notice) => {
    ipcRenderer.send(CodeIpcChannels.codeFocusChanged, notice);
  },
};

/** Route-bound terminal API — create/write/resize/dispose + output/exit push. */
const terminalApi: TerminalIpcApi = {
  create: (req) => ipcRenderer.invoke(TerminalIpcChannels.terminalCreate, req),
  write: (req) => ipcRenderer.invoke(TerminalIpcChannels.terminalWrite, req),
  resize: (req) => ipcRenderer.invoke(TerminalIpcChannels.terminalResize, req),
  dispose: (req) => ipcRenderer.invoke(TerminalIpcChannels.terminalDispose, req),
  onTerminalOutput: (cb) => subscribeTask<TerminalOutputEvent>(TerminalIpcChannels.terminalOutput, cb),
  onTerminalExit: (cb) => subscribeTask<TerminalExitEvent>(TerminalIpcChannels.terminalExit, cb),
  onShellTranscript: (cb) => subscribeTask<ShellTranscriptEvent>(TerminalIpcChannels.terminalShell, cb),
  dockCreate: (req) => ipcRenderer.invoke(TerminalIpcChannels.dockTerminalCreate, req),
  dockWrite: (req) => ipcRenderer.invoke(TerminalIpcChannels.dockTerminalWrite, req),
  dockResize: (req) => ipcRenderer.invoke(TerminalIpcChannels.dockTerminalResize, req),
  dockDispose: (req) => ipcRenderer.invoke(TerminalIpcChannels.dockTerminalDispose, req),
  onDockTerminalOutput: (cb) => subscribeTask<DockTerminalOutputEvent>(TerminalIpcChannels.dockTerminalOutput, cb),
  onDockTerminalExit: (cb) => subscribeTask<DockTerminalExitEvent>(TerminalIpcChannels.dockTerminalExit, cb),
};

contextBridge.exposeInMainWorld("innocencecode", api);
contextBridge.exposeInMainWorld("innocencecodeTask", taskApi);
contextBridge.exposeInMainWorld("innocencecodeCode", codeApi);
contextBridge.exposeInMainWorld("innocencecodeTerminal", terminalApi);
