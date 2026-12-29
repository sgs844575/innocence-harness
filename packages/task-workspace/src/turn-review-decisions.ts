import type { SecureStorage } from "@innocenceharness/secure-storage-node";
import { sha256Bytes } from "./content-store.ts";
import { projectTurnReview } from "./turn-review-diff.ts";
import {
  LIMITS, publicFile, requireValid, revised, validHash, type ReviewCheckpoint, type ReviewEntry,
} from "./turn-review-manifest.ts";
import { mutate } from "./turn-review-storage.ts";
import {
  TURN_REVIEW_MAX_HUNKS, type TurnDecisionInput, type TurnDecisionOutcome, type TurnRestoreInput, type TurnReviewScope,
} from "./turn-review-types.ts";

export interface ReviewPorts {
  read(scope: TurnReviewScope): Promise<ReviewCheckpoint | null>;
  publish(snapshot: ReviewCheckpoint, beforePublish?: () => Promise<void>): Promise<void>;
  content(hash: string): Promise<Uint8Array>;
}

export type Selection = Omit<TurnRestoreInput, "apply" | "parts"> & { parts: Map<string, readonly string[]> };
type Action = "accept" | "reopen" | "restore";

/** 进入排队前复制所有数组。部分选择必须属于本组，不能在同一集内重复声明路径或区块。 */
export function copySelection(input: Omit<TurnRestoreInput, "apply">): Selection | undefined {
  if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > LIMITS.maxFiles ||
      !input.scope || !validHash(input.version)) return;
  const { sessionId, routeId, turnId, workspaceRoot } = input.scope;
  if (routeId !== "main" || typeof turnId !== "string" || turnId.startsWith("fork_")) return;
  const paths = [...input.paths];
  if (paths.some((item) => typeof item !== "string" || !item) || paths.length !== new Set(paths).size) return;
  const parts = new Map<string, readonly string[]>();
  if (input.parts !== undefined) {
    if (!Array.isArray(input.parts) || input.parts.length > paths.length) return;
    for (const item of input.parts) {
      if (!item || Object.keys(item).length !== 2 || !paths.includes(item.path) || parts.has(item.path) ||
          !Array.isArray(item.refs) || !item.refs.length || item.refs.length > TURN_REVIEW_MAX_HUNKS) return;
      const refs = [...item.refs];
      if (!refs.every(validHash) || new Set(refs).size !== refs.length) return;
      parts.set(item.path, refs);
    }
  }
  return { scope: { sessionId, routeId, turnId, workspaceRoot }, version: input.version, paths, parts, authorize: input.authorize };
}

export async function authorized(authorize: Selection["authorize"]): Promise<boolean> {
  try {
    return typeof authorize === "function" && await authorize() === true;
  } catch {
    return false;
  }
}

/** 清单校验还要重建原始区块，不能仅依赖引用的字符串形态或自带的校验和。 */
export async function verifyDecisions(snapshot: ReviewCheckpoint, content: ReviewPorts["content"]) {
  for (const file of snapshot.files) {
    if (!file.hunkDecisions) continue;
    requireValid(file.hash && file.afterHash);
    const view = publicFile(file);
    // 未决状态禁止新操作，先前已经完成的决定仍须可独立核实。
    delete view.restoration;
    projectTurnReview(view, await content(file.hash), await content(file.afterHash));
  }
}

async function nextEntry(
  file: ReviewEntry, refs: readonly string[] | undefined, action: Action, content: ReviewPorts["content"],
): Promise<ReviewEntry | undefined> {
  if (file.restoration) return;
  const { accepted, hunkDecisions, ...base } = file;
  if (accepted) return action === "reopen" && !refs ? base : undefined;
  if (!refs && !hunkDecisions) {
    if (action === "accept") return { ...base, accepted: true };
    if (action === "restore") return { ...base, restoration: "restored" };
    return;
  }

  if (!file.hash || !file.afterHash) return;
  const before = await content(file.hash);
  const after = await content(file.afterHash);
  let projected;
  try {
    projected = projectTurnReview(publicFile(file), before, after);
  } catch {
    return;
  }
  const { hunks } = projected;
  if (!refs) {
    if (action === "reopen" && hunkDecisions?.length === hunks.length &&
        hunkDecisions.every((item) => item.state === "accepted")) return base;
    return;
  }

  const original = new Set(hunks.map((hunk) => hunk.ref));
  const states = new Map(hunkDecisions?.map((item) => [item.ref, item.state]));
  for (const ref of refs) {
    if (!original.has(ref)) return;
    if (action === "reopen") {
      if (states.get(ref) !== "accepted") return;
      states.delete(ref);
    } else {
      if (states.has(ref)) return;
      states.set(ref, action === "accept" ? "accepted" : "restored");
    }
  }
  const decisions = hunks.flatMap(({ ref }) => {
    const state = states.get(ref);
    return state ? [{ ref, state }] : [];
  });
  return decisions.length ? { ...base, hunkDecisions: decisions } : base;
}

