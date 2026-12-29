import { randomUUID } from "node:crypto";
import { dataDirectory, enqueue, manifestExists, pending, withStorage, type PrivateStore, type Snapshot } from "./pendingInputStorage";
import {
  check, copyDraft, copyRef, deliverable, makeRecord, manifestName, unavailable, visible,
  type Manifest, type PendingInputDraft, type PendingInputRecord, type PendingInputRef,
} from "./pendingInputStorageFormat";

export type { PendingInputDraft, PendingInputRecord, PendingInputRef } from "./pendingInputStorageFormat";
export { copyPendingInputStore } from "./pendingInputStorageMigration";

export interface PendingInputStore {
  put(draft: PendingInputDraft, current?: () => boolean): Promise<PendingInputRecord>;
  list(sessionId: string): Promise<PendingInputRecord[]>;
  claim(ref: PendingInputRef, targetTurnId: string, current?: () => boolean): Promise<PendingInputRecord | null>;
  remove(ref: PendingInputRef, current?: () => boolean): Promise<boolean>;
  expire(sessionId: string): Promise<void>;
  drop(sessionId: string): Promise<void> | undefined;
  settled(sessionId?: string): Promise<void>;
  attachmentKeys(): Promise<Set<string>>;
}

function updated(value: Manifest, records: PendingInputRecord[]): Manifest {
  return { ...value, revision: value.revision + 1, records };
}

function exact(value: Manifest, ref: PendingInputRef) {
  return value.records.find((item) => item.id === ref.id && visible(value, item).version === ref.version);
}

export function createPendingInputStore(dataRoot: string): PendingInputStore {
  const root = dataDirectory(dataRoot);

  function session<T>(id: string, absent: T, action: (store: PrivateStore, snapshot: Snapshot & { value: Manifest }) => Promise<T>) {
    return enqueue([root], id, async () => {
      if (!manifestExists(root, id)) return absent;
      return withStorage(root, false, async (store) => {
        check(store);
        const { raw, value } = await store.load(manifestName(id));
        check(value?.sessionId === id);
        return action(store, { raw, value });
      });
    });
  }

  return {
    async put(input, current) {
      let draft;
      try { draft = copyDraft(input); } catch { throw unavailable(); }
      const { sessionId, sessionCreatedAt } = draft;
      return enqueue([root], sessionId, () => withStorage(root, true, async (store) => {
        check(store);
        const snapshot = await store.load(manifestName(sessionId));
        const value = snapshot.value ?? { sessionId, sessionCreatedAt, revision: 0, lastOrder: 0, records: [] };
        check(value.sessionId === sessionId && value.sessionCreatedAt === sessionCreatedAt);
        const order = value.lastOrder + 1;
        const item = makeRecord({ ...draft, id: randomUUID(), createdAt: Date.now(), order, state: "waiting" });
        check(await store.publish(snapshot, { ...updated(value, [...value.records, item]), lastOrder: order }, current));
        return item;
      }));
    },

    list(id) {
      return session<PendingInputRecord[]>(id, [], async (_, { value }) => value.records.map((item) => visible(value, item)));
    },

    async claim(input, targetTurnId, current) {
      let ref;
      try { ref = copyRef(input); } catch { throw unavailable(); }
      return session(ref.sessionId, null, async (store, snapshot) => {
        const item = exact(snapshot.value, ref);
        if (!item || !deliverable(snapshot.value, item)) return null;
        const claimed = makeRecord({ ...item, state: "claimed", targetTurnId });
        const records = snapshot.value.records.map((entry) => entry === item ? claimed : entry);
        return await store.publish(snapshot, updated(snapshot.value, records), current) ? claimed : null;
      });
    },

    async remove(input, current) {
      let ref;
      try { ref = copyRef(input); } catch { throw unavailable(); }
      return session(ref.sessionId, false, async (store, snapshot) => {
        const item = exact(snapshot.value, ref);
        if (!item) return false;
        return store.publish(snapshot, updated(snapshot.value, snapshot.value.records.filter((entry) => entry !== item)), current);
      });
    },

    expire(id) {
      return session<void>(id, undefined, async (store, snapshot) => {
        const { value } = snapshot;
        if (!value.records.some((item) => deliverable(value, item))) return;
        const records = value.records.map((item) =>
          deliverable(value, item) ? makeRecord({ ...item, state: "expired" }) : item);
        await store.publish(snapshot, updated(value, records));
      });
    },

    drop(id) {
      try {
        if (!pending(root, id) && !manifestExists(root, id)) return;
      } catch {
        return Promise.reject(unavailable());
      }
      return session<void>(id, undefined, async (store, snapshot) => {
        if (snapshot.value.records.length) await store.publish(snapshot, updated(snapshot.value, []));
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
