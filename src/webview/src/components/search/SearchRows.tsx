import { CalendarClock, Heading, History, MessageSquarePlus, MessageSquareText, Paperclip, Settings2, SquareTerminal } from "lucide-react";
import { useMemo } from "react";
import type { Session } from "../../../../shared/ipc";
import type { SearchHit } from "../../../../shared/sessionSearchIpc";
import { relativeTime } from "../../lib/time";
import { projectName } from "../../state/useSessions";
import type { SearchCommand } from "../SearchDialog";

export type SearchText = (key: string) => string;
const sources = { title: Heading, message: MessageSquareText, tool: SquareTerminal, attachment: Paperclip };

function sourceLabel(t: SearchText, hit: SearchHit, next?: SearchHit) {
  const parts = [t(`search.full.${hit.source}`)];
  if (hit.source === "message" && hit.role) parts.push(t(`search.full.${hit.role}`));
  if (hit.source === "tool") {
    if (hit.run) parts.push(t("search.full.run").replace("{n}", String(hit.run)));
    else if (hit.label) parts.push(hit.label);
  }
  if (hit.source === "attachment") {
    if (hit.attachmentNo) parts.push(t("search.full.attachmentNo").replace("{n}", String(hit.attachmentNo)));
    if (hit.page) parts.push(t("search.full.page").replace("{n}", String(hit.page)));
  }
  const repeated = next?.matchNo === 2 && hit.sessionId === next.sessionId && hit.source === next.source &&
    hit.messageIndex === next.messageIndex && hit.partIndex === next.partIndex && hit.representationIndex === next.representationIndex;
  if (hit.matchNo && (hit.matchNo > 1 || repeated)) parts.push(t("search.full.matchNo").replace("{i}", String(hit.matchNo)));
  return parts.join(" · ");
}

function Highlight({ hit }: { hit: SearchHit }) {
  const before = [...hit.before];
  // 保证窄窗及长标题也看得到这一次命中，完整摘录仍保留在按钮的可访问名中。
  const limit = hit.source === "title" ? 9 : hit.source === "attachment" ? 18 : 28;
  return <>{before.length > limit ? "…" + before.slice(-limit).join("") : hit.before}<mark>{hit.match}</mark>{hit.after}</>;
}

type RowProps = {
  id: string;
  selected: boolean;
  choose(): void;
};

function ResultOption({ t, hit, next, session, shortId, ...option }: RowProps & {
  t: SearchText;
  shortId: string;
  hit?: SearchHit;
  next?: SearchHit;
  session?: Session;
}) {
  const Icon = hit ? sources[hit.source] : History;
  const title = hit?.title ?? session?.title ?? "";
  const workspace = hit ? hit.project : session?.workspaceRoot;
  const project = workspace ? projectName(workspace) : t("sidebar.noProject");
  const time = session ? relativeTime(t, session.updatedAt) : "";
  const source = hit ? sourceLabel(t, hit, next) : time;
  const file = hit?.source === "attachment" ? hit.label : undefined;
  const summary = [title, project, shortId, source, file, hit && hit.before + hit.match + hit.after].filter(Boolean).join(" · ");
  const simple = !hit || hit.source === "title";
  const metadata = <span className="search-meta"><span className="truncate">{project}</span><span>· {shortId}</span></span>;
  return (
    <li role="presentation">
      <button role="option" id={option.id} tabIndex={-1} type="button" aria-selected={option.selected}
        aria-label={summary} title={summary} data-source={hit?.source ?? "recent"} onClick={option.choose}>
        <Icon size={16} aria-hidden />
        <span className="search-result">
          <span className="search-description">
            <span className="search-heading truncate" title={title}>
              {hit?.source === "title" ? <Highlight hit={hit} /> : title}
            </span>
            {!simple && metadata}
            <span className="search-source truncate">{source}</span>
          </span>
          {simple ? <span className="search-details">{metadata}{hit && time && <span>· {time}</span>}</span> :
            <span className="search-snippet">
              {file && <span className="search-file"><span className="truncate">{file}</span> · </span>}
              <Highlight hit={hit} />
            </span>}
        </span>
      </button>
    </li>
  );
}

function CommandOption({ command, ...option }: RowProps & { command: SearchCommand }) {
  const Icon = command.id === "new-task" ? MessageSquarePlus : command.id === "automation" ? CalendarClock : Settings2;
  return <li role="presentation">
    <button role="option" id={option.id} tabIndex={-1} type="button" aria-selected={option.selected} onClick={option.choose}>
      <Icon size={15} aria-hidden /><span className="min-w-0 flex-1 truncate">{command.label}</span>
      {command.kbd && <kbd>{command.kbd}</kbd>}
    </button>
  </li>;
}

export function SearchRows({ t, sessions, commands, recent, hits, query, active, listId, busy, choose }: {
  t: SearchText;
  sessions: Session[];
  commands: SearchCommand[];
  recent: Session[];
  hits: SearchHit[];
  query: string;
  active: number;
  listId: string;
  busy: boolean;
  choose(index: number): void;
}) {
  const sessionById = useMemo(() => new Map(sessions.map((item) => [item.id, item])), [sessions]);
  // 短号只用于区分同名会话，真实定位仍使用宿主给出的命中身份。
  const width = useMemo(() => {
    const ids = [...new Set([...hits.map(hit => hit.sessionId), ...recent.map(item => item.id)])];
    let size = 4;
    while (new Set(ids.map(id => id.slice(-size))).size < ids.length) size++;
    return size;
  }, [hits, recent]);
  const option = (index: number): RowProps => ({
    id: `${listId}-${index}`, selected: index === active, choose: () => choose(index),
  });
  return <ul role="listbox" id={listId} aria-label={t("search.full.search")} aria-busy={busy}
    onMouseDown={event => event.preventDefault()}>
    {commands.length > 0 && <li role="presentation" className="search-group">{t("search.suggestions")}</li>}
    {commands.map((command, index) => <CommandOption key={command.id} command={command} {...option(index)} />)}
    {!query && recent.length > 0 && <li role="presentation" className="search-group">{t("search.full.recents")}</li>}
    {recent.map((session, index) => <ResultOption key={session.id} t={t} session={session} shortId={session.id.slice(-width)}
      {...option(commands.length + index)} />)}
    {hits.map((hit, index) => <ResultOption key={hit.key} t={t} hit={hit} next={hits[index + 1]} session={sessionById.get(hit.sessionId)}
      shortId={hit.sessionId.slice(-width)} {...option(commands.length + index)} />)}
  </ul>;
}
