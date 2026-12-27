import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import syncFs, { type BigIntStats, type Stats } from "node:fs";
import path from "node:path";

import { parseRuleSpec, type ProjectPermissionConfig } from "@innocenceharness/harness-permissions";

export type ProjectRuleFileErrorCode = "configInvalid" | "readFailed" | "writeFailed" | "stale" | "expired";

export class ProjectRuleFileError extends Error {
  constructor(
    readonly code: ProjectRuleFileErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProjectRuleFileError";
  }
}

export interface ProjectRuleFileContent {
  rules: ProjectPermissionConfig & { allow: string[]; deny: string[] };
  raw: string;
  mode: number;
}

interface FileIdentity {
  dev: number;
  ino: number;
  mode: number;
}

export type ProjectRuleFileState =
  | { kind: "missing"; root: string; rootIdentity: FileIdentity; directory: string; file: string }
  | { kind: "present"; root: string; rootIdentity: FileIdentity; directory: string; file: string; content: ProjectRuleFileContent };

export interface ProjectRuleCommitContext {
  root: string;
  rootIdentity: FileIdentity;
  directory: string;
  file: string;
  temporary: string;
  directoryIdentity: FileIdentity;
  temporaryIdentity: FileIdentity;
}

export async function canonicalProjectRoot(root: string): Promise<string> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(root);
  } catch (error) {
    throw new ProjectRuleFileError("readFailed", "Unable to resolve the project root.", { cause: error });
  }
  if (!(await statIfPresent(canonicalRoot))?.isDirectory()) {
    throw new ProjectRuleFileError("readFailed", "The project root is not a directory.");
  }
  return canonicalRoot;
}

export async function readProjectRuleFile(root: string): Promise<ProjectRuleFileState> {
  const canonicalRoot = await canonicalProjectRoot(root);
  const rootIdentity = await fileIdentity(canonicalRoot);
  const directory = path.join(canonicalRoot, ".innocence");
  await assertProjectRuleDirectory(directory);
  const file = path.join(directory, "config.json");
  const stat = await statIfPresent(file);
  if (stat?.isSymbolicLink() || (stat && !stat.isFile())) {
    throw new ProjectRuleFileError("readFailed", "The project configuration is not a regular file.");
  }
  if (!stat) return { kind: "missing", root: canonicalRoot, rootIdentity, directory, file };

  const raw = await readFile(file);
  const after = await statIfPresent(file);
  if (!after || after.isSymbolicLink() || !after.isFile() || !sameFile(identityOf(stat), identityOf(after))) {
    throw new ProjectRuleFileError("readFailed", "The project configuration changed while it was being read.");
  }
  const config = parseConfig(raw);
  const rules = parseRules(config);
  return { kind: "present", root: canonicalRoot, rootIdentity, directory, file, content: { rules, raw, mode: Number(stat.mode) } };
}

