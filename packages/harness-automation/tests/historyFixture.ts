import { vi } from "vitest";
import {
  createAutomationService, type AutomationCandidate, type AutomationDefinition, type AutomationDispatchRequest,
  type AutomationServiceOptions, type AutomationTarget, type DispatchOutcome,
} from "../src";

export const candidate: AutomationCandidate = {
  trigger: { kind: "schedule", expression: "Once a minute", everyMs: 60_000 },
  actions: [{ kind: "review", command: "Review pending changes" }],
  constraints: ["Read only"], reviewSummary: "Review",
};
export const manual = { ...candidate, trigger: { kind: "manual" as const, expression: "On demand" } };
export const run = { trigger: "manual", runOnce: true, sessionId: "s", routeId: "main" } as const;
export const timed = { trigger: "schedule", sessionId: "s", routeId: "main" } as const;
export const target: AutomationTarget = {
  sessionId: "s", sessionCreatedAt: 1, taskId: "", routeId: "main", workspaceId: "a".repeat(64),
};

export function fixture(overrides: Partial<AutomationServiceOptions> = {}) {
  const rows = new Map<string, AutomationDefinition>();
  const store = {
    list: vi.fn(() => structuredClone([...rows.values()])),
    save: vi.fn((definition: AutomationDefinition) => { rows.set(definition.id, structuredClone(definition)); }),
    remove: vi.fn((id: string) => rows.delete(id)),
  };
  const resolveTarget = vi.fn((sessionId: string) => ({ ...target, sessionId }));
  const dispatch = vi.fn(async ({ execution }: AutomationDispatchRequest): Promise<DispatchOutcome | void> => {
    execution?.start();
    return { status: "completed" };
  });
  const changed = vi.fn();
  const options: AutomationServiceOptions = {
    candidateModel: { value: {}, providerId: "p", modelId: "m" }, candidateService: { generate: vi.fn() },
    store, resolveTarget, dispatch: { dispatch }, changed, now: () => 5, id: () => "job", ...overrides,
  };
  const service = createAutomationService(options);
  return { options, rows, store, dispatch, changed, resolveTarget, service, current: () => rows.get("job")! };
}
