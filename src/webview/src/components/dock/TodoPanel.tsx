// 停靠「进程」页：复用胶囊浮层的三态清单，只补页标题与完成计数。
import { TodoList } from "../TodoList";
import type { TodoItem } from "../chat/toolRows";

export function TodoPanel({
  t,
  todos,
}: {
  t: (key: string) => string;
  todos: readonly TodoItem[];
}): React.JSX.Element {
  const done = todos.filter((todo) => todo.status === "completed").length;
  return (
    <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-(length:--font-size-heading) font-semibold text-(--color-foreground-strong)">
          {t("capsule.process")}
        </h2>
        <span className="font-mono text-(length:--font-size-meta) text-(--color-faint)">
          {done}/{todos.length}
        </span>
      </div>
      {todos.length === 0 ? (
        <div className="py-6 text-center text-[13px] text-(--color-faint)">{t("dock.empty")}</div>
      ) : (
        <TodoList todos={todos} />
      )}
    </div>
  );
}
