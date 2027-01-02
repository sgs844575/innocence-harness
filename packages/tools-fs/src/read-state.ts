import fs, { type BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import type { ExecutionScope } from "@innocenceharness/harness-tools";
import { fileVersion } from "./path-binding";

/** 保留兼容的大小和时间字段。实际读写还会记录文件身份及原始字节的摘要。 */
export interface ReadFileSignature {
  mtimeMs: number;
  size: number;
  version?: string;
  digest?: string;
}

export function contentDigest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 整数版 mtimeMs 会丢失同毫秒内的变更，按原始时间恢复浮点毫秒。 */
export function readSignature(info: BigIntStats, digest?: string): ReadFileSignature {
  const mtimeMs = Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1_000_000;
  return { mtimeMs, size: Number(info.size), version: fileVersion(info), digest };
}

/** 单文件在一个会话（或单次子代理运行）内的上次读取记录。 */
export interface ReadFileRecord {
  signature: ReadFileSignature;
  /** 上次读取是否从首行起覆盖了整个文件（无 offset 裁剪、未截断）。 */
  full: boolean;
  /** 写入基准不冒充读过的正文。 */
  baselineOnly?: boolean;
}

/**
 * 会话内已读文件登记（M2 文件状态跟踪）。FsPlugin.apply 每次会话组装创建
 * 一个实例，注册表随会话闭包生灭；按“会话根 / 每次子代理运行”分桶——
 * 子代理共享父会话的工具实例，但 ExecutionScope.parentInvocationId 会盖戳，
 * 用它隔离子代理上下文（子代理历史里没有父会话的读取记录，反之亦然）。
 * 桶内按解析后的绝对路径登记磁盘签名与覆盖面。
 */
export interface ReadFileRegistry {
  /** 登记一次读取并返回该桶内此文件的上次记录（首次为 undefined）。 */
  record(
    target: string,
    signature: ReadFileSignature,
    full: boolean,
    contextKey: string,
    baselineOnly?: boolean,
  ): ReadFileRecord | undefined;
  /** 查询该桶内此文件的上次读取记录（不落新记录；无记录为 undefined）。 */
  lookup(target: string, contextKey: string): ReadFileRecord | undefined;
}

export function createReadFileRegistry(): ReadFileRegistry {
  interface Bucket {
    records: Map<string, ReadFileRecord>;
    names: Map<string, string>;
  }
  const buckets = new Map<string, Bucket>();
  const bucketOf = (contextKey: string) => {
    let bucket = buckets.get(contextKey);
    if (bucket === undefined) {
      bucket = { records: new Map(), names: new Map() };
      buckets.set(contextKey, bucket);
    }
    return bucket;
  };
  // 目标已删除时不能再靠实际路径恢复大小写。两个仍存在的文件则核对实际身份，
  // 不把大小写敏感卷上的不同目标错误地合并。
  function name(bucket: Bucket, target: string): string {
    if (bucket.records.has(target) || (process.platform !== "win32" && process.platform !== "darwin")) return target;
    const known = bucket.names.get(target.toLowerCase());
    if (!known) return target;
    const a = fs.lstatSync(known, { bigint: true, throwIfNoEntry: false });
    const b = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    return a?.dev === b?.dev && a?.ino === b?.ino ? known : target;
  }
  return {
    record(target, signature, full, contextKey, baselineOnly) {
      const bucket = bucketOf(contextKey);
      const key = name(bucket, target);
      const previous = bucket.records.get(key);
      bucket.names.set(target.toLowerCase(), key);
      bucket.records.set(key, { signature, full, ...(baselineOnly && { baselineOnly }) });
      return previous?.baselineOnly ? undefined : previous;
    },
    lookup(target, contextKey) {
      const bucket = bucketOf(contextKey);
      return bucket.records.get(name(bucket, target));
    },
  };
}

/** 单独区分会话、任务、路由和每次子代理运行，不按可能重复的局部工具编号分桶。 */
export function readContextKey(scope: ExecutionScope): string {
  return JSON.stringify([scope.sessionId, scope.taskId, scope.routeId, scope.parentInvocationId]);
}

export function sameSignature(a: ReadFileSignature, b: ReadFileSignature): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size &&
    (!a.version || !b.version || a.version === b.version) && (!a.digest || !b.digest || a.digest === b.digest);
}

/**
 * 重复读取/磁盘变更注记（源件语义改编：本仓 Read 恒返回真实内容，不做
 * “用已有内容替代重读”的替换式提醒——上下文压缩可能已把早期读取摘走，
 * 假装“内容仍在上下文”会误导；注记只陈述事实并给出变更信号）。
 */
export function renderReadStateNote(previous: ReadFileRecord, current: ReadFileSignature): string {
  if (!sameSignature(previous.signature, current)) {
    return "[文件变更注记：磁盘版本自本会话上次读取后已变化，此前的行号引用与摘录可能过期，请以本次返回为准]";
  }
  if (previous.full) {
    return "[重复读取注记：本文件本会话已完整读过，磁盘未变更（大小与修改时间一致）；无新信息需求时不必再读，上文副本与当前磁盘一致]";
  }
  return "[重复读取注记：本文件本会话读过（上次为部分读取），磁盘未变更；未覆盖过的区段仍需按需补读]";
}
