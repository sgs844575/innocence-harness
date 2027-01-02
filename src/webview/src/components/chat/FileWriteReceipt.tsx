import { useCallback } from "react";
import { ArrowUpRight, Bot, CircleCheck, CircleHelp, ClipboardList, FileLock2, FileWarning, LoaderCircle, MessageSquareText, ShieldCheck, Users } from "lucide-react";
import type { WriteActor, WriteRecord } from "../../../../shared/fileWrites";
import type { PermissionSource } from "../../../../shared/ipc";
import { runNumber } from "../../state/subagentIdentity";
import type { WriteKind } from "./fileWritePresentation";
import "./fileWriteReceipt.css";

type Text = (key: string) => string;
const short = (id: string) => runNumber({ childId: id });

function identity(actor: WriteActor, t: Text) {
  const chat = (actor.title || t("fileWrites.session")) + " " + short(actor.sessionId);
  const task = actor.taskId && (actor.taskName || t("fileWrites.task")) + " " + short(actor.taskId);
  const route = actor.taskId && actor.routeId && actor.routeId !== "main" && t("fileWrites.route") + " " + short(actor.routeId);
  const agent = actor.childId && (actor.agentName || t("fileWrites.agent")) + " " + short(actor.childId);
  return { chat, task, route, agent, call: t("fileWrites.sourceCall") + " " + short(actor.invocationId) };
}

function Origin({ actor, t }: { actor: WriteActor; t: Text }) {
  const { chat, task, route, agent, call } = identity(actor, t);
  const title = [chat, task, route, agent, !task && !agent && t("fileWrites.mainChat"), call].filter(Boolean).join(" · ");
  return <div className="write-origin" title={title}>
    <MessageSquareText size={14} aria-hidden /><span>{title}</span>
  </div>;
}

function Writer({ owner, active, locate, t }: {
  owner?: WriteActor; active: boolean; locate?: () => void; t: Text;
}) {
  const details = owner && identity(owner, t);
  const name = details && [details.chat, details.task, details.route, details.agent, details.call].filter(Boolean).join(" · ");
  const jump = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    return () => {
      if (document.activeElement === node) node.closest<HTMLElement>(".tool-row-result")?.focus({ preventScroll: true });
    };
  }, []);
  return <section className="write-source">
    <div className="write-source-head">
      <span>{t(active ? "fileWrites.by" : "fileWrites.thenBy")}</span>
      {active ? <span className="tool-working"><LoaderCircle size={14} aria-hidden />{t("fileWrites.activeWriting")}</span> :
        details ? <span><CircleCheck size={14} aria-hidden />{t("fileWrites.finished")}</span> :
          <span>{t("fileWrites.notCurrent")}</span>}
    </div>
    <div className="write-source-body">
      <div className="write-identity" title={name}>
        {details ? <>
          <div><MessageSquareText size={15} aria-hidden /><span>{details.chat}</span></div>
          {details.task && <div><ClipboardList size={15} aria-hidden /><span>{details.task}</span></div>}
          {details.route && <div><Users size={15} aria-hidden /><span>{details.route}</span></div>}
          {details.agent && <div><Bot size={15} aria-hidden /><span>{details.agent}</span></div>}
        </> : <div><CircleHelp size={15} aria-hidden />{t("fileWrites.unknownWriter")}</div>}
      </div>
      {details && locate && <button type="button" ref={jump} className="write-locate" data-testid="file-write-locate"
        aria-description={name} onClick={event => { if (event.detail < 2) locate(); }}>
        {t("fileWrites.goWriter")}<ArrowUpRight size={13} aria-hidden />
      </button>}
    </div>
  </section>;
}

export function FileWriteReceipt({ t, kind, relative, record, activeOwner, locate, approval }: {
  t: Text; kind: WriteKind; relative?: string; record?: WriteRecord; activeOwner: boolean;
  locate?: () => void; approval?: PermissionSource;
}) {
  const file = relative && <code className="write-relative">{relative}</code>;
  const actor = record?.actor;
  const origin = actor && <Origin actor={actor} t={t} />;
  if (kind === "writing") return <div className="write-running" data-testid="file-write-active">{file}{origin}</div>;
  const busy = kind === "busy";
  const Icon = busy ? FileLock2 : FileWarning;
  const active = !!record?.owner && activeOwner;
  const released = !!record?.owner && !active;
  const title = busy ? t(active ? "fileWrites.busy" : "fileWrites.oldBusy") : t("fileWrites.changed");
  return <section className="write-conflict" data-testid="file-write-conflict" data-reason={kind}>
    <div className="write-outcome">
      <Icon size={16} aria-hidden /><strong>{title}</strong><span>{t("fileWrites.notWritten")}</span>
    </div>
    {file}
    {busy && <Writer owner={record?.owner} active={active} locate={locate} t={t} />}
    {approval === "allowOnce" && <div className="write-approval">
      <ShieldCheck size={14} aria-hidden />{t("fileWrites.staleDecision")}
    </div>}
    <div className="write-guidance">
      {busy ? active ? <p>{t("fileWrites.wait")}</p> : released ? <p>{t("fileWrites.afterWait")}</p> :
        <><p>{t("fileWrites.replayed")}</p><p>{t("fileWrites.refresh")}</p></> :
        <><p>{t("fileWrites.stale")}</p><p>{t("fileWrites.refresh")}</p></>}
      {approval === "allowOnce" && <p>{t("fileWrites.approvalStale")}</p>}
    </div>
    {origin}
  </section>;
}
