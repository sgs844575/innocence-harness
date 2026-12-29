import { messageText, type ChatMessage } from "../../../../shared/ipc";
import type { TurnReviewFile, TurnReviewHunk } from "../../../../shared/turnReviewIpc";

export type Translate = (key: string) => string;

function pathSegments(input: string) {
  const path = input.replaceAll("\\", "/");
  const prefix = path.match(/^(?:[a-z]:\/|\/\/|\/)/i)?.[0] ?? "";
  const parts = path.slice(prefix.length).split("/").filter((part) => part && part !== ".");
  if (parts.some((part) => part === ".." || /[:\0]/.test(part))) return null;
  if (prefix === "//" && parts.length < 2) return null;
  return { prefix: prefix.toLowerCase(), parts };
}

/** 仅用于面板内定位。指定但未命中时保留列表，不按文件名或路径后缀猜测。 */
export function reviewTargetPath(path: string | undefined, workspaceRoot = ""): string | undefined {
  if (path === undefined) return undefined;
  const file = pathSegments(path);
  if (!file) return "";
  if (!file.prefix) return file.parts.join("/");
  const root = pathSegments(workspaceRoot);
  if (!root || root.prefix !== file.prefix || root.parts.some((part, index) => file.parts[index] !== part)) return "";
  return file.parts.slice(root.parts.length).join("/");
}

/** 序号和问题摘要只作展示。回放时的时间戳不是各轮的真实时间。 */
export function reviewTurns(messages: readonly ChatMessage[], t: Translate) {
  const turns: { value: string; label: string; title: string }[] = [];
  let question = "";
  for (const message of messages) {
    if (message.role === "user") {
      const prompt = messageText(message.parts).trim().replace(/\s+/g, " ");
      question = prompt.length > 120 ? prompt.slice(0, 120) + "…" : prompt;
    } else {
      if (!message.streaming && message.id) {
        const number = t("turnReview.turn").replace("{n}", String(turns.length + 1));
        const label = question ? `${number} · ${question}` : number;
        turns.push({ value: message.id, label, title: label });
      }
      question = "";
    }
  }
  return turns.reverse();
}

/** 每个来源代表一种工具，不推断调用次数。 */
export function sourceLabel(file: TurnReviewFile, t: Translate) {
  return file.sources.map((source) => t(`turnReview.${source}`)).join(" · ");
}

function changedLines(text: string) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function reviewHunk(hunk: TurnReviewHunk) {
  return {
    ref: hunk.ref, oldStart: hunk.oldStart, newStart: hunk.newStart,
    removed: changedLines(hunk.before), added: changedLines(hunk.after),
  };
}

export function reviewFile(file: TurnReviewFile) {
  // 差异只统计返回的净增删。上下文行、各次工具的累计值与当前工作区均不参与。
  const hunks = file.kind === "text" ? file.hunks.map(reviewHunk) : [];
  return {
    file, hunks,
    additions: hunks.reduce((n, hunk) => n + hunk.added.length, 0),
    deletions: hunks.reduce((n, hunk) => n + hunk.removed.length, 0),
  };
}

export type ReviewedFile = ReturnType<typeof reviewFile>;