export async function prepareProjectRuleFile(
  state: ProjectRuleFileState,
  serialized: string,
  mode: number | null,
): Promise<ProjectRuleCommitContext> {
  const { directory, file } = state;
  await assertProjectRuleDirectory(directory);
  try {
    await fs.mkdir(directory, { recursive: true });
  } catch (error) {
    throw new ProjectRuleFileError("writeFailed", "Unable to create the project configuration directory.", { cause: error });
  }
  const directoryIdentity = await readDirectoryIdentity(directory);
  const canonicalRoot = state.root;
  const rootIdentity = state.rootIdentity;
  if (!sameFile(rootIdentity, await fileIdentity(canonicalRoot))) {
    throw new ProjectRuleFileError("readFailed", "The project root changed while preparing the update.");
  }
  const temporary = path.join(directory, `.config.json.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, serialized, {
      encoding: "utf8",
      flag: "wx",
      ...(mode === null ? {} : { mode }),
    });
    // The creation mode is filtered by the process umask; chmod preserves the
    // existing file's exact permission bits before the atomic replacement.
    if (mode !== null) await fs.chmod(temporary, mode);
    const temporaryIdentity = await fileIdentity(temporary);
    return { root: canonicalRoot, rootIdentity, directory, file, temporary, directoryIdentity, temporaryIdentity };
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    if (error instanceof ProjectRuleFileError) throw error;
    throw new ProjectRuleFileError("writeFailed", "Unable to write the project configuration.", { cause: error });
  }
}

/** 仅在确认路径仍指向本次创建的文件时清理，避免误删外部替换的文件。 */
function discardTemporary(context: ProjectRuleCommitContext): void {
  try {
    const current = syncFs.lstatSync(context.temporary, { throwIfNoEntry: false });
    if (current?.isFile() && sameFile(context.temporaryIdentity, identityOf(current))) {
      syncFs.unlinkSync(context.temporary);
    }
  } catch {
    // 清理失败不改变原提交结果。
  }
}

/** 最后一次异步检查返回后再核实实际内容，不依据大小或修改时间判定版本。 */
export function verifyProjectRuleVersion(context: ProjectRuleCommitContext | ProjectRuleFileState, version: string): Stats | undefined {
  try {
    const { file } = context;
    const root = syncFs.lstatSync(context.root);
    const directory = syncFs.lstatSync(context.directory);
    if (!root.isDirectory() || !sameFile(context.rootIdentity, root)
      || !directory.isDirectory() || ("directoryIdentity" in context && !sameFile(context.directoryIdentity, directory))) {
      throw new ProjectRuleFileError("readFailed", "The project configuration path changed while preparing the update.");
    }
    const current = syncFs.lstatSync(file, { throwIfNoEntry: false });
    if (current && !current.isFile()) throw new ProjectRuleFileError("readFailed", "Invalid configuration path.");
    const raw = current ? syncFs.readFileSync(file, "utf8") : null;
    if (contentVersion(raw) !== version) throw staleFileError();
    return current;
  } catch (error) {
    if (error instanceof ProjectRuleFileError) throw error;
    throw new ProjectRuleFileError("readFailed", "Unable to verify the project configuration.", { cause: error });
  }
}

export async function commitProjectRuleFile(
  context: ProjectRuleCommitContext,
  version: string,
  active: () => boolean,
): Promise<void> {
  try {
    const currentTemporary = await fileIdentity(context.temporary);
    if (!sameFile(context.temporaryIdentity, currentTemporary)) {
      throw new ProjectRuleFileError("readFailed", "The project configuration path changed while preparing the update.");
    }
    const currentTarget = await statIfPresent(context.file);
    if (currentTarget?.isSymbolicLink() || (currentTarget && !currentTarget.isFile())) {
      throw new ProjectRuleFileError("readFailed", "The project configuration is not a regular file.");
    }
    // 从最终内容校验到提交不再让出事件循环。首次创建使用排他发布，
    // 已有文件仍走同目录原子替换，不能阻止其他进程在系统调用之间写入。
    const verified = verifyProjectRuleVersion(context, version);
    if (currentTarget && verified && !sameFile(identityOf(currentTarget), verified)) throw staleFileError();
    if (Boolean(currentTarget) !== Boolean(verified)) throw staleFileError();
    const temporary = syncFs.lstatSync(context.temporary);
    if (!temporary.isFile() || !sameFile(context.temporaryIdentity, temporary)) {
      throw new ProjectRuleFileError("readFailed", "The pending configuration file changed.");
    }
    if (verified && !sameMode(temporary, verified)) {
      throw new ProjectRuleFileError("readFailed", "The project configuration permissions changed while preparing the update.");
    }
    if (!active()) throw expiredFileError();
    if (currentTarget) {
      syncFs.renameSync(context.temporary, context.file);
    } else {
      syncFs.linkSync(context.temporary, context.file);
    }
  } catch (error) {
    if (error instanceof ProjectRuleFileError) throw error;
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw staleFileError();
    throw new ProjectRuleFileError("writeFailed", "Unable to replace the project configuration.", { cause: error });
  } finally {
    discardTemporary(context);
  }
}

export function contentVersion(raw: string | null): string {
  return createHash("sha256").update(raw === null ? "missing\0" : `present\0${raw}`).digest("hex");
}

export function parseConfig(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ProjectRuleFileError("configInvalid", "The project configuration is not valid JSON.", { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ProjectRuleFileError("configInvalid", "The project configuration must be an object.");
  }
  return parsed as Record<string, unknown>;
}

export function parseRules(config: Record<string, unknown>): ProjectPermissionConfig & { allow: string[]; deny: string[] } {
  const permissions = config.permissions;
  if (permissions !== undefined && (typeof permissions !== "object" || permissions === null || Array.isArray(permissions))) {
    throw new ProjectRuleFileError("configInvalid", "The project permissions must be an object.");
  }
  const source = (permissions ?? {}) as Record<string, unknown>;
  const allow = ruleArray(source.allow);
  const deny = ruleArray(source.deny);
  for (const [kind, specs] of [["allow", allow], ["deny", deny]] as const) {
    for (const spec of specs) {
      try {
        parseRuleSpec(spec, kind);
      } catch (error) {
        throw new ProjectRuleFileError("configInvalid", "The project configuration contains an invalid permission rule.", { cause: error });
      }
    }
  }
  return { ...source, allow, deny };
}

function ruleArray(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new ProjectRuleFileError("configInvalid", "Project permission rules must be string arrays.");
  }
  return [...value] as string[];
}

async function readFile(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    throw new ProjectRuleFileError("readFailed", "Unable to read the project configuration.", { cause: error });
  }
}

async function assertProjectRuleDirectory(directory: string): Promise<void> {
  const stat = await statIfPresent(directory);
  if (stat?.isSymbolicLink() || (stat && !stat.isDirectory())) {
    throw new ProjectRuleFileError("readFailed", "The project configuration directory is not a regular directory.");
  }
}

async function readDirectoryIdentity(directory: string): Promise<FileIdentity> {
  const stat = await statIfPresent(directory);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ProjectRuleFileError("readFailed", "The project configuration directory is not a regular directory.");
  }
  return identityOf(stat);
}

async function fileIdentity(file: string): Promise<FileIdentity> {
  const stat = await statIfPresent(file);
  if (!stat || stat.isSymbolicLink()) {
    throw new ProjectRuleFileError("readFailed", "The project configuration path is not a regular file.");
  }
  return identityOf(stat);
}

function sameFile(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function identityOf(stat: Stats | BigIntStats): FileIdentity {
  return { dev: Number(stat.dev), ino: Number(stat.ino), mode: Number(stat.mode) };
}

function sameMode(left: FileIdentity, right: FileIdentity): boolean {
  return (left.mode & 0o777) === (right.mode & 0o777);
}

async function statIfPresent(file: string): Promise<Stats | BigIntStats | null> {
  try {
    return await fs.lstat(file) as Stats | BigIntStats;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ProjectRuleFileError("readFailed", "Unable to inspect the project configuration path.", { cause: error });
  }
}

function staleFileError(): ProjectRuleFileError {
  return new ProjectRuleFileError("stale", "The project configuration version is no longer current.");
}

function expiredFileError(): ProjectRuleFileError {
  return new ProjectRuleFileError("expired", "The project rule request is no longer active.");
}
