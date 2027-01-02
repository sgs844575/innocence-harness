import { useEffect, useLayoutEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { ConnectionTarget } from "../../../../shared/extensionConnectionsIpc";
import type { PendingRequestsApi } from "../../../../shared/pendingRequestsIpc";
import type { InnocenceCodeApi } from "../../../../shared/ipc";
import { createComposerDrafts } from "../../state/composerDrafts";
import type { DockTabInstance } from "../../state/dockTabs";
import { isDockDrawer } from "../../state/shellLayout";
import type { useGuardedView } from "../automation/navigation/useGuardedView";
import { attachAuxiliary } from "./auxiliary";
import { usePendingNavigation } from "./usePendingNavigation";
import { usePendingList } from "./list/usePendingList";
import { PendingRequestsEntry } from "./list/PendingRequestsEntry";
import { PendingRequestsDialog } from "./list/PendingRequestsDialog";

interface SurfaceInput extends ReturnType<typeof useGuardedView> {
  client?: PendingRequestsApi & Pick<InnocenceCodeApi, "chatPendingPermissions" | "listPendingQuestions">;
  t: (key: string) => string;
  activeId: string | null;
  select: (id: string) => void;
  dockOpen: boolean;
  tabs: DockTabInstance[];
  current: string | null;
  changeTabs: Dispatch<SetStateAction<DockTabInstance[]>>;
  activate: (id: string) => void;
  showDock: (open: boolean) => void;
  onConnections?: (target: ConnectionTarget) => void;
}

/** 清单、主会话与辅助对话共用一套定位状态。辅助标签只接回主机核实过的会话。 */
export function usePendingSurface(input: SurfaceInput) {
  const { t, client, view, activeId, tabs, dockOpen, current, guardRef, openCreated } = input;
  const state = usePendingList(client);
  const activeTab = dockOpen && tabs.find(tab => tab.id === current && tab.kind === "aux");
  const auxId = activeTab ? activeTab.sessionId : undefined;
  const request = usePendingNavigation({
    client, activeId, auxId, inChat: view === "chat", guarded: !!guardRef.current,
    snapshot: state.snapshot, ready: state.phase === "ready", refresh: state.refresh,
    latestRevision: state.latestRevision,
    // 只在用户明确选择并由主进程验证后，确认对应原卡仍能回放。
    canReplay: async ref => {
      if (!client) return false;
      const rows = ref.kind === "permission" ? await client.chatPendingPermissions(ref.sessionId)
        : await client.listPendingQuestions(ref.sessionId);
      return rows.some(row => row.sessionId === ref.sessionId && row.requestId === ref.requestId);
    },
    afterConfirm: openCreated,
    onConnections: input.onConnections,
    dispatch(item) {
      // 编辑器离开后的导航由 openCreated 在复核成功时统一完成。
      if (!guardRef.current && view !== "chat") input.setView("chat");
      if (item.surface === "aux") {
        const sessionId = item.sessionId;
        const now = Date.now();
        const tab = tabs.find(row => row.kind === "aux" && row.sessionId === sessionId);
        input.changeTabs(previous => attachAuxiliary(previous, sessionId, now));
        input.activate(tab?.id ?? "aux:" + sessionId);
        input.showDock(true);
      } else {
        if (isDockDrawer(window.innerWidth)) input.showDock(false);
        input.select(item.sessionId);
      }
    },
  });
  const drafts = useRef<ReturnType<typeof createComposerDrafts> | undefined>(undefined);
  if (activeTab && !drafts.current) drafts.current = createComposerDrafts();
  const auxDrafts = drafts.current;
  const knownAux = useRef<string[]>([]);
  useEffect(() => {
    const ids = tabs.flatMap(tab => tab.kind === "aux" && tab.sessionId ? [tab.sessionId] : []);
    if (knownAux.current.some(id => !ids.includes(id))) auxDrafts?.prune(new Set(ids));
    knownAux.current = ids;
  }, [auxDrafts, tabs]);

  const { cards, open, close, locate, modal, opener } = request;
  const selected = cards?.target;
  const auxRequest = selected?.surface === "aux" && selected.sessionId === auxId;
  const restoreDrawer = useRef(false);
  useLayoutEffect(() => {
    if (!dockOpen && restoreDrawer.current && isDockDrawer(window.innerWidth)) {
      const from = opener.current;
      const target = from?.isConnected && !from.closest("[inert], [aria-hidden=true]") ? from :
        document.querySelector<HTMLElement>("[data-pending-entry]:not([inert] *)");
      if (document.activeElement === document.body || document.activeElement?.closest("[inert]"))
        target?.focus({ preventScroll: true });
    }
    restoreDrawer.current = auxRequest;
  }, [dockOpen, auxRequest, opener]);

  return {
    cards, auxDrafts, locateConnection: request.locateConnection,
    openList: cards && (state.phase !== "ready" || state.snapshot.items.length > 0) ? open : undefined,
    dialog: modal && cards && <PendingRequestsDialog state={state} t={t} onLocate={locate} onClose={close} {...modal} />,
    entry: (compact: boolean, dismiss?: () => void) => cards &&
      <PendingRequestsEntry t={t} state={state} compact={compact} expanded={!!modal} onOpen={() => { dismiss?.(); open(); }} />,
    closeDrawer: auxRequest ? () => input.showDock(false) : undefined,
    keepFocus: !!modal || !!(selected && state.snapshot.items.some(item => item.serial === selected.serial)),
  };
}
