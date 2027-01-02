import { safeSubagentSummary } from "@innocenceharness/harness-agent";
// 工具行模型（纯函数，可单测）：toolCall/toolResult 配对成紧凑行——
// 动词（编辑/写入/读取/终端…）+ 标题（文件名/命令）+ 路径 + ±diff 计数。
import { normalizePermissionPrecheck } from "../../../../shared/permissionRulesIpc";
import type { MessagePart, PermissionPrecheck, PermissionSource, ToolCallPart, ToolOutcome, ToolResultPart } from "../../../../shared/ipc";
import { pairToolCalls } from "../../../../shared/toolPairing";
import { rowKeys, verbKeyFor } from "./toolIdentityView";
import { projectFileChanges, repeatedWriteIds } from "./fileWritePresentation";
export { verbKeyFor } from "./toolIdentityView";

export const HUMAN_DECISION_SOURCES: ReadonlySet<PermissionSource> = new Set<PermissionSource>([
  "allowOnce", "allowedSession", "denied", "deniedNote", "savedAllow", "savedDeny", "savedDenyNote",
]);

export interface ToolRowModel {
  id: string;
  /** 当前展示轨迹内的稳定键，不用作调用或审批凭据。 */
  rowKey?: string;
  standalone?: boolean;
  cancelled?: boolean;
  waiting?: boolean;
  toolName: string;
  verbKey: string;
  /** 行标题：文件名 / 命令摘要 / 模式。 */
  title: string;
  /** 标题后的弱化补充：目录路径等。 */
  detail?: string;
  /** 文件行的归一化完整路径（/ 分隔），用于在 dock 打开文件标签。 */
  filePath?: string;
  /** 该次调用的关联键（子代理行据此定位面板卡片）。 */
  invocationId?: string;
  additions?: number;
  deletions?: number;
  running: boolean;
  isError: boolean;
  resultText?: string;
  previewRef?: ToolResultPart["previewRef"];
  /** 本次工具结果明确携带的权限来源；旧轨迹缺失时不推断。 */
  permissionSource?: PermissionSource;
  /** 对应调用的真实目标，用于独立审批回执。 */
  permissionTarget?: string;
  /** 宿主标出的拒绝附注后缀；不解析模型文本。 */
  permissionNote?: string;
  /** 与结果按调用 ID 关联的预审；旧记录或非法值缺失时不推断。 */
  precheck?: PermissionPrecheck;
  /** 由调用来源选择可在预审卡中显示的目标。 */
  precheckTarget?: string;
  /** 编辑/写入展开的 diff 明细（删除行/新增行原文）。 */
  diff?: { removed: string; added: string };
  attemptedDiff?: { removed: string; added: string };
  ambiguousWrite?: boolean;
  /** 终端展开的命令摘要。 */
  command?: string;
  /** todo 清单（todo 工具的展开内容）。 */
  todos?: TodoItem[];
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length;
}

function isFileTool(name: string): boolean {
  return name === "Read" || name === "Write" || name === "Edit";
}

function fileTitle({ args, toolName }: ToolCallPart): { title: string; detail?: string; path?: string } {
  // 内置文件工具按 path 执行权限判定，旧记录可只有 file_path。
  const raw = isFileTool(toolName) ? args.path ?? args.file_path : args.file_path ?? args.path;
  if (typeof raw !== "string" || !raw) return { title: "" };
  const normalized = raw.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  const title = segments.pop() ?? raw;
  return { title, detail: segments.join("/"), path: normalized };
}

