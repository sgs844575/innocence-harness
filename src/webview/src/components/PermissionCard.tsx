// 权限批准卡：计划先读正文，普通请求再作决定；项目规则须显式预览并确认。
import { useLayoutEffect, useRef } from "react";
import { FileJson, RefreshCw, Shield } from "lucide-react";
import type { ChatPermissionEvent, PermissionChoice, PermissionResponseOptions, PermissionResult, PermissionRulesApi } from "../../../shared/ipc";
import { DenialNote } from "./permissions/DenialNote";
import { PermissionHeader } from "./permissions/PermissionHeader";
import { PlanBody, RequestArguments, RequestNotice } from "./permissions/PermissionRequestDetails";
import { ProjectRulesList } from "./permissions/ProjectRulesList";
import { RulePreview } from "./permissions/RulePreview";
import { PermissionAction } from "./permissions/permissionControls";
import { usePermissionCard } from "./permissions/usePermissionCard";
import { PrecheckDisplay } from "./chat/PrecheckDisplay";
import { cardAttributes, type CardIdentity } from "./pendingRequests/cards/CardIdentity";
import { revealRequestPart, useRequestFeedback } from "./pendingRequests/cards/useRequestFeedback";
import { usePendingCards } from "./pendingRequests/context";

export interface PermissionCardProps extends CardIdentity {
  t: (key: string) => string;
  request: ChatPermissionEvent;
  onRespond: (requestId: string, choice: PermissionChoice, options?: PermissionResponseOptions) => void | Promise<void | PermissionResult>;
  api?: PermissionRulesApi;
  note?: string;
  onNoteChange?: (note: string) => void;
  denialOpen?: boolean;
  onDenialOpenChange?: (open: boolean) => void;
}

