/** 只认内置及受支持的历史全名。扩展名中的相似动词不能决定图标、权限或文件行为。 */
export function verbKeyFor(toolName: string): string {
  switch (toolName) {
    case "TodoWrite": return "tool.verb.todo";
    case "Task": return "tool.verb.task";
    case "ask_user": return "tool.verb.ask";
    case "Edit": return "tool.verb.edit";
    case "Write": return "tool.verb.write";
    case "Read": return "tool.verb.read";
    case "Bash":
    case "Shell":
    case "Terminal":
    case "remote_shell": return "tool.verb.bash";
    case "Glob": return "tool.verb.glob";
    case "Grep": return "tool.verb.grep";
    default: return "tool.verb.default";
  }
}

/** 每条轨迹独立计数。后续追加重号时保留第一条操作的原始键。 */
export function rowKeys() {
  const counts = new Map<string, number>();
  return (id: string, invocationId?: string) => {
    const key = JSON.stringify(invocationId ? ["instance", invocationId] : ["legacy", id]);
    const index = counts.get(key) ?? 0;
    counts.set(key, index + 1);
    return key + ":" + index;
  };
}
