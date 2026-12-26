// 项目规则清单：审批卡与设置共用，只发送会话 ID 和主进程签发的规则 token。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FileJson, Folder, RefreshCw, ShieldBan, ShieldCheck, TriangleAlert } from "lucide-react";
import type { PermissionRulesApi, PermissionRuleEntry, PermissionRuleList, PermissionResult } from "../../../../shared/ipc";
import { api as ipcApi, hasBridge } from "../../lib/ipc";
import { LoadingSpinner, PermissionAction } from "./permissionControls";
import { formatText, revokeFailureText, ruleText, type Translate } from "./permissionPresentation";

interface ProjectRulesListProps {
  t: Translate;
  sessionId: string;
  /** 可选端口用于设置页和测试；默认走现有 IPC 客户端。 */
  api?: PermissionRulesApi;
  onBackToRequest?: () => void;
}

type LoadState = "loading" | "ready" | "failed" | "noWorkspace";

export function ProjectRulesList({ t, sessionId, api, onBackToRequest }: ProjectRulesListProps): React.JSX.Element {
  const port = api ?? (hasBridge() ? ipcApi : undefined);
  const portRef = useRef(port);
  portRef.current = port;
  const rootRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(sessionId);
  const loadSequence = useRef(0);
  const revokeSequence = useRef(0);
  const revokingRef = useRef(false);
  const pendingFocus = useRef<{ token: string | null } | null>(null);
  const [state, setState] = useState<LoadState>("loading");
  const [data, setData] = useState<Extract<PermissionRuleList, { ok: true }> | null>(null);
  const [confirmToken, setConfirmToken] = useState<string | null>(null);
  const [revokingToken, setRevokingToken] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async (preserveNotice = false) => {
    const sequence = ++loadSequence.current;
    const targetSession = activeRef.current;
    const targetPort = portRef.current;
    setState("loading");
    setData(null);
    setConfirmToken(null);
    if (!preserveNotice) setNotice(null);
    if (!targetSession || !targetPort) {
      setState(targetSession ? "failed" : "noWorkspace");
      return;
    }
    try {
      const result = await targetPort.listPermissionRules(targetSession);
      if (sequence !== loadSequence.current || targetSession !== activeRef.current) return;
      if (result.ok) {
        setData(result);
        setState("ready");
      } else {
        setState(result.reasonCode === "noWorkspace" ? "noWorkspace" : "failed");
      }
    } catch {
      if (sequence !== loadSequence.current || targetSession !== activeRef.current) return;
      setState("failed");
    }
  }, []);

  useEffect(() => {
    activeRef.current = sessionId;
    loadSequence.current += 1;
    revokeSequence.current += 1;
    revokingRef.current = false;
    pendingFocus.current = null;
    setRevokingToken(null);
    void load();
    return () => { loadSequence.current += 1; };
  }, [sessionId, load]);

  // 进入清单时把焦点交给容器；后续异步读取不再抢走焦点。
  useLayoutEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    if (!confirmToken) return;
    const row = rootRef.current?.querySelector<HTMLElement>(`[data-rule-token="${CSS.escape(confirmToken)}"]`);
    row?.querySelector<HTMLButtonElement>("[role='group'] button")?.focus();
  }, [confirmToken]);

  useLayoutEffect(() => {
    const focus = pendingFocus.current;
    if (!focus) return;
    pendingFocus.current = null;
    const row = focus.token
      ? rootRef.current?.querySelector<HTMLElement>(`[data-rule-token="${CSS.escape(focus.token)}"]`)
      : null;
    const target = row?.querySelector<HTMLButtonElement>("[data-revoke-action]")
      ?? rootRef.current?.querySelector<HTMLButtonElement>("[data-revoke-action]")
      ?? rootRef.current;
    target?.focus({ preventScroll: true });
  }, [state, data, confirmToken]);

  const requestFocus = (token: string | null) => {
    pendingFocus.current = { token };
  };

  const reload = () => {
    requestFocus(null);
    void load();
  };

  const cancelRevoke = (token: string) => {
    setConfirmToken(null);
    setNotice(null);
    requestFocus(token);
  };

  const revoke = async (entry: PermissionRuleEntry) => {
    const targetPort = portRef.current;
    if (!targetPort || revokingRef.current) return;
    const targetSession = activeRef.current;
    const sequence = ++revokeSequence.current;
    revokingRef.current = true;
    setRevokingToken(entry.token);
    setNotice(null);
    try {
      const result: PermissionResult = await targetPort.revokePermissionRule(targetSession, entry.token);
      if (targetSession !== activeRef.current || sequence !== revokeSequence.current) return;
      if (result.ok) {
        setData((current) => current ? { ...current, rules: current.rules.filter((item) => item.token !== entry.token) } : current);
        setConfirmToken(null);
        setNotice({ ok: true, text: t("permission.rules.revoked") });
        // 快照版本变化后其余 token 全部失效；重新读取，不保留旧凭据。
        await load(true);
        if (targetSession === activeRef.current && sequence === revokeSequence.current) requestFocus(null);
      } else {
        setConfirmToken(null);
        setNotice({ ok: false, text: revokeFailureText(t, result.reasonCode) });
        requestFocus(entry.token);
      }
    } catch {
      if (targetSession !== activeRef.current || sequence !== revokeSequence.current) return;
      setConfirmToken(null);
      setNotice({ ok: false, text: t("permission.rules.revokeFailed") });
      requestFocus(entry.token);
    } finally {
      if (targetSession === activeRef.current && sequence === revokeSequence.current) {
        revokingRef.current = false;
        setRevokingToken(null);
      }
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (revokingRef.current) return;
    if (confirmToken) {
      cancelRevoke(confirmToken);
      return;
    }
    onBackToRequest?.();
  };

  const groups = (["allow", "deny"] as const).map((kind) => ({
    kind,
    items: (data?.rules ?? []).filter((entry) => entry.kind === kind),
  })).filter((group) => group.items.length > 0);

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-testid="project-rules-list"
      className="min-w-0 rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) text-(--color-foreground) shadow-(--shadow-card) focus:outline-none"
    >
      <div className="flex flex-col gap-(--space-1) border-b border-(--color-hairline) p-(--space-4)">
        <h2 className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) leading-(--line-height-body) text-(--color-foreground-strong)">{t("permission.rules.title")}</h2>
        <p className="m-0 text-(length:--font-size-body) leading-(--line-height-body) text-(--color-muted)">{t("permission.rules.hint")}</p>
      </div>
      {onBackToRequest ? (
        <div className="border-b border-(--color-hairline) p-(--space-2)">
          <PermissionAction tone="ghost" onClick={onBackToRequest}>{t("permission.rules.backToRequest")}</PermissionAction>
        </div>
      ) : null}
      {state === "ready" && data ? (
        <div className="flex flex-wrap items-center gap-(--space-1) gap-x-(--space-2) border-b border-(--color-hairline) px-(--space-4) py-(--space-3) text-(length:--font-size-body) leading-(--line-height-body) text-(--color-muted)">
          <Folder aria-hidden className="size-(--icon-size-sm) shrink-0" />
          <span>{t("permission.card.project")}</span>
          <span className="font-(--font-weight-emphasis) break-words text-(--color-foreground-strong)">{data.project}</span>
          <span aria-hidden className="text-(--color-faint)">·</span>
          <span>{t("permission.card.configFile")}</span>
          <code className="font-mono text-(length:--font-size-small) break-words text-(--color-foreground-strong)">{data.file}</code>
        </div>
      ) : null}
      {notice ? (
        <div role={notice.ok ? "status" : "alert"} className={`flex flex-wrap items-center gap-(--space-2) border-b border-(--color-hairline) px-(--space-4) py-(--space-3) text-(length:--font-size-body) leading-(--line-height-body) ${notice.ok ? "text-(--color-tool-ok)" : "text-(--color-tool-err)"}`}>
          {notice.ok ? <ShieldCheck aria-hidden className="size-(--icon-size-sm) shrink-0" /> : <TriangleAlert aria-hidden className="size-(--icon-size-sm) shrink-0" />}
          <span className="min-w-0 flex-1 break-words text-(--color-foreground-strong)">{notice.text}</span>
        </div>
      ) : null}
      {state === "loading" ? (
        <div role="status" aria-live="polite" className="flex flex-col items-center gap-(--space-2) p-(--space-8) text-center text-(--color-muted)">
          <LoadingSpinner className="text-(--color-muted)" />
          <p className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("permission.rules.loading")}</p>
        </div>
      ) : state === "failed" ? (
        <div role="alert" className="flex flex-col items-center gap-(--space-2) p-(--space-8) text-center">
          <span className="grid size-(--space-10) place-items-center rounded-(--radius-pop) bg-(--color-surface) text-(--color-tool-warn)"><TriangleAlert aria-hidden className="size-(--icon-size-lg)" /></span>
          <p className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("permission.rules.loadFailed")}</p>
          <p className="m-0 max-w-(--layout-commit-dialog-width) text-(length:--font-size-body) leading-(--line-height-body) text-(--color-muted)">{t("permission.rules.loadFailedDesc")}</p>
          <PermissionAction tone="secondary" onClick={reload}><RefreshCw aria-hidden />{t("permission.rules.reload")}</PermissionAction>
        </div>
      ) : state === "noWorkspace" ? (
        <div className="flex flex-col items-center gap-(--space-2) p-(--space-8) text-center">
          <span className="grid size-(--space-10) place-items-center rounded-(--radius-pop) bg-(--color-surface) text-(--color-muted)"><Folder aria-hidden className="size-(--icon-size-lg)" /></span>
          <p className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("permission.rules.noWorkspace")}</p>
          <p className="m-0 text-(length:--font-size-body) leading-(--line-height-body) text-(--color-muted)">{t("permission.rules.noWorkspaceDesc")}</p>
        </div>
      ) : groups.length === 0 ? (
        <div className="flex flex-col items-center gap-(--space-2) p-(--space-8) text-center">
          <span className="grid size-(--space-10) place-items-center rounded-(--radius-pop) bg-(--color-surface) text-(--color-muted)"><FileJson aria-hidden className="size-(--icon-size-lg)" /></span>
          <p className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("permission.rules.emptyTitle")}</p>
          <p className="m-0 text-(length:--font-size-body) leading-(--line-height-body) text-(--color-muted)">{t("permission.rules.emptyDesc")}</p>
        </div>
      ) : groups.map((group) => (
        <section key={group.kind} role="region" aria-label={t(`permission.rules.${group.kind}Group`)} className="py-(--space-2) not-first:border-t not-first:border-(--color-hairline)">
          <div className="flex items-center gap-(--space-2) px-(--space-4) py-(--space-2)">
            {group.kind === "allow" ? <ShieldCheck aria-hidden className="size-(--icon-size-md) text-(--color-tool-ok)" /> : <ShieldBan aria-hidden className="size-(--icon-size-md) text-(--color-tool-err)" />}
            <h3 className="m-0 text-(length:--font-size-small) font-(--font-weight-emphasis) tracking-(--tracking-ui) text-(--color-muted)">{t(`permission.rules.${group.kind}Group`)}</h3>
            <span className="font-mono text-(length:--font-size-meta) text-(--color-faint)">{formatText(t, "permission.rules.count", { n: group.items.length })}</span>
          </div>
          <ul aria-label={t(`permission.rules.${group.kind}Group`)} tabIndex={0} className="m-0 max-h-95 list-none overflow-y-auto px-(--space-2) focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-[calc(-1*var(--focus-ring-width))] focus-visible:outline-(--color-accent)">
            {group.items.map((entry) => {
              const text = ruleText(t, entry);
              const confirming = confirmToken === entry.token;
              const revoking = revokingToken === entry.token;
              return (
                <li key={entry.token} data-rule-token={entry.token} className="flex flex-wrap items-center gap-(--space-2) gap-x-(--space-3) px-(--space-2) py-(--space-3) not-first:border-t not-first:border-(--color-hairline)">
                  <span aria-hidden className={group.kind === "allow" ? "text-(--color-tool-ok)" : "text-(--color-tool-err)"}>
                    {group.kind === "allow" ? <ShieldCheck className="size-(--icon-size-sm)" /> : <ShieldBan className="size-(--icon-size-sm)" />}
                  </span>
                  <div className="flex min-w-0 flex-1 basis-50 flex-col gap-(--space-1)">
                    <div className="break-words text-(length:--font-size-body) leading-(--line-height-body) text-(--color-foreground-strong)">{text}</div>
                    <div className="flex flex-wrap items-baseline gap-(--space-1) gap-x-(--space-2) text-(length:--font-size-small) leading-(--line-height-body) text-(--color-muted)">
                      <span>{formatText(t, "permission.rules.scopeValue", { scope: t("permission.card.scope"), value: t("permission.card.projectScope") })}</span>
                      <span aria-hidden>·</span>
                      <code className="font-mono text-(length:--font-size-small) break-words text-(--color-muted)">{`permissions.${entry.kind} · ${entry.spec}`}</code>
                    </div>
                  </div>
                  {!confirming ? (
                    <div className="ml-auto flex flex-wrap items-center gap-(--space-2)">
                      <PermissionAction tone="ghost" disabled={revoking} data-revoke-action label={formatText(t, "permission.rules.revokeOne", { text })} onClick={() => { setConfirmToken(entry.token); setNotice(null); }}>
                        {revoking ? t("permission.rules.revoking") : t("permission.rules.revoke")}
                      </PermissionAction>
                    </div>
                  ) : (
                    <div role="group" aria-label={t("permission.rules.confirmTitle")} className="flex min-w-0 flex-[1_1_100%] flex-wrap items-center gap-(--space-2) gap-x-(--space-3) rounded-(--radius-control) bg-(--color-surface) p-(--space-3)">
                      <div className="flex min-w-0 flex-1 basis-50 flex-col gap-(--space-1)">
                        <div className="text-(length:--font-size-small) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("permission.rules.confirmTitle")}</div>
                        <div className="text-(length:--font-size-body) leading-(--line-height-body) text-(--color-muted)">{t("permission.rules.confirmDesc")}</div>
                      </div>
                      <div className="ml-auto flex flex-wrap items-center gap-(--space-2)">
                        <PermissionAction tone="danger" disabled={revoking} label={formatText(t, "permission.rules.confirmRevokeOne", { text })} onClick={() => void revoke(entry)}>
                          {revoking ? <LoadingSpinner /> : null}{revoking ? t("permission.rules.revoking") : t("permission.rules.confirmRevoke")}
                        </PermissionAction>
                        <PermissionAction tone="secondary" disabled={revoking} onClick={() => cancelRevoke(entry.token)}>{t("permission.rules.cancel")}</PermissionAction>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
