import { randomUUID } from "node:crypto";
import { copyApproval, makeApproval, type ApprovalRecord, type ApprovalStore } from "./pendingApprovalFormat";
import { LiveApprovals } from "./pendingApprovalStorage";
import { dataDirectory, enqueue, manifestExists, pending, withStorage, type PrivateStore, type Snapshot } from "./pendingInputStorage";
import {
  check, copyDraft, copyRef, deliverable, expired, makeRecord, manifestName, unavailable, visible,
  type Manifest, type PendingEntry, type PendingInputDraft, type PendingInputRecord, type PendingInputRef,
} from "./pendingInputStorageFormat";

export type { ApprovalDraft, ApprovalEvidence, ApprovalRecord, ApprovalStore } from "./pendingApprovalFormat";
export type { PendingInputDraft, PendingInputRecord, PendingInputRef } from "./pendingInputStorageFormat";
export { copyPendingInputStore } from "./pendingInputStorageMigration";

export interface PendingInputStore {
  approvals: ApprovalStore;
  put(draft: PendingInputDraft, current?: () => boolean): Promise<PendingInputRecord>;
  list(sessionId: string): Promise<PendingInputRecord[]>;
  claim(ref: PendingInputRef, targetTurnId: string, current?: () => boolean): Promise<PendingInputRecord | null>;
  remove(ref: PendingInputRef, current?: () => boolean): Promise<boolean>;
  expire(sessionId: string): Promise<void>;
  drop(sessionId: string): Promise<void> | undefined;
  settled(sessionId?: string): Promise<void>;
  attachmentKeys(): Promise<Set<string>>;
}

type Family<T extends PendingEntry> = (item: PendingEntry) => item is T;
type Stamp = Pick<PendingEntry, "id" | "createdAt" | "order">;
const isInput: Family<PendingInputRecord> = (item) => item.kind !== "approval";
const isApproval: Family<ApprovalRecord> = (item) => item.kind === "approval";

function updated(value: Manifest, records: PendingEntry[]): Manifest {
  return { ...value, revision: value.revision + 1, records };
}

function exact(value: Manifest, ref: PendingInputRef) {
  return value.records.find((item) => item.id === ref.id && visible(value, item).version === ref.version);
}

function copied<T>(copy: () => T): T {
  try { return copy(); } catch { throw unavailable(); }
}

