import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DataRootFailure, DataRootPreview, DataRootResult } from "../shared/dataRootMigration";
import { appDataRoot } from "./appDataRoot";
import { copyAppDataEntries, restartForDataRoot, writeDataRootPointer } from "./dataRoot";
import { beginCopy, checkDestinations, copyReviewed, verifySessionFiles } from "./dataRootCopy";
import { MigrationFailure, requireMigration, reviewTarget, reviewTree, signature, verifyRoot } from "./dataRootProof";
import { reviewSessions } from "./dataRootSessions";
import { createCopyTransaction, type CopyTransaction } from "./dataRootTransaction";
import { openDocumentFile, sameDocumentVersion, type DocumentVersion } from "./localDocumentFile";
import { defaultDataRoot } from "./userDataRoot";

interface Ticket {
  parent: string;
  token: string;
  source: string;
  destination: string;
  pointer: DocumentVersion;
}

async function review(parent: string, pointerFile: string, active: () => boolean) {
  const root = appDataRoot();
  const pathTo = reviewTarget(parent, root);
  const source = await reviewTree(root, false, active);
  const target = await reviewTree(pathTo, true, active);
  const merge = await reviewSessions(source, target, active);
  requireMigration(active() && root === appDataRoot());
  verifyRoot(source);
  verifyRoot(target);
  checkDestinations(source, target, merge);
  const proof = {
    source: signature(source, false), destination: signature(target, true),
    pointer: openDocumentFile(pointerFile).version,
  };
  return { source, target, merge, proof };
}

function failure(error: unknown, fallback: DataRootFailure): DataRootFailure {
  return error instanceof MigrationFailure ? error.reason : fallback;
}

export function createDataRootMigration({
  pointerFile = path.join(defaultDataRoot(), "data-root.json"),
}: { pointerFile?: string } = {}) {
  let ticket: Ticket | undefined;
  let revision = 0;
  let copying = false;
  let stopped: "busy" | "unclear" | undefined;

  function cancel() {
    ++revision;
    ticket = undefined;
  }

  async function preview(parent: string): Promise<DataRootPreview> {
    const paths = {
      current: appDataRoot(),
      target: typeof parent === "string" && path.isAbsolute(parent) ? path.resolve(parent, ".innocence") : "",
    };
    if (stopped || copying) return { ok: false, ...paths, error: stopped ?? "busy" };
    cancel();
    const request = revision;
    try {
      const { target, merge, proof } = await review(parent, pointerFile, () => revision === request);
      requireMigration(request === revision);
      const token = randomUUID();
      ticket = { token, parent, ...proof };
      return { ok: true, ...paths, token, existing: target.existing, additional: merge.additional };
    } catch (error) {
      return { ok: false, ...paths, error: failure(error, "unknown") };
    }
  }

  async function confirm(parent: string, token: string, beforeCopy?: () => void): Promise<DataRootResult> {
    if (stopped || copying) return { ok: false, error: stopped ?? "busy" };
    const approved = ticket;
    if (!approved || approved.parent !== parent || approved.token !== token) return { ok: false, error: "changed" };
    ticket = undefined;
    copying = true;
    const request = revision;
    let stage: DataRootFailure = "changed";
    let published = false;
    let transaction: CopyTransaction | undefined;
    try {
      const { source, target, merge, proof } = await review(parent, pointerFile, () => request === revision);
      requireMigration(request === revision && proof.source === approved.source && proof.destination === approved.destination &&
        sameDocumentVersion(approved.pointer, proof.pointer));
      verifySessionFiles(source);
      if (target.identity) verifySessionFiles(target);
      stage = "copy";
      beforeCopy?.();
      beginCopy(source, target);
      const changes = createCopyTransaction(target);
      transaction = changes;
      await copyAppDataEntries(source.root, target.root, () => {
        // 只有确认未换根才能由外层事务撤回投递、调度及额度。回执不明确时不抛错。
        published = writeDataRootPointer(pointerFile, target.root, proof.pointer, () => {
          verifySessionFiles(source);
          verifySessionFiles(target);
          changes.verify();
          return source.root === appDataRoot();
        });
        stopped = published ? "busy" : "unclear";
      }, () => copyReviewed(source, target, merge, changes));
      if (!published) return { ok: false, error: "unclear" };
      verifyRoot(target);
      await changes.settle(true);
      verifyRoot(target);
      restartForDataRoot();
      return { ok: true };
    } catch (error) {
      if (stopped) {
        stopped = "unclear";
        return { ok: false, error: stopped };
      }
      await transaction?.settle(false);
      return { ok: false, error: failure(error, stage) };
    } finally {
      copying = false;
    }
  }
  return { preview, confirm, cancel };
}
