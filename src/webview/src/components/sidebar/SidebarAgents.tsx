import { useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Bot, ChevronDown, ChevronRight, CircleDashed, Clock3, LoaderCircle } from "lucide-react";
import type { Session } from "../../../../shared/ipc";
import type { SubagentSidebarRow } from "../../state/subagentIdentity";
import { visibleSlice } from "../../state/sidebarGroups";
import { projectName } from "../../state/useSessions";
import "./sidebarAgents.css";

export interface SidebarAgentProps {
  subagentRows?: ReadonlyMap<string, readonly SubagentSidebarRow[]>;
  selectedSubagent?: Pick<SubagentSidebarRow, "parentSessionId" | "childId"> | null;
  onOpenSubagent?: (parentSessionId: string, childId: string, trigger: HTMLButtonElement) => void;
}

export interface SidebarAgentGroup {
  rows: readonly SubagentSidebarRow[];
  selected?: string;
  open?: SidebarAgentProps["onOpenSubagent"];
  expanded: boolean;
  toggle: () => void;
}
export type SidebarAgentGroups = ReadonlyMap<string, SidebarAgentGroup>;

/** 存活运行与当前会话直接可达，其他父项仍按原顺序「显示更多」。 */
export function visibleParents(sessions: readonly Session[], expanded: boolean,
  activeId: string | null, agents?: SidebarAgentGroups) {
  const slice = visibleSlice(sessions, expanded, 3, activeId ?? undefined);
  if (!slice.showMore || !agents?.size) return slice;
  const initial = new Set(slice.rows);
  const rows = sessions.filter(item => initial.has(item) || agents.has(item.id));
  return { rows, showMore: rows.length < sessions.length };
}

/** 折叠独立于项目与分组，切换布局仍按原父会话保留。 */
export function useSidebarAgents({
  subagentRows, selectedSubagent, onOpenSubagent,
}: SidebarAgentProps): SidebarAgentGroups {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  return useMemo(() => {
    const groups = new Map<string, SidebarAgentGroup>();
    if (!subagentRows) return groups;
    for (const [parent, entries] of subagentRows) {
      const rows = entries.filter(row => row.parentSessionId === parent);
      if (!rows.length) continue;
      groups.set(parent, {
        rows, open: onOpenSubagent,
        selected: selectedSubagent?.parentSessionId === parent ? selectedSubagent.childId : undefined,
        expanded: !folded.has(parent),
        toggle: () => setFolded(current => {
          const next = new Set(current);
          if (!next.delete(parent)) next.add(parent);
          return next;
        }),
      });
    }
    return groups;
  }, [folded, subagentRows, selectedSubagent, onOpenSubagent]);
}

type SessionButton = RefObject<HTMLButtonElement | null>;

/** 回执会移除正在聚焦的子项或最后一个折叠按钮。已去其他位置的焦点不移动。 */
function useAgentButton(parent: SessionButton) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current;
    return () => {
      if (document.activeElement === button && !parent.current?.closest("[inert]")) {
        parent.current?.focus({ preventScroll: true });
      }
    };
  }, [parent]);
  return ref;
}

function Toggle({ parent, id, title, t, group }: {
  parent: SessionButton; id: string; title: string; t: (key: string) => string; group: SidebarAgentGroup;
}) {
  const ref = useAgentButton(parent);
  const { rows, expanded } = group;
  const count = t(rows.length === 1 ? "subagent.agentStatusOne" : "subagent.agentStatus")
    .replace("{count}", String(rows.length));
  const label = [t(expanded ? "subagent.hideList" : "subagent.seeList"), title, count].join(" · ");
  const Icon = expanded ? ChevronDown : ChevronRight;
  return <button type="button" className="sidebar-agent-toggle" data-testid="sidebar-agent-toggle"
    ref={ref} title={label} aria-label={label} aria-expanded={expanded} aria-controls={id} onClick={group.toggle}>
    {!expanded && <span>{rows.length}</span>}
    <Icon size={14} strokeWidth={1.5} aria-hidden />
  </button>;
}

const icons = { active: CircleDashed, queued: Clock3, running: Bot, stopping: LoaderCircle };

function Child({ parent, owner, row, group }: {
  parent: SessionButton; owner: string; row: SubagentSidebarRow; group: SidebarAgentGroup;
}) {
  const ref = useAgentButton(parent);
  const { name, phase, shortId, summary, statusLabel } = row;
  const label = [name, shortId, statusLabel, summary, owner].filter(Boolean).join(" · ");
  const Icon = icons[phase];
  return <li>
    <button ref={ref} type="button" className="sidebar-agent" data-testid="sidebar-agent"
      data-parent-session-id={row.parentSessionId} data-child-id={row.childId} data-phase={phase}
      title={label} aria-label={label} aria-current={row.childId === group.selected ? "true" : undefined}
      disabled={!group.open} onClick={event => group.open?.(row.parentSessionId, row.childId, event.currentTarget)}>
      <span className="sidebar-agent-signal" aria-hidden>
        <Icon size={phase === "running" ? 16 : 14} strokeWidth={1.5}
          className={phase === "stopping" ? "animate-spin [animation-duration:var(--duration-slow)] motion-reduce:animate-none" : undefined} />
      </span>
      <span className="truncate">{name}</span>
      <span className="sidebar-agent-id">{shortId}</span>
    </button>
  </li>;
}

export function useSessionAgents(t: (key: string) => string, session: Session, group?: SidebarAgentGroup) {
  const id = useId();
  const parent = useRef<HTMLButtonElement>(null);
  if (!group) return { parent };
  const root = session.workspaceRoot?.trim();
  const owner = (root ? projectName(root) : t("sidebar.noProject")) + " / " + session.title;
  return {
    parent,
    toggle: <Toggle parent={parent} id={id} title={session.title} group={group} t={t} />,
    list: <li role="presentation">
      <ul id={id} hidden={!group.expanded} aria-label={session.title + " · " + t("subagent.agents")} className="sidebar-agents">
        {group.rows.map(row => <Child key={row.childId} parent={parent} owner={owner} row={row} group={group} />)}
      </ul>
    </li>,
  };
}
