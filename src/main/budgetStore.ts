import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assertBudgetLedger, BudgetError, emptyBudgetLedger, type BudgetLedger, type BudgetStorage,
} from "@innocenceharness/harness-budget";
import { assertBudgetAdvance, checkBudgetStorage as check, decodeBudgetLedger, encodeBudgetLedger } from "./budgetStoreFormat";
import {
  DocumentPublicationUnknown, openDocumentFile, replaceDocumentFile, sameDocumentVersion, type DocumentVersion,
} from "./localDocumentFile";
import { newDocumentOwner, readDocumentOwner, removeDocumentOwner, writeDocumentOwner } from "./localDocumentOwnership";

interface Snapshot {
  ledger: BudgetLedger;
  file: DocumentVersion;
  owner: ReturnType<typeof readDocumentOwner>;
}

export function createBudgetStore(dataRoot: string): BudgetStorage {
  check(typeof dataRoot === "string" && path.isAbsolute(dataRoot));
  const file = path.join(dataRoot, "budgets.json");
  let last: Snapshot | undefined;
  let uncertain = false;

  function observe(): Snapshot {
    check(!uncertain);
    const owner = readDocumentOwner(file);
    if (owner.value?.retired) {
      if (!last) uncertain = true;
      throw new BudgetError("storage");
    }
    const { text, version } = openDocumentFile(file);
    // 只有从未登记的空位置可视为零用量。已用账本丢失时，禁止隐式重建。
    check(text !== undefined || (!owner.value && !last?.file.stamp));
    check(sameDocumentVersion(owner.version, readDocumentOwner(file).version));
    const ledger = text === undefined ? emptyBudgetLedger() : decodeBudgetLedger(text);
    if (last) {
      if (last.owner.value) check(isDeepStrictEqual(last.owner.value, owner.value));
      else if (owner.value) check(owner.value.generation === 0);
      if (last.ledger.revision === ledger.revision) check(sameDocumentVersion(last.file, version));
      else assertBudgetAdvance(last.ledger, ledger);
    }
    return last = { owner, file: version, ledger };
  }

  function publish(previous: BudgetLedger, next: BudgetLedger) {
    const before = observe();
    assertBudgetLedger(previous);
    check(isDeepStrictEqual(before.ledger, previous));
    const ledger = structuredClone(next);
    const text = encodeBudgetLedger(ledger);
    check(ledger.revision === before.ledger.revision + 1 && ledger.accounts.length);
    assertBudgetAdvance(before.ledger, ledger);

    let owner = before.owner;
    let published = false;
    try {
      if (!owner.value) {
        // 首次实际变更才绑定资格。主文件尚不存在时中断，会留下禁止按零用量放行的证据。
        const value = newDocumentOwner();
        owner = { value, version: writeDocumentOwner(file, owner.version, value) };
      }
      const held = () => sameDocumentVersion(owner.version, readDocumentOwner(file).version);
      const version = replaceDocumentFile(file, before.file, text, held);
      published = true;
      check(held());
      last = { owner, file: version, ledger };
    } catch (error) {
      if (published || error instanceof DocumentPublicationUnknown) {
        uncertain = true;
      } else if (!before.file.stamp && !before.owner.value && owner.value &&
          sameDocumentVersion(before.file, openDocumentFile(file).version)) {
        // 只有本次新建的空绑定可以撤销。原有账户和有使用记录的原件不参与清理。
        removeDocumentOwner(file, owner.version);
      }
      throw error;
    }
  }

  return {
    read() {
      try { return structuredClone(observe().ledger); }
      catch { throw new BudgetError("storage"); }
    },
    write(previous, next) {
      try { publish(previous, next); }
      catch { throw new BudgetError("storage"); }
    },
  };
}
