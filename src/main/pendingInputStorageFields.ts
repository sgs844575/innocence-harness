import { createHash } from "node:crypto";
import path from "node:path";

export interface PendingOwner {
  sessionId: string;
  sessionCreatedAt: number;
  workspaceRoot: string;
  workspaceId: string;
  routeId: string;
  taskId: string;
  turnId: string;
}

export interface PendingInputRef { sessionId: string; id: string; version: string }

export const MAX_RECORD_BYTES = 512 * 1024;
export const HASH = /^[a-f0-9]{64}$/;
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ROUTE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const ID = /^[A-Za-z0-9_-]{1,128}$/;
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
export const field = (value: string, pattern: RegExp) => typeof value === "string" && pattern.test(value);
export const unavailable = () => new Error("Pending input unavailable");

export function check(condition: unknown): asserts condition {
  if (!condition) throw unavailable();
}

export function fields<T extends object>(input: object, result: T): T {
  check(!Array.isArray(input) && Object.keys(input).every((key) => Object.hasOwn(result, key)));
  return result;
}

export function ownerFields(input: PendingOwner): PendingOwner {
  const { sessionId, sessionCreatedAt, workspaceRoot, workspaceId, routeId, taskId, turnId } = input;
  check(field(sessionId, ID) && count(sessionCreatedAt) && field(turnId, ID));
  check(field(routeId, ROUTE) && (taskId === "" || field(taskId, ROUTE)));
  check(workspaceId === "" || field(workspaceId, HASH));
  check(typeof workspaceRoot === "string" && workspaceRoot.length <= 32768 && !/[\x00-\x1f]/.test(workspaceRoot));
  check(workspaceRoot ? path.isAbsolute(workspaceRoot) && path.normalize(workspaceRoot) === workspaceRoot : !workspaceId);
  return { sessionId, sessionCreatedAt, workspaceRoot, workspaceId, routeId, taskId, turnId };
}
