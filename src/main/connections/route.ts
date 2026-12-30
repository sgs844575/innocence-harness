import { permissionSettingsChanged, type HarnessSettings, type PluginFactoryContext } from "@innocenceharness/harness-electron";
import type { ConnectionFactory } from "./contract";
import type { ConnectionHost } from "./host";

function computer(settings: HarnessSettings) {
  return settings.computerEnabled !== false && settings.pluginToggles?.computer !== false;
}

export function connectionAccessChanged(before: HarnessSettings, after: HarnessSettings) {
  return computer(before) !== computer(after) || permissionSettingsChanged(before, after);
}

/** 各次构建独立持有失效位。即使权限稍后调回原档，也不能复活已经撤销的授权。 */
export function routeConnections(
  host: ConnectionHost,
  context: PluginFactoryContext,
  settings: () => HarnessSettings,
  active: () => boolean,
): ConnectionFactory {
  const { sessionId, routeId, taskId, workspaceRoot, origin } = context;
  const checks = new Set<() => Promise<boolean>>();
  let stale = false;
  let subscribed = false;
  const current = () => active() && !connectionAccessChanged(context.settings, settings());
  context.onReuse?.(async next => {
    if (stale) return false;
    if (!(await Promise.all([...checks].map(check => check()))).every(Boolean)) return false;
    return !stale && (!subscribed || (current() && next.kind === (origin?.kind ?? "main") && next.childId === origin?.childId));
  });
  const create = host.factory({
    sessionId, routeId, taskId, workspaceRoot,
    permission: JSON.stringify([context.settings.permissionMode, context.settings.permissionClassifier === true,
      computer(context.settings), origin?.kind, origin?.childId, taskId || null]),
    build: { messageId: context.messageId, origin, signal: context.buildSignal },
    current, invalidate: () => { stale = true; },
  });
  return setup => {
    if (setup.reusable) checks.add(setup.reusable);
    return create({
      ...setup,
      describe(name) {
        subscribed = true;
        return setup.describe(name);
      },
    });
  };
}