interface ReviewPlan {
  original: ReviewCheckpoint;
  selected: ReviewEntry[];
  next: ReviewCheckpoint;
}

/** 权威清单内所有目标均可执行，才可授权并原子提交这一组决定。 */
export async function reviewPlan(
  input: Selection, action: Action, ports: ReviewPorts,
): Promise<ReviewPlan | "stale" | "uncertain"> {
  const original = await ports.read(input.scope);
  if (!original || original.version !== input.version || original.expired ||
      original.issues.some((issue) => issue === "interrupted" || issue === "limit" || issue === "storage")) return "stale";
  if (original.files.some((file) => file.restoration === "uncertain")) return "uncertain";
  const selected: ReviewEntry[] = [];
  const changes = new Map<string, ReviewEntry>();
  for (const path of input.paths) {
    const file = original.files.find((item) => item.path === path);
    if (!file) return "stale";
    const next = await nextEntry(file, input.parts.get(path), action, ports.content);
    if (!next) return "stale";
    changes.set(path, next);
    selected.push(file);
  }
  const next = revised(original, original.files.map((item) => changes.get(item.path) ?? item));
  return { original, selected, next };
}

/** 授权后再次从原始对象投影。中间版本只在本次事务中用于核对备份和提供目标内容。 */
export async function projectRestore(plan: ReviewPlan, input: Selection, ports: ReviewPorts) {
  const temporary = new Map<string, Uint8Array>();
  function remember(bytes: Uint8Array) {
    const hash = sha256Bytes(bytes);
    temporary.set(hash, bytes);
    return hash;
  }
  const files: ReviewEntry[] = [];
  for (const file of plan.selected) {
    const refs = input.parts.get(file.path);
    if (!refs) {
      files.push(file);
      continue;
    }
    requireValid(file.hash && file.afterHash);
    const { expected, desired } = projectTurnReview(
      publicFile(file), await ports.content(file.hash), await ports.content(file.afterHash), refs,
    );
    files.push({
      ...file, hash: remember(desired), afterHash: remember(expected),
      beforeBytes: desired.byteLength, afterBytes: expected.byteLength,
    });
  }
  const content = async (hash: string) => {
    const bytes = temporary.get(hash);
    return bytes ? Uint8Array.from(bytes) : ports.content(hash);
  };
  return { files, content };
}

export async function decideTurn(
  storage: SecureStorage, request: TurnDecisionInput, ports: ReviewPorts,
): Promise<TurnDecisionOutcome> {
  let publishing = false;
  try {
    const { action, revalidate } = request;
    const input = copySelection(request);
    if (!input || (action !== "accept" && action !== "reopen")) return "stale";
    return await mutate(storage, async (): Promise<TurnDecisionOutcome> => {
      const plan = await reviewPlan(input, action, ports);
      if (typeof plan === "string") return plan;
      if (!await authorized(input.authorize)) return "denied";
      if ((await ports.read(input.scope))?.version !== input.version) return "stale";
      // 复核全部原始证据以及写稳临时清单都可能耗时，分别在准备和原子安装前确认仍可发布。
      if (revalidate && !await authorized(revalidate)) return "denied";
      let revoked = false;
      const confirm = revalidate && (async () => {
        revoked = !await authorized(revalidate);
        requireValid(!revoked);
      });
      publishing = true;
      try {
        await ports.publish(plan.next, confirm);
      } catch {
        if (revoked) return "denied";
        return (await ports.read(input.scope))?.version === input.version ? "failed" : "uncertain";
      }
      return action === "accept" ? "accepted" : "reopened";
    });
  } catch {
    return publishing ? "uncertain" : "failed";
  }
}