function summarize(call: ToolCallPart): Omit<ToolRowModel, "running" | "isError"> {
  const verbKey = verbKeyFor(call.toolName);
  const args = call.args;
  let title = "";
  let detail: string | undefined;
  let filePath: string | undefined;
  let additions: number | undefined;
  let deletions: number | undefined;
  let diff: ToolRowModel["diff"];
  let command: string | undefined;
  let todos: TodoItem[] | undefined;

  if (verbKey === "tool.verb.edit" || verbKey === "tool.verb.write" || verbKey === "tool.verb.read") {
    ({ title, detail, path: filePath } = fileTitle(call));
    if (verbKey !== "tool.verb.read") {
      const nextText = typeof args.content === "string" ? args.content : typeof args.new_string === "string" ? args.new_string : "";
      const prevText = typeof args.old_string === "string" ? args.old_string : "";
      additions = countLines(nextText);
      deletions = countLines(prevText);
      if (verbKey === "tool.verb.write") deletions = 0;
      if (nextText || prevText) diff = { removed: prevText, added: nextText };
    }
  } else if (verbKey === "tool.verb.bash") {
    title = typeof args.command === "string" ? args.command : "";
    command = title || undefined;
  } else if (verbKey === "tool.verb.glob" || verbKey === "tool.verb.grep") {
    title = typeof args.pattern === "string" ? args.pattern : "";
  } else if (verbKey === "tool.verb.todo") {
    const rawTodos = Array.isArray(args.todos) ? args.todos : [];
    todos = rawTodos
      .filter((todo) => typeof (todo as { content?: unknown }).content === "string")
      .map((todo) => ({
        content: (todo as { content: string }).content,
        status: normalizeTodoStatus((todo as { status?: unknown }).status),
      }));
    const done = todos.filter((todo) => todo.status === "completed").length;
    const current = todos.find((todo) => todo.status === "in_progress");
    title = current?.content ?? "";
    detail = todos.length > 0 ? `${done}/${todos.length}` : undefined;
  } else if (verbKey === "tool.verb.task") {
    title = safeSubagentSummary(args.description, [args.prompt]).slice(0, 240);
  } else if (verbKey === "tool.verb.ask") {
    // 询问行标题 = 首个问题；多题时以 +N 提示还有几题。
    const questions = Array.isArray(args.questions) ? args.questions : [];
    const first = questions[0] as { question?: unknown } | undefined;
    title = typeof first?.question === "string" ? first.question : "";
    detail = questions.length > 1 ? `+${questions.length - 1}` : undefined;
  }

  return {
    id: call.id,
    toolName: call.toolName,
    verbKey,
    title,
    detail,
    filePath,
    invocationId: call.invocationId,
    additions,
    deletions,
    diff,
    command,
    todos,
  };
}

function normalizeTodoStatus(status: unknown): TodoItem["status"] {
  return status === "completed" || status === "in_progress" ? status : "pending";
}

/** 仅匹配已提交工具定义；未知插件不推测动作或范围。 */
function permissionTarget(call: ToolCallPart): string {
  const args = call.args;
  if (call.toolName === "plan_submit") {
    const summary = typeof args.summary === "string" ? args.summary.trim() : "";
    if (summary) return summary;
    const firstLine = (typeof args.plan === "string" ? args.plan : "")
      .split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
    return firstLine ? firstLine.slice(0, 80) : "plan_submit · submit · session";
  }
  const definition = call.toolName === "Read"
    ? { action: "read", scope: args.path }
    : call.toolName === "Edit" || call.toolName === "Write"
      ? { action: "write", scope: args.path }
      : call.toolName === "Bash"
        ? { action: "execute", scope: args.command }
        : undefined;
  if (!definition) return call.toolName;
  const scope = typeof definition.scope === "string" ? definition.scope : "";
  return scope ? `${call.toolName} · ${definition.action} · ${scope}` : call.toolName;
}

function permissionNote(source: PermissionSource | undefined, content: string | undefined, start: number | undefined): string | undefined {
  if ((source !== "deniedNote" && source !== "savedDenyNote") || content === undefined) return undefined;
  if (start === undefined || !Number.isInteger(start) || start < 0 || start >= content.length) return undefined;
  const note = content.slice(start);
  return note.trim().length > 0 ? note : undefined;
}

function permissionProjection(call: ToolCallPart, source: PermissionSource | undefined, content?: string, noteStart?: number) {
  const note = permissionNote(source, content, noteStart);
  return {
    permissionSource: source,
    permissionTarget: permissionTarget(call),
    ...(note ? { permissionNote: note } : {}),
  };
}

function displayState(active: boolean, done: boolean, error?: boolean, outcome?: ToolOutcome) {
  if (!done) return { running: active, isError: false, ...(!active ? { waiting: true } : {}) };
  // 与持久化校验一致：终态只细分已证实的失败，矛盾数据不能把成功改为取消。
  const isError = error === true;
  return { running: false, isError, ...(isError && outcome === "aborted" ? { cancelled: true } : {}) };
}

export function buildToolRows(parts: readonly MessagePart[], streaming = false): ToolRowModel[] {
  const key = rowKeys();
  const rows = pairToolCalls(parts, streaming).map(({ call, result }) => {
    const summary = summarize(call);
    const state = displayState(streaming, !!result, result?.isError, result?.outcome);
    const precheck = normalizePermissionPrecheck(result?.precheck);
    return projectFileChanges({
      ...summary,
      rowKey: key(call.id, call.invocationId),
      ...state,
      resultText: result?.content,
      ...(summary.verbKey === "tool.verb.read" && result?.previewRef && !state.isError ? { previewRef: result.previewRef } : {}),
      ...(result?.permissionSource ? permissionProjection(call, result.permissionSource, result.content, result.permissionNoteStart) : {}),
      ...(precheck ? { precheck, precheckTarget: summary.filePath ?? summary.command ?? summary.title } : {}),
    });
  });
  const duplicates = repeatedWriteIds(rows);
  for (const row of rows) if (row.invocationId && duplicates.has(row.invocationId)) row.ambiguousWrite = true;
  return rows;
}

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

