import { useState } from "react";
import type { BudgetTranslate } from "./contracts";
import { BudgetDialog } from "./dialog/BudgetDialog";
import { BackgroundDialog } from "./jobs/BackgroundDialog";

interface Input {
  enabled: boolean;
  workspaceRoot: string;
  t: BudgetTranslate;
  onSelect: (id: string) => void;
  onManageModels: () => void;
}

/** 明确打开回执中的会话才切换页面。切换页面沿用宿主已有的未保存确认。 */
export function useBudgetMenu({ enabled, workspaceRoot, t, onSelect, onManageModels }: Input) {
  const [panel, setPanel] = useState<"job" | "budget">();
  const close = () => setPanel(undefined);
  const manage = () => { close(); onManageModels(); };
  if (!enabled) return;
  return {
    actions: {
      onBackgroundJob: () => setPanel("job"),
      onBackgroundBudget: () => setPanel("budget"),
    },
    dialog: panel === "budget" ? (
      <BudgetDialog t={t} subject={{ target: { kind: "background" }, name: t("budget.jobs.shared") }}
        onClose={close} onManageModels={manage} />
    ) : panel === "job" ? (
      <BackgroundDialog t={t} workspaceRoot={workspaceRoot} onClose={close}
        onManageModels={manage} onOpenSession={(id) => { close(); onSelect(id); }} />
    ) : null,
  };
}
