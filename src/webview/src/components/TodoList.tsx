import { CheckCircle2, Circle, LoaderCircle } from "lucide-react";
import type { TodoItem } from "./chat/toolRows";

/** 进程页与胶囊浮层共用的三态清单；只消费数据与语义令牌。 */
export function TodoList({
  todos,
  className = "",
}: {
  todos: readonly TodoItem[];
  className?: string;
}): React.JSX.Element {
  return (
    <ul className={`flex min-w-0 flex-col gap-2 ${className}`.trim()}>
      {todos.map((todo, index) => (
        <li
          key={`${index}-${todo.content}`}
          data-status={todo.status}
          className="flex min-h-8 min-w-0 items-center gap-2 text-(length:--font-size-small) text-(--color-muted)"
        >
          {todo.status === "completed" ? (
            <CheckCircle2
              size={16}
              strokeWidth={1.5}
              className="shrink-0 text-(--color-tool-ok)"
              aria-hidden
            />
          ) : todo.status === "in_progress" ? (
            <LoaderCircle
              size={16}
              strokeWidth={1.5}
              className="shrink-0 animate-spin [animation-duration:var(--duration-slow)] text-(--color-accent) motion-reduce:animate-none"
              aria-hidden
            />
          ) : (
            <Circle
              size={16}
              strokeWidth={1.5}
              className="shrink-0 text-(--color-faint)"
              aria-hidden
            />
          )}
          <span
            title={todo.content}
            className={`min-w-0 flex-1 truncate ${
              todo.status === "completed"
                ? "text-(--color-text-tertiary) line-through"
                : todo.status === "in_progress"
                  ? "text-(--color-foreground)"
                  : "text-(--color-muted)"
            }`}
          >
            {todo.content}
          </span>
        </li>
      ))}
    </ul>
  );
}
