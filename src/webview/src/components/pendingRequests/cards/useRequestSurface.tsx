import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import type { ChatPermissionEvent, ChatQuestionEvent, PermissionChoice, PermissionResponseOptions } from "../../../../../shared/ipc";
import { samePendingRequest, type PendingRequestItem } from "../../../../../shared/pendingRequestsIpc";
import { PermissionCard, type PermissionCardProps } from "../../PermissionCard";
import { QuestionCard } from "../../QuestionCard";
import { usePendingCards } from "../context";
import { guardClick, guardRepeat } from "./CardIdentity";
import type { ReplayRequest } from "./useRequestCards";
import type { QuestionResponder } from "./questionDrafts";

export interface RequestCardProps {
  pendingPermissions?: ChatPermissionEvent[];
  permissionNotes?: Record<string, string>;
  permissionDenialOpen?: Record<string, boolean>;
  onPermissionNote?: (requestId: string, note: string) => void;
  onPermissionDenialOpen?: (requestId: string, open: boolean) => void;
  onPermissionRespond: PermissionCardProps["onRespond"];
  question: ChatQuestionEvent | null;
  onQuestionRespond: QuestionResponder;
  onReplayRequest?: ReplayRequest;
}

type Input = RequestCardProps & {
  surface: "chat" | "aux";
  sessionId?: string;
  historyLoading?: boolean;
  t: (key: string) => string;
};

type Receipt = `pending.card.${"allowed" | "sessionAllowed" | "denied" | "submitted" | "skipped"}`
  | `permission.receipt.${"savedAllow" | "savedDeny" | "savedDenyNote"}`;
interface Result { target: PendingRequestItem; receipt: Receipt }

function permissionMessage(choice: PermissionChoice, options?: PermissionResponseOptions): Receipt {
  if (choice === "allowSession") return "pending.card.sessionAllowed";
  if (choice === "allow") return options?.save ? "permission.receipt.savedAllow" : "pending.card.allowed";
  if (!options?.save) return "pending.card.denied";
  return options.note?.trim() ? "permission.receipt.savedDenyNote" : "permission.receipt.savedDeny";
}

function reference({ sessionId, requestId, kind, serial }: PendingRequestItem) {
  return { sessionId, requestId, kind, serial };
}

