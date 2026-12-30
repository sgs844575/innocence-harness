import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { BudgetChange, BudgetTarget } from "../../../../../shared/budgetIpc";
import type { BudgetBinding, BudgetClient } from "../contracts";
import { createBudgetState, unavailable, type BudgetState } from "./budgetState";

const BudgetContext = createContext<BudgetState | undefined>(undefined);
const idle = () => () => {};
const empty = () => unavailable;
const noNotice = () => undefined;

/** 预算桥由应用根注入。未接入预算的旧窗口不会探测全局对象。 */
export function BudgetProvider({ client, pricesReady, children }: {
  client?: BudgetClient; pricesReady?: boolean; children: ReactNode;
}) {
  const store = useMemo(() => client && createBudgetState(client), [client]);
  useLayoutEffect(() => store?.connect(), [store]);
  useLayoutEffect(() => {
    if (pricesReady) store?.clearPrices();
  }, [store, pricesReady]);
  return <BudgetContext.Provider value={store}>{children}</BudgetContext.Provider>;
}

export function useBudgetAvailable(): boolean {
  return !!useContext(BudgetContext);
}

function useScope(target?: BudgetTarget) {
  const store = useContext(BudgetContext);
  const kind = target?.kind;
  const id = target && target.kind !== "background" ? target.id : undefined;
  return useMemo(() => {
    if (!store || !kind) return;
    if (kind === "background") return store.scope({ kind });
    if (id) return store.scope({ kind, id });
  }, [store, kind, id]);
}

export function useBudget(target?: BudgetTarget): BudgetBinding {
  const scope = useScope(target);
  return useSyncExternalStore(scope?.subscribe ?? idle, scope?.snapshot ?? empty, empty);
}

/** 列表只订阅通知，打开具体对象后才读取金额。 */
export function useBudgetNotice(target?: BudgetTarget): BudgetChange | undefined {
  const scope = useScope(target);
  return useSyncExternalStore(scope?.watch ?? idle, scope?.notice ?? noNotice, noNotice);
}