export function PermissionCard(props: PermissionCardProps): React.JSX.Element {
  const { t, request } = props;
  const state = usePermissionCard(props);
  const pending = usePendingCards();
  const editDenial = useRef(false);
  const { cardRef, begin } = useRequestFeedback<HTMLElement>(state.saving, state.saveFailed);
  const denyTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocus = useRef<"preview" | "rules" | "deny" | null>(null);
  const plan = request.resource.kind === "plan";
  const hasPlan = plan && typeof request.args.plan === "string" && request.args.plan.trim().length > 0;
  const expired = request.ruleUnavailable === "expired";
  const planRuleUnavailable = plan && request.ruleUnavailable === "planKind";
  const canPreview = !plan && !request.ruleUnavailable;
  const canListRules = !plan && request.ruleUnavailable !== "expired" && request.ruleUnavailable !== "stale";

  useLayoutEffect(() => {
    // 用户重新定位同一张原卡时，退出规则清单，不触发任何决定。
    if (props.destination && state.view === "rules") state.closeRules();
  }, [props.destination]);

  useLayoutEffect(() => {
    // 预览入口、方向按钮和加载中的取消按钮都会被替换。焦点落空时回到卡壳，保留内层 Esc。
    const card = cardRef.current;
    if (state.view !== "preview" || !card || card.closest("[inert]")) return;
    if (document.activeElement === document.body) card.focus({ preventScroll: true });
    if (document.activeElement === card) revealRequestPart(card.querySelector<HTMLElement>("[data-rule-direction]"));
  }, [cardRef, state.view, state.preview]);

  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    if (target === "preview") state.previewTriggerRef.current?.focus();
    else if (target === "rules") state.rulesTriggerRef.current?.focus();
    else denyTriggerRef.current?.focus();
  }, [state.view, state.denialOpenValue, state.previewTriggerRef, state.rulesTriggerRef]);

  useLayoutEffect(() => {
    if (!state.denialOpenValue) return;
    if (!pending || editDenial.current || cardRef.current?.contains(document.activeElement)) {
      const note = cardRef.current?.querySelector<HTMLTextAreaElement>("textarea");
      note?.focus({ preventScroll: editDenial.current });
      if (editDenial.current) revealRequestPart(note);
    }
    editDenial.current = false;
  }, [state.denialOpenValue, state.view]);

  const restoreFocus = (target: "preview" | "rules" | "deny") => {
    pendingFocus.current = target;
  };

  const submit = async (choice: PermissionChoice, options?: PermissionResponseOptions) => {
    begin();
    return state.respond(choice, options);
  };

  const deny = () => {
    if (expired || state.saving) return;
    editDenial.current = true;
    state.setCanceledPreview(false);
    state.setDenialOpen(true);
  };

  const cancelDenial = () => {
    state.setDenialOpen(false);
    restoreFocus("deny");
  };

  const cancelPreview = () => {
    state.cancelPreview();
    restoreFocus("preview");
  };

  const saveRule = () => {
    if (state.preview.status !== "ready") return;
    const { data } = state.preview;
    const note = state.noteRef.current;
    const options: PermissionResponseOptions = { save: { token: data.token } };
    if (data.kind === "deny" && note.trim()) options.note = note;
    void submit(data.kind, options);
  };

  const fallback = async (choice: PermissionChoice) => {
    if (!state.saveFailed || state.saving) return;
    const note = state.noteRef.current;
    const options = choice === "deny" && note.trim() ? { note } : undefined;
    await submit(choice, options);
  };

  const fallbackLabel = state.preview.status === "ready" && state.preview.data.kind === "deny" ? "permission.card.deny" : "permission.card.allow";

  const onCardKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.repeat
      || event.nativeEvent.isComposing || event.keyCode === 229) return;
    // 普通卡本身没有可退出的子页面，把 Esc 留给外层辅助抽屉。
    if (!state.saving && state.view !== "preview" && !state.denialOpenValue) return;
    event.preventDefault();
    event.stopPropagation();
    if (state.saving) return;
    if (state.view === "preview") cancelPreview();
    else if (state.denialOpenValue) cancelDenial();
  };

  return (
    <div data-testid="permission-card">
      {state.view === "rules" ? (
        <ProjectRulesList
          t={t}
          sessionId={request.sessionId}
          api={state.port}
          onBackToRequest={() => { state.closeRules(); restoreFocus("rules"); }}
          key={`${request.sessionId}:${request.requestId}`}
        />
      ) : (
        <section
          ref={cardRef}
          {...cardAttributes(t, t(plan ? "permission.planApproval" : "permission.card.title"), request.requestId, props)}
          aria-busy={state.saving}
          data-sub={state.view === "preview" ? "preview" : state.denialOpenValue ? "deny" : "base"}
          onKeyDown={onCardKeyDown}
          className={`rise-in flex max-h-[min(52dvh,480px)] min-h-0 flex-col overflow-x-hidden overflow-y-auto rounded-(--radius-card) border border-(--color-border) bg-(--color-raised) p-(--space-4) text-(--color-foreground) shadow-(--shadow-card) motion-reduce:animate-none max-[560px]:p-(--space-3) [@media(max-height:760px)]:p-(--space-3) ${
            !plan && request.precheck && state.view !== "preview"
              ? ""
              : "[@media(max-height:760px)]:max-h-[min(44dvh,330px)] [@media(max-height:680px)]:max-h-[min(40dvh,280px)]"
          }`}
        >
          <div className="shrink-0"><PermissionHeader t={t} request={request} plan={plan} item={props.item} /></div>
          {!plan && request.precheck ? (
            <div className="mt-(--space-2) max-h-[min(20dvh,160px)] shrink-0 overflow-y-auto">
              <PrecheckDisplay t={t} precheck={request.precheck} toolName={request.toolName} target={request.resource.scope} pending compact />
            </div>
          ) : null}
          {expired ? (
            <div className="mt-(--space-2) flex items-start gap-(--space-3)">
              <Shield aria-hidden className="mt-(--space-1) size-(--icon-size-lg) shrink-0 text-(--color-tool-warn)" />
              <p role="status" className="m-0 min-w-0 flex-1 break-words text-(length:--font-size-body) leading-(--line-height-body) text-(--color-foreground-strong)">{t("permission.card.expired")}</p>
            </div>
          ) : (
            <>
              {plan ? <PlanBody t={t} request={request} /> : <RequestArguments args={request.args} />}
              {request.ruleUnavailable && !planRuleUnavailable ? <RequestNotice t={t} code={request.ruleUnavailable} /> : null}
              {state.canceledPreview ? <p role="status" className="mt-(--space-3) shrink-0 text-(length:--font-size-body) leading-(--line-height-body) text-(--color-muted)">{t("permission.card.previewCanceled")}</p> : null}
              {state.view === "preview" ? (
                <RulePreview
                  t={t}
                  preview={state.preview}
                  saving={state.saving}
                  note={state.noteValue}
                  canChangeKind={!state.saving}
                  onChooseKind={(kind) => void state.chooseKind(kind)}
                  onNoteChange={state.setNote}
                  onSave={saveRule}
                  onCancel={cancelPreview}
                  onReload={state.reloadPreview}
                />
              ) : state.denialOpenValue ? (
                <>
                  <DenialNote t={t} value={state.noteValue} disabled={state.saving} onChange={state.setNote} />
                  <div className="mt-(--space-3) flex shrink-0 flex-wrap items-center gap-(--space-2) [@media(min-width:561px)]:mt-(--space-4)">
                    <PermissionAction tone="danger" disabled={state.saving} onClick={() => void submit("deny", state.noteRef.current.trim() ? { note: state.noteRef.current } : undefined)}>{t("permission.card.deny")}</PermissionAction>
                    <PermissionAction tone="secondary" disabled={state.saving} onClick={cancelDenial}>{t("permission.card.cancel")}</PermissionAction>
                  </div>
                </>
              ) : (
                <>
                  {canListRules ? (
                    <div className="mt-(--space-3) flex flex-wrap items-center gap-(--space-2)">
                      <button ref={state.rulesTriggerRef} type="button" disabled={state.saving} onClick={() => state.setView("rules")} className="inline-flex h-(--layout-control-height) items-center gap-(--space-1) rounded-(--radius-control) border border-transparent px-(--space-2) text-(length:--font-size-small) font-(--font-weight-medium) whitespace-nowrap text-(--color-muted) transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) hover:bg-(--color-hover) hover:text-(--color-foreground) focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-(--focus-ring-offset) focus-visible:outline-(--color-accent) motion-reduce:transition-none [&>svg]:size-(--icon-size-sm)"><FileJson aria-hidden />{t("permission.rules.title")}</button>
                    </div>
                  ) : null}
                  <div data-testid="permission-actions" role="group" aria-label={t("chat.precheck.yourDecisionAria")} className="mt-(--space-3) flex shrink-0 flex-wrap items-center gap-(--space-2) [@media(min-width:561px)]:mt-(--space-4)">
                    {plan ? (
                      hasPlan ? <PermissionAction tone="primary" disabled={state.saving} onClick={() => void submit("allow")}>{t("permission.card.approvePlan")}</PermissionAction> : null
                    ) : (
                      <>
                        <PermissionAction tone="primary" disabled={state.saving} onClick={() => void submit("allow")}>{t("permission.card.allow")}</PermissionAction>
                        <PermissionAction tone="secondary" disabled={state.saving} onClick={() => void submit("allowSession")}>{t("permission.card.allowSession")}</PermissionAction>
                      </>
                    )}
                    <button ref={denyTriggerRef} type="button" disabled={state.saving} onClick={deny} className="inline-flex h-(--layout-control-height) shrink-0 items-center justify-center rounded-(--radius-control) border border-(--color-border) bg-(--color-raised) px-(--space-3) text-(length:--font-size-small) font-(--font-weight-emphasis) whitespace-nowrap text-(--color-tool-err) transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) hover:bg-[color-mix(in_srgb,var(--color-tool-err)_10%,transparent)] focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-(--focus-ring-offset) focus-visible:outline-(--color-accent) disabled:opacity-(--state-disabled-opacity) motion-reduce:transition-none">{t("permission.card.deny")}</button>
                    {canPreview ? (
                      <button ref={state.previewTriggerRef} type="button" disabled={state.saving} onClick={() => { state.setCanceledPreview(false); state.setView("preview"); }} className="ml-auto inline-flex h-(--layout-control-height) items-center gap-(--space-1) rounded-(--radius-control) border border-transparent px-(--space-2) text-(length:--font-size-small) font-(--font-weight-medium) whitespace-nowrap text-(--color-muted) transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) hover:bg-(--color-hover) hover:text-(--color-foreground) focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-(--focus-ring-offset) focus-visible:outline-(--color-accent) disabled:opacity-(--state-disabled-opacity) motion-reduce:transition-none"><FileJson aria-hidden />{t("permission.card.previewRule")}</button>
                    ) : null}
                  </div>
                </>
              )}
              {state.saving && <div className="mt-2 request-hint" role="status">{t("pending.card.sending")}</div>}
              {state.saveFailed && state.view === "request" && (
                <p role="alert" data-request-error="" className="mt-2 request-error">{t("pending.card.replyError")}</p>
              )}
              {state.saveFailed && state.view === "preview" ? (
                <div role="alert" data-request-error="" className="mt-(--space-3) flex flex-wrap items-center gap-(--space-2) text-(length:--font-size-body) leading-(--line-height-body)">
                      <span className="min-w-0 flex-1 break-words text-(--color-tool-err)">{t(state.saveFailureCode === "stale" ? "permission.card.configChanged" : state.saveFailureCode === "expired" ? "permission.card.expired" : "permission.card.saveFailed")}</span>
                      {state.saveFailureCode === "stale" || state.saveFailureCode === "expired" ? (
                        <PermissionAction tone="secondary" disabled={state.saving} onClick={state.reloadPreview}><RefreshCw aria-hidden />{t("permission.card.reloadPreview")}</PermissionAction>
                      ) : (
                        <PermissionAction tone="secondary" disabled={state.saving} data-single-deny onClick={() => void fallback(state.preview.status === "ready" ? state.preview.data.kind : "allow")}>{t(fallbackLabel)}</PermissionAction>
                      )}
                    </div>
              ) : null}
            </>
          )}
          {expired ? (
            <div className="mt-(--space-4)"><PermissionAction tone="secondary" onClick={() => { state.closeRules(); }}>{t("permission.card.close")}</PermissionAction></div>
          ) : null}
        </section>
      )}
    </div>
  );
}