/** 面板轨迹行的最小形状（state/subagentRuns 的 SubagentRunToolRow 同构，
 *  结构化入参避免本模块反向依赖 state 层）。 */
export interface RunToolRowInput {
  rowKey?: string;
  standalone?: boolean;
  waiting?: boolean;
  outcome?: ToolOutcome;
  invocationId?: string;
  precheck?: PermissionPrecheck;
  name: string;
  done: boolean;
  isError?: boolean;
  title?: string;
  /** call 阶段的完整参数；有值时
   *  复用主时间线 summarize() 产出富工具行（diff/±计数/命令/todo 展开）。 */
  args?: Record<string, unknown>;
  result?: string;
  previewRef?: ToolResultPart["previewRef"];
  permissionSource?: PermissionSource;
  permissionNoteStart?: number;
  at: number;
}

/** 子代理运行的轨迹 → 时间线工具行模型（与主聊天同一 ToolRow 渲染）：
 *  有 args 时构造临时 ToolCallPart 走 summarize() 得到动词/文件路径/±diff
 *  计数/展开明细（title 为空回退轨迹摘要），无 args 的旧档案保持简版行：
 *  摘要作标题、未配对按运行状态显示、result 摘录作展开内容。 */
export function runToolsToTimelineRows(tools: readonly RunToolRowInput[], active = true): ToolRowModel[] {
  const key = rowKeys();
  return tools.map((tool, index) => {
    const call: ToolCallPart = { type: "toolCall", id: `run-tool-${index}`, toolName: tool.name, args: tool.args ?? {} };
    const summary: Omit<ToolRowModel, "running" | "isError"> = tool.args
      ? summarize(call)
      : { id: call.id, toolName: tool.name, verbKey: verbKeyFor(tool.name), title: "" };
    const state = displayState(active && !tool.waiting, tool.done, tool.isError, tool.outcome);
    const row = projectFileChanges({
      ...summary,
      title: summary.title || tool.title || "",
      invocationId: tool.invocationId,
      rowKey: tool.rowKey ?? key(call.id, tool.invocationId),
      ...(tool.standalone ? { standalone: true } : {}),
      ...state,
      ...(tool.done && summary.verbKey === "tool.verb.read" && tool.previewRef && !state.isError ? { previewRef: tool.previewRef } : {}),
      ...(tool.result !== undefined ? { resultText: tool.result } : {}),
    });
    if (!tool.done) return row;
    // 兼容已有的显式回执投影。无调用编号的历史配对不会传入实况预审或来源。
    if (tool.invocationId === undefined && tool.precheck === undefined && tool.permissionSource) {
      return { ...row, ...permissionProjection(call, tool.permissionSource, tool.result, tool.permissionNoteStart) };
    }
    const precheck = tool.invocationId && normalizePermissionPrecheck(tool.precheck);
    if (!precheck) return row;
    // 子代理预审只重复已知文件路径，命令和其他原始参数留在原工具行。
    const path = isFileTool(tool.name) ? summary.filePath : undefined;
    row.precheck = precheck;
    row.precheckTarget = path;
    if (precheck.decision === "ask" && tool.permissionSource && HUMAN_DECISION_SOURCES.has(tool.permissionSource)) {
      row.permissionSource = tool.permissionSource;
      row.permissionTarget = path ? permissionTarget({ ...call, args: { path } }) : tool.name;
    }
    return row;
  });
}

/** 进程段数据源：消息里最近一次 todo 工具调用的清单。 */
export function latestTodos(messages: readonly { parts: MessagePart[] }[]): TodoItem[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const parts = messages[i]!.parts;
    for (let j = parts.length - 1; j >= 0; j -= 1) {
      const part = parts[j]!;
      if (part.type === "toolCall" && part.toolName === "TodoWrite" && Array.isArray(part.args.todos)) {
        return (part.args.todos as { content?: unknown; status?: unknown }[])
          .filter((todo) => typeof todo.content === "string")
          .map((todo) => ({
            content: todo.content as string,
            status:
              todo.status === "completed" || todo.status === "in_progress" ? todo.status : "pending",
          }));
      }
    }
  }
  return [];
}
