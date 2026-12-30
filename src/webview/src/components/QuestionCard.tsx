import { serviceLabel } from "../lib/connectionSource";
import type { ChatQuestionEvent } from "../../../shared/ipc";
import { cardAttributes, CardOrigin, type CardIdentity } from "./pendingRequests/cards/CardIdentity";
import { useQuestionDraft } from "./pendingRequests/cards/QuestionDraftProvider";
import type { QuestionResponder } from "./pendingRequests/cards/questionDrafts";
import { useRequestFeedback } from "./pendingRequests/cards/useRequestFeedback";

interface Props extends CardIdentity {
  t: (key: string) => string;
  request: ChatQuestionEvent;
  onRespond: QuestionResponder;
}

/** 问答和账号授权都只接受原卡上明确选择的选项。 */
export function QuestionCard({ t, request, onRespond, ...identity }: Props): React.JSX.Element | null {
  const draft = useQuestionDraft(request);
  const busy = draft.phase === "saving";
  const { cardRef, begin } = useRequestFeedback<HTMLDivElement>(busy, draft.phase === "failed");
  if (draft.phase === "done") return null;
  const respond = (skip = false) => {
    begin();
    void draft.respond(onRespond, skip);
  };
  const title = request.extension && request.kind === "authorization"
    ? t("extension.connections.authorization") : t("question.card.title");
  return (
    <div
      ref={cardRef} {...cardAttributes(t, title, request.requestId, identity)}
      aria-busy={busy}
      data-testid="question-card"
      className="rounded-(--radius-card) border border-(--color-border) bg-(--color-raised) p-4 shadow-(--shadow-card)"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{title}</h2>
        {identity.item && <CardOrigin t={t} item={identity.item} />}
      </div>
      {request.extension && <div className="request-hint mt-2 wrap-anywhere">
        {!identity.item?.service && <bdi className="mr-2 font-mono">{serviceLabel(t, request.extension.service, request.extension.serviceOrigin)}</bdi>}
        {request.extension.purpose}
      </div>}
      <div className="mt-3 space-y-4">
        {request.questions.map((question, index) => (
          <div key={index} data-testid={"question-item-" + index} role="group" aria-label={question.question}>
            <div className="flex flex-wrap items-baseline gap-2">
              {question.header && !(request.extension && request.kind === "authorization") && (
                <span className="max-w-full rounded-(--radius-pop) bg-(--color-hover) px-2 py-0.5 request-hint">
                  {question.header}
                </span>
              )}
              <span className="min-w-0 wrap-anywhere text-(--color-foreground)">{question.question}</span>
              {question.multiSelect && <span className="request-hint">{t("question.card.multiHint")}</span>}
            </div>
            <div className="mt-2 flex flex-col gap-1.5">
              {question.options.map((option) => {
                const selected = (draft.selections[index] ?? []).includes(option.label);
                return (
                  <button
                    key={option.label}
                    type="button"
                    disabled={busy}
                    aria-pressed={selected}
                    onClick={() => draft.toggle(index, option.label)}
                    className={
                      "rounded-(--radius-pop) border px-3 py-1.5 text-left transition-colors duration-(--duration-quick) motion-reduce:transition-none " +
                      (selected
                        ? "border-(--color-accent) bg-(--color-selected) text-(--color-foreground-strong)"
                        : "border-(--color-border) text-(--color-foreground) hover:bg-(--color-hover)")
                    }
                  >
                    <span className="wrap-anywhere text-sm">{option.label}</span>
                    {option.description && <span className="ml-2 request-hint">{option.description}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2 text-(length:--font-size-small)">
        <button
          type="button"
          disabled={busy || !draft.answered()}
          onClick={() => respond()}
          className="h-7 rounded-(--radius-control) bg-(--color-foreground-strong) px-3 text-(--color-background) hover:opacity-90 disabled:cursor-default disabled:opacity-40"
        >
          {t("question.card.submit")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => respond(true)}
          className="h-7 rounded-(--radius-control) border border-(--color-border) px-3 text-(--color-foreground) hover:bg-(--color-hover) disabled:opacity-40"
        >
          {t("question.card.skip")}
        </button>
      </div>
      {busy && <div className="request-hint mt-2" role="status">{t("pending.card.sending")}</div>}
      {draft.phase === "failed" && <p className="request-error mt-2" role="alert" data-request-error="">{t("pending.card.replyError")}</p>}
    </div>
  );
}
