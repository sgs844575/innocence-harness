import {
  createBudgetService, emptyBudgetLedger, type BudgetEvent, type BudgetLedger, type BudgetPolicy,
  type BudgetPrice, type BudgetScope, type BudgetStorage,
} from "../src";

export const session: BudgetScope = { kind: "session", id: "one", createdAt: 1 };
export const automation: BudgetScope = { ...session, kind: "automation" };
export const background: BudgetScope = { kind: "background", id: "all", createdAt: 0 };
export const second: BudgetScope = { ...session, createdAt: 2 };
export const price: BudgetPrice = {
  providerId: "provider", modelId: "model", priceInput: 2, priceCachedInput: 1, priceOutput: 4,
};
export const free: BudgetPrice = { ...price, priceInput: 0, priceCachedInput: 0, priceOutput: 0 };
export const usage = { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100, reasoningTokens: 25 };
export const disabled: BudgetPolicy = { warnAt: null, stopAt: null };
export const remind: BudgetPolicy = { warnAt: 0.002, stopAt: null };
export const hard: BudgetPolicy = { warnAt: 0.002, stopAt: 0.004 };

export class Store implements BudgetStorage {
  reads = 0;
  writes = 0;
  data = emptyBudgetLedger();
  fail?: "read" | "write" | "after";
  read() {
    this.reads++;
    if (this.fail === "read") throw Error("private read info");
    return this.data;
  }
  write(previous: BudgetLedger, next: BudgetLedger) {
    if (this.fail === "write") throw Error("private write info");
    if (previous !== this.data || next === previous || next.revision !== previous.revision + 1) throw Error("bad revision");
    this.writes++;
    this.data = JSON.parse(JSON.stringify(next));
    if (this.fail === "after") throw Error("private verify info");
  }
}

export function setup(storage = new Store()) {
  let time = 7;
  const events: [BudgetScope, BudgetEvent][] = [];
  const service = createBudgetService({
    storage, now: () => time,
    changed(scope, event) { events.push([scope, event]); },
  });
  const configure = (scope = session, policy = hard) =>
    service.update(scope, { expectedRevision: service.view(scope).revision, policy });
  const start = async (scopes = [session], rates = price) => {
    const receipt = await service.gate(scopes, rates).begin();
    if (!receipt) throw Error("Missing receipt");
    return receipt;
  };
  return { service, configure, start, storage, events, setTime(n: number) { time = n; } };
}
