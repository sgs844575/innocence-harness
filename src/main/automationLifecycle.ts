import {
  createAutomationDispatcher,
  type AutomationSaveOptions,
  type StoredAutomationCandidate,
  type AutomationDefinition,
  type AutomationDispatcher,
  type AutomationService,
} from "@innocenceharness/harness-automation";

export interface AutomationLifecycleOptions {
  controlledService: AutomationService;
  isIdle(minimumIdleMs: number): boolean;
  onActivity?(listener: () => void): () => void;
  log?(message: string, data: { id: string; trigger: "schedule" | "idle"; error: "dispatch rejected" }): void;
  dispatcher?: AutomationDispatcher;
  changed?(id: string): void;
}

export interface AutomationLifecycle {
  start(): void;
  sync(): void;
  confirm(candidate: StoredAutomationCandidate, name: string, targetSessionId?: string, options?: AutomationSaveOptions): Promise<AutomationDefinition>;
  update(id: string, candidate: StoredAutomationCandidate, name: string, targetSessionId: string | undefined, enabled: boolean, options?: AutomationSaveOptions): Promise<AutomationDefinition>;
  setEnabled(id: string, enabled: boolean, expectedUpdatedAt?: number): Promise<AutomationDefinition>;
  delete(id: string, expectedUpdatedAt?: number): boolean;
  dispose(): Promise<void>;
}

export function createAutomationLifecycle(options: AutomationLifecycleOptions): AutomationLifecycle {
  const dispatcher = options.dispatcher ?? createAutomationDispatcher({
    list: () => options.controlledService.list(),
    trigger: (id, input) => options.controlledService.trigger(id, input),
    isIdle: options.isIdle,
    ...(options.onActivity ? { onActivity: options.onActivity } : {}),
    ...(options.log ? { log: options.log } : {}),
  });

  const sync = (): void => dispatcher.sync(options.controlledService.list());
  function changed(id: string) {
    try { options.changed?.(id); } catch { /* 窗口销毁不影响已落盘的定义。 */ }
  }

  return {
    sync,
    start(): void {
      dispatcher.start();
    },

    async confirm(...args) {
      const definition = await options.controlledService.confirmCandidate(...args);
      sync();
      changed(definition.id);
      return definition;
    },

    async update(...args) {
      const definition = await options.controlledService.updateDefinition(...args);
      sync();
      changed(definition.id);
      return definition;
    },

    async setEnabled(...args) {
      const definition = await options.controlledService.setEnabled(...args);
      sync();
      changed(definition.id);
      return definition;
    },

    delete(...args): boolean {
      const removed = options.controlledService.deleteDefinition(...args);
      if (removed) {
        dispatcher.remove(args[0]);
        changed(args[0]);
      }
      return removed;
    },

    async dispose() {
      await Promise.all([dispatcher.dispose(), options.controlledService.cancelPending?.()]);
    },
  };
}
