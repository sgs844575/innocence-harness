const entries: Record<string, [string, string]> = {
  busy: ["文件正被占用", "File in use"],
  changed: ["文件已变化", "File changed"],
  activeWriting: ["正在写入", "Writing"],
  notWritten: ["本次未写入", "Not written"],
  by: ["写入者", "Writer"],
  thenBy: ["当时的写入者", "Writer at the time"],
  unknownWriter: ["无法核实写入来源", "Writer unavailable"],
  oldBusy: ["写入时文件被占用", "File was in use"],
  finished: ["占用已解除", "File released"],
  wait: ["等当前写入结束，再重新读取文件并按最新内容修改。", "Wait for the current write to finish. Read the file again before revising the edit."],
  refresh: ["重新读取文件，按最新内容提出修改。", "Read the file again and revise the edit against the latest version."],
  afterWait: ["占用已解除。请先重新读取文件，再决定如何修改。", "The file has been released. Read it again before making changes."],
  replayed: ["当时有其他操作正在写入。这条历史记录不代表当前状态。", "Another operation was writing at the time. This record doesn’t show current activity."],
  notCurrent: ["仅显示当时的结果。", "Historical result only."],
  stale: ["写入依据已变化。", "The file no longer matches the proposed change."],
  noTarget: ["无法核实目标", "Target unverified"],
  goWriter: ["定位写入", "Find writer"],
  session: ["会话", "Chat"],
  agent: ["子代理", "Subagent"],
  mainChat: ["主会话", "Main chat"],
  route: ["任务路线", "Task route"],
  sourceCall: ["调用", "Call"],
  staleDecision: ["该操作曾获一次批准。", "This operation was approved once."],
  back: ["返回原操作", "Back to original"],
  unavailable: ["无法核实原操作的位置。", "The original operation could not be located."],
  task: ["任务", "Task"],
  approvalStale: ["本次批准不能用于新的修改。", "This approval does not cover another edit."],
  attempted: ["尝试的修改，未确认写入", "Proposed changes. The write was not confirmed."],
};

const dictionary = (index: 0 | 1) => Object.fromEntries(
  Object.entries(entries).map(([key, value]) => [`fileWrites.${key}`, value[index]]),
);
export const fileWritesZh = dictionary(0);
export const fileWritesEn = dictionary(1);
