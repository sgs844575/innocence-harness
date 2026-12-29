import { decodeAutomationDocument } from "./automationStore";
import { planDocumentMigration } from "./localDocumentMigration";

export function planAutomationMigration(fromRoot: string, toRoot: string) {
  return planDocumentMigration(fromRoot, toRoot, {
    name: "automations.json",
    error: "Automation transfer unavailable",
    decode: decodeAutomationDocument,
    revision: (document) => document.version === 2 ? document.revision : 0,
    pending: (document) => document.definitions.some((item) => item.history?.some((row) => row.endedAt === undefined)),
    assertAdvance(previous, current) {
      const definitions = new Map(current.definitions.map((row) => [row.id, row]));
      for (const old of previous.definitions) {
        const next = definitions.get(old.id);
        if (next && (next.createdAt !== old.createdAt || next.updatedAt < old.updatedAt ||
            (next.runCount ?? 0) < (old.runCount ?? 0))) throw new Error("Stale automation definition");
      }
    },
  });
}