export function createPendingInputStore(dataRoot: string): PendingInputStore {
  const root = dataDirectory(dataRoot);
  const live = new LiveApprovals(root);

  function forget(item: PendingEntry) {
    if (isApproval(item)) LiveApprovals.revoke(root, item.sessionId, item.id);
  }

  function session<T>(id: string, absent: T, action: (store: PrivateStore, snapshot: Snapshot & { value: Manifest }) => Promise<T>) {
    return enqueue([root], id, async () => {
      if (!manifestExists(root, id)) {
        LiveApprovals.revoke(root, id);
        return absent;
      }
      return withStorage(root, false, async (store) => {
        check(store);
        const { raw, value } = await store.load(manifestName(id));
        check(value?.sessionId === id);
        return action(store, { raw, value });
      });
    });
  }

  function append<T extends PendingEntry>(
    { sessionId, sessionCreatedAt }: Pick<Manifest, "sessionId" | "sessionCreatedAt">,
    make: (stamp: Stamp) => T, current?: () => boolean,
  ) {
    return enqueue([root], sessionId, () => withStorage(root, true, async (store) => {
      check(store);
      const snapshot = await store.load(manifestName(sessionId));
      const value = snapshot.value ?? { sessionId, sessionCreatedAt, revision: 0, lastOrder: 0, records: [] };
      check(value.sessionId === sessionId && value.sessionCreatedAt === sessionCreatedAt);
      const order = value.lastOrder + 1;
      const item = make({ id: randomUUID(), createdAt: Date.now(), order });
      check(await store.publish(snapshot, { ...updated(value, [...value.records, item]), lastOrder: order }, current));
      if (isApproval(item) && !item.proof) live.remember(item);
      return item;
    }));
  }

  function list<T extends PendingEntry>(id: string, family: Family<T>) {
    return session<T[]>(id, [], async (_, { value }) => value.records.map((item) => visible(value, item)).filter(family));
  }

  async function change<T extends PendingEntry>(
    input: PendingInputRef, family: Family<T>, update: (item: T) => T | null, current?: () => boolean,
  ) {
    const ref = copied(() => copyRef(input));
    return session<T | null>(ref.sessionId, null, async (store, snapshot) => {
      const item = exact(snapshot.value, ref);
      if (!item || !family(item) || !deliverable(snapshot.value, item)) return null;
      const next = update(item);
      if (!next) return null;
      const records = snapshot.value.records.map((entry) => entry === item ? next : entry);
      if (!await store.publish(snapshot, updated(snapshot.value, records), current)) return null;
      forget(item);
      return next;
    });
  }

  async function remove(input: PendingInputRef, family: Family<PendingEntry>, current?: () => boolean) {
    const ref = copied(() => copyRef(input));
    return session(ref.sessionId, false, async (store, snapshot) => {
      const item = exact(snapshot.value, ref);
      if (!item || !family(item)) return false;
      const records = snapshot.value.records.filter((entry) => entry !== item);
      if (!await store.publish(snapshot, updated(snapshot.value, records), current)) return false;
      forget(item);
      return true;
    });
  }

  return {
    approvals: {
      async begin(input, current) {
        const draft = copied(() => copyApproval(input));
        return append(draft, (stamp) => makeApproval({ ...draft, ...stamp, kind: "approval", state: "waiting" }), current);
      },
      list: (id) => list(id, isApproval),
      suspend: (ref) => change(ref, isApproval, (item) => item.suspended ? null : makeApproval({ ...item, suspended: true })),
      claim: (ref, current) => change(ref, isApproval, (item) => {
        if (!item.proof && (item.suspended || !live.owns(item))) return null;
        return makeApproval({ ...item, state: "claimed", suspended: undefined });
      }, current),
      remove: (ref, current) => remove(ref, isApproval, current),
    },

    async put(input, current) {
      const draft = copied(() => copyDraft(input));
      return append(draft, (stamp) => makeRecord({ ...draft, ...stamp, state: "waiting" }), current);
    },
    list: (id) => list(id, isInput),
    claim: (ref, targetTurnId, current) => change(ref, isInput,
      (item) => makeRecord({ ...item, state: "claimed", targetTurnId }), current),
    remove: (ref, current) => remove(ref, isInput, current),

    expire(id) {
      return session<void>(id, undefined, async (store, snapshot) => {
        const { value } = snapshot;
        if (value.records.some((item) => deliverable(value, item))) {
          const records = value.records.map((item) => deliverable(value, item) ? expired(item) : item);
          await store.publish(snapshot, updated(value, records));
        }
        LiveApprovals.revoke(root, id);
      });
    },

    drop(id) {
      try {
        if (!pending(root, id) && !manifestExists(root, id)) {
          LiveApprovals.revoke(root, id);
          return;
        }
      } catch {
        return Promise.reject(unavailable());
      }
      return session<void>(id, undefined, async (store, snapshot) => {
        if (snapshot.value.records.length) await store.publish(snapshot, updated(snapshot.value, []));
        LiveApprovals.revoke(root, id);
      });
    },

    async settled(id) { await pending(root, id); },

    attachmentKeys() {
      return enqueue([root], "", () => withStorage(root, false, async (store) => {
        const keys = new Set<string>();
        if (!store) return keys;
        for (const name of await store.names()) {
          const { value } = await store.load(name);
          check(value);
          for (const record of value.records) {
            if (!isInput(record)) continue;
            for (const part of record.attachments) {
              keys.add(part.source.key);
              for (const representation of part.representations) keys.add(representation.content.key);
            }
          }
        }
        return keys;
      }));
    },
  };
}
