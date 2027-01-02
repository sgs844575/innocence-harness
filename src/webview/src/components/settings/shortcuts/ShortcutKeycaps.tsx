import { FolderOpen, GitBranch, Inbox, MessageSquarePlus, Search, SquareTerminal } from "lucide-react";
import { Fragment } from "react";
import { shortcutLabel } from "../../../../../shared/shortcuts";

export type ShortcutText = (key: string) => string;
export const shortcutIcons = {
  newTask: MessageSquarePlus, search: Search, openFolder: FolderOpen,
  terminal: SquareTerminal, branch: GitBranch, pending: Inbox,
};

export function ShortcutKeycaps({ value, command, label, large }: {
  value: string; command: boolean; label: ShortcutText; large?: boolean;
}) {
  if (!value) return <span className="shortcut-unset">{label("unassigned")}</span>;
  const text = shortcutLabel(value, command);
  return <span className="shortcut-caps" data-large={large || undefined} role="img" aria-label={text} title={text}>
    {text.split("+").map((key, index) => <Fragment key={index}>
      {index > 0 && <span aria-hidden>+</span>}
      <kbd>{key === "Command" && "⌘ "}{key === " " ? "␣" : key}</kbd>
    </Fragment>)}
  </span>;
}