/** 主、辅会话只查自己的原卡。定位一次后，刷新和新请求都不再接管用户焦点。 */
export function useRequestSurface({
  t, surface, sessionId, historyLoading, onReplayRequest, pendingPermissions = [], question,
  permissionNotes = {}, permissionDenialOpen = {}, onPermissionNote, onPermissionDenialOpen,
  onPermissionRespond, onQuestionRespond,
}: Input) {
  const pending = usePendingCards();
  const target = pending?.target?.surface === surface && pending.target.sessionId === sessionId ? pending.target : undefined;
  const candidates = pending?.items.filter(item => item.sessionId === sessionId && item.surface === surface) ?? [];
  const selected = target && candidates.find(item => samePendingRequest(item, target) && !item.archived);
  const previous = useRef(new Map<string, PendingRequestItem>());
  const [outcome, setOutcome] = useState<Result>();
  const receipt = outcome?.target === target ? outcome?.receipt : undefined;
  const dock = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const handled = useRef<PendingRequestItem>(undefined);
  const returned = useRef<PendingRequestItem>(undefined);
  const probing = useRef<PendingRequestItem>(undefined);
  const [checked, setChecked] = useState<PendingRequestItem>();
  const latest = useRef(target);
  latest.current = target;
  const live = new Map<string, PendingRequestItem>();

  function identity(request: ChatPermissionEvent | ChatQuestionEvent, kind: PendingRequestItem["kind"]) {
    if (sessionId && request.sessionId !== sessionId) return;
    const key = JSON.stringify([request.sessionId, request.requestId, kind]);
    const known = previous.current.get(key);
    const item = candidates.find(row => row.kind === kind && row.requestId === request.requestId);
    const origin = request.origin;
    if (item && origin && (["routeId", "childId", "taskId"] as const)
      .some(field => item[field] && origin[field] && item[field] !== origin[field])) return;
    // 实时卡可先于清单到达。只有已经证实过的原卡才可依据后续清单撤下。
    if (known) live.set(key, known);
    if (pending?.ready && known && !item) return;
    if (item) live.set(key, item);
    const destination = item && item === selected ? target : undefined;
    if (destination && receipt) return;
    return { key, item, destination };
  }

  function report(destination: PendingRequestItem | undefined, receipt: Receipt) {
    if (destination && latest.current === destination) setOutcome({ target: destination, receipt });
  }

  const permissions = pendingPermissions.map(request => {
    const match = identity(request, "permission");
    if (!match) return null;
    const { key, item, destination } = match;
    const id = request.requestId;
    return <PermissionCard
      key={key} t={t} request={request} item={item} destination={destination}
      note={permissionNotes[id]}
      onNoteChange={note => onPermissionNote?.(id, note)}
      denialOpen={onPermissionDenialOpen || Object.hasOwn(permissionDenialOpen, id) ? permissionDenialOpen[id] === true : undefined}
      onDenialOpenChange={onPermissionDenialOpen && (open => onPermissionDenialOpen(id, open))}
      onRespond={async (...args) => {
        const result = await onPermissionRespond(...args);
        const [, choice, options] = args;
        if (result?.ok || (result === undefined && !options?.save))
          report(destination, permissionMessage(choice, options));
        return result;
      }}
    />;
  });
  const match = question && identity(question, question.kind ?? "question");
  const asking = match && question && <QuestionCard
    key={match.key} t={t} item={match.item} destination={match.destination} request={question}
    onRespond={async (id, answer) => {
      await onQuestionRespond(id, answer);
      report(match.destination, answer === null ? "pending.card.skipped" : "pending.card.submitted");
    }}
  />;

  useLayoutEffect(() => {
    previous.current = live;
    if (!target || !pending) {
      handled.current = undefined;
      returned.current = undefined;
      probing.current = undefined;
      return;
    }
    if (handled.current === target) {
      if ((!selected || receipt) && returned.current !== target) {
        returned.current = target;
        if (document.activeElement === document.body) back.current?.focus({ preventScroll: true });
      }
      return;
    }
    if (!pending.ready || historyLoading) return;
    const node = dock.current?.querySelector<HTMLElement>('[data-located="true"]');
    if (selected && !node && onReplayRequest && checked !== target) {
      if (probing.current === target) return;
      probing.current = target;
      const verify = () => { if (latest.current === target) setChecked(target); };
      void onReplayRequest(reference(target)).then(verify, verify);
      return;
    }
    handled.current = target;
    if (node && selected && node.isConnected && !node.closest("[inert]")) {
      node.focus({ preventScroll: true });
      if (document.activeElement === node) {
        node.scrollTop = 0;
        node.scrollIntoView?.({ behavior: "instant", block: "start", inline: "nearest" });
        pending.arrived(reference(target));
        return;
      }
    }
    pending.unavailable(reference(target));
  });

  const message = receipt ?? (pending?.ready && !selected && handled.current === target ? "pending.card.removed" : undefined);
  return {
    header: pending && target && (
      <div className="request-jump">
        {pending.backToConnections && <button type="button" data-testid="pending-connection-back"
          onClick={pending.backToConnections} onClickCapture={guardClick} onKeyDownCapture={guardRepeat}>
          <ArrowLeft size={14} strokeWidth={1.5} aria-hidden />
          {t("pending.source.backStatus")}
        </button>}
        <button type="button" ref={back} data-testid="pending-request-back" aria-label={t("pending.card.back")}
          onClick={pending.open} onClickCapture={guardClick} onKeyDownCapture={guardRepeat}>
          <ArrowLeft size={14} strokeWidth={1.5} aria-hidden />
          {t("pending.card.back")}
          {pending.ready && pending.items.length > 0 && <span className="request-count">{pending.items.length}</span>}
        </button>
        {message && <span role="status">{t(message)}</span>}
      </div>
    ),
    cards: (permissions.some(Boolean) || asking) && (
      <div ref={dock} data-testid={surface === "aux" ? "aux-chat-approval-dock" : "chat-approval-dock"}
        data-surface={surface} className="request-stack scrollbar-thin min-h-0 shrink overflow-y-auto">
        <div>{permissions}{asking}</div>
      </div>
    ),
  };
}
