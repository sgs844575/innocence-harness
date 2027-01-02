// 附件主进程面（规格 §10/§12）：CAS 单例（~/.innocence/content）、导入
//（路径/字节 → canonical AttachmentPart + 预览 DTO）、发送门控（件数/形状/
// 对象在位/模型视觉/扫描 PDF）、模型步解析器（文本恒送、图像仅视觉模型）、
// 启动 GC 巡检（转录可达集 + tombstone 规划执行）。纯 Node 逻辑，Electron
// 仅经调用方（IPC/协议 scheme）进入，可 Node 直测。
import fs from "node:fs/promises";
import path from "node:path";
import {
  FsContentStore,
  importAttachment as importAttachmentBytesIntoStore,
} from "@innocenceharness/attachment-node";
import {
  checkMessageAttachmentCount,
  describeAttachmentLimitError,
  MAX_ATTACHMENT_BYTES,
  MAX_PDF_PAGES,
  planAttachmentGc,
  type ImportedAttachment,
} from "@innocenceharness/attachment-runtime";
import { attachmentValidationError } from "@innocenceharness/plugin-attachments";
import { estimateInputTokens, inputLimit, type RequestLimits } from "@innocenceharness/harness-session";
import type { AttachmentResolver } from "@innocenceharness/harness-ai-runtime";
import type {
  AttachmentDraftDto,
  AttachmentPart,
  AttachmentPreviewDto,
} from "../shared/ipc";
import { appDataRoot } from "./appDataRoot";
import { createScannedPages, pagePayloadFits } from "./scannedPages";

let content: { root: string; store: FsContentStore } | undefined;

/** CAS 单例：<dataRoot>/content（懒建，随首次导入/查询创建）。 */
export function attachmentStore(): FsContentStore {
  const root = path.join(appDataRoot(), "content");
  if (content?.root !== root) content = { root, store: new FsContentStore(root) };
  return content.store;
}

const scannedPages = createScannedPages(attachmentStore);
export const getScannedPageCount = scannedPages.count;
export const renderScannedPage = scannedPages.render;

/** 导入产物 → 渲染层 DTO（part 为 canonical 安全引用，不含字节）。 */
function toDraft(imported: ImportedAttachment): AttachmentDraftDto {
  const preview: AttachmentPreviewDto =
    imported.preview.kind === "text"
      ? { kind: "text", excerpt: imported.preview.excerpt }
      : imported.preview.kind === "image"
        ? {
            kind: "image",
            ...(imported.preview.thumbnail ? { thumbnailKey: imported.preview.thumbnail.key } : {}),
            ...(imported.preview.width !== undefined ? { width: imported.preview.width } : {}),
            ...(imported.preview.height !== undefined ? { height: imported.preview.height } : {}),
          }
        : { kind: "binary" };
  return {
    part: {
      type: "attachment",
      name: imported.name,
      source: imported.source,
      representations: imported.representations,
    },
    preview,
    warnings: imported.warnings,
  };
}

/** 按绝对路径导入（资源管理器拖放 / 文件选择器）。 */
export async function importAttachmentFromPath(absPath: string): Promise<AttachmentDraftDto> {
  const name = path.basename(absPath) || "attachment";
  let bytes: Uint8Array;
  const stat = await fs.stat(absPath).catch(() => undefined);
  if (stat && stat.size > MAX_ATTACHMENT_BYTES) throw new Error(`附件 ${name} 超过 25 MiB 上限`);
  try {
    bytes = new Uint8Array(await fs.readFile(absPath));
  } catch {
    throw new Error(`无法读取文件：${name}`);
  }
  return importAttachmentFromBytes(name, bytes);
}

/** 按字节导入（渲染层 File 对象：粘贴 / 拖放入 Web 内容）。 */
export async function importAttachmentFromBytes(name: string, bytes: Uint8Array): Promise<AttachmentDraftDto> {
  const safeName = name.trim() || "attachment";
  const imported = await importAttachmentBytesIntoStore(attachmentStore(), {
    name: safeName,
    bytes,
  });
  return toDraft(imported);
}

/** 活跃模型的视觉能力（true 可送图；false/unknown 阻断图片附件）。 */
export type VisionCapability = boolean | undefined;

export function hasPageImages(part: AttachmentPart) {
  return part.source.mediaType === "application/pdf" && part.representations.some((item) => item.kind === "image");
}

/** 只在需要发送图像时校验当前选择，文档输入能力不能替代图片能力。 */
export function attachmentInputIssue(
  parts: readonly AttachmentPart[], vision: VisionCapability, text: string, limits?: RequestLimits,
): "model-image-required" | "model-input-limit" | undefined {
  if (!parts.length) return;
  const images = parts.some((part) => part.representations.some((item) => item.kind === "image"));
  if (images && (vision !== true || limits?.inputImage === false)) return "model-image-required";
  if (!parts.some(hasPageImages)) return;
  if (!pagePayloadFits(parts) || (limits && estimateInputTokens([
    { role: "user", parts: [{ type: "text", text }, ...parts] },
  ]) > inputLimit(limits))) return "model-input-limit";
}

/**
 * 发送前核对件数、引用、选页归属和实际模型能力，失败时不能少发或改发其他内容。
 */
export async function validateAttachmentsForSend(
  attachments: readonly AttachmentPart[],
  vision: VisionCapability,
): Promise<void> {
  const countError = checkMessageAttachmentCount(attachments.length);
  if (countError) throw new Error(describeAttachmentLimitError(countError));
  const store = attachmentStore();
  for (const part of attachments) {
    if (part?.type !== "attachment" || !Array.isArray(part.representations) ||
        part.representations.length > MAX_PDF_PAGES) throw new Error("page-invalid");
    const shapeError = attachmentValidationError({ role: "user", parts: [part] });
    if (shapeError) throw new Error(shapeError);
    if (!Number.isSafeInteger(part.source.byteLength) || part.source.byteLength > MAX_ATTACHMENT_BYTES) throw new Error("source-missing");
    if (part.source.mediaType !== "application/pdf" && part.representations.some((item) => item.page !== undefined))
      throw new Error("page-invalid");
    if (part.source.mediaType === "application/pdf") {
      if (!part.representations.length) throw new Error("扫描 PDF 没有可发送的页面。");
      if (hasPageImages(part) && vision !== true) throw new Error("model-image-required");
      await scannedPages.verify(part);
      if (hasPageImages(part)) continue;
    }
    const present = await store.has(part.source.key);
    if (!present) throw new Error(`附件 ${part.name} 的内容已缺失（可能已被清理），请重新添加`);
    for (const representation of part.representations) {
      if (!(await store.has(representation.content.key))) {
        throw new Error(`附件 ${part.name} 的表示内容已缺失，请重新添加`);
      }
      if (representation.kind === "image" && vision !== true) {
        throw new Error(`当前模型不支持视觉，无法发送图片附件「${part.name}」。请切换视觉模型或移除该图片。`);
      }
    }
  }
}

/**
 * 模型步附件解析器：文本表示恒送（CAS 字节直读）；图像表示仅视觉模型
 *（false/unknown 给显式保留说明，不静默丢）；零表示附件给引用注记。
 * 面向模型的说明文本一律英文（规则 16）。
 */
export function createAttachmentResolver(getVision: () => VisionCapability): AttachmentResolver {
  return async (part, inputImage?: boolean) => {
    // 解析器在启动时创建，数据根要等首次解析时才已初始化。
    const store = attachmentStore();
    const vision = (inputImage ?? getVision()) === true;
    const pieces: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType: string }> = [];
    if (hasPageImages(part) && vision) {
      if (!pagePayloadFits([part])) throw new Error("model-input-limit");
      await scannedPages.verify(part, (bytes, ref) => {
        pieces.push({ type: "image", image: Buffer.from(bytes).toString("base64"), mediaType: ref.mediaType });
      });
      return pieces;
    }
    for (const representation of part.representations) {
      if (representation.kind === "text") {
        const bytes = await store.get(representation.content.key);
        pieces.push({ type: "text", text: Buffer.from(bytes).toString("utf8") });
      } else if (vision) {
        const bytes = await store.get(representation.content.key);
        pieces.push({
          type: "image",
          image: Buffer.from(bytes).toString("base64"),
          mediaType: representation.content.mediaType,
        });
      } else {
        pieces.push({
          type: "text",
          text: `[Image attachment "${part.name}" is withheld: the active model has no vision capability.]`,
        });
      }
    }
    if (pieces.length === 0) {
      pieces.push({
        type: "text",
        text: `[Attachment "${part.name}" (${part.source.mediaType}, ${part.source.byteLength} bytes) has no model-readable representation.]`,
      });
    }
    return pieces;
  };
}

/** 转录文本里的全部内容引用键（可达集，GC 巡检用）。 */
const KEY_RE = /sha256:[0-9a-f]{64}/g;

async function collectReachableKeys(jsonlRoots: readonly string[]): Promise<Set<string>> {
  const keys = new Set<string>();
  const walk = async (dir: string): Promise<void> => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const text = await fs.readFile(full, "utf8");
        for (const match of text.matchAll(KEY_RE)) keys.add(match[0]);
      }
    }
  };
  for (const root of jsonlRoots) await walk(root);
  return keys;
}

/** 启动 GC 巡检（best-effort，永不抛错）：转录可达 → tombstone 规划 → 执行。 */
export async function sweepAttachments(
  jsonlRoots: readonly string[],
  log: (level: "info" | "warn", msg: string, data?: unknown) => void,
  pendingKeys?: () => Promise<Set<string>> | undefined,
): Promise<void> {
  try {
    const store = attachmentStore();
    const entries = await store.entries();
    const tombstoneFile = path.join(appDataRoot(), "content", "gc.json");
    let previous = new Map<string, number>();
    try {
      const raw = JSON.parse(await fs.readFile(tombstoneFile, "utf8")) as Record<string, number>;
      for (const [key, since] of Object.entries(raw)) {
        if (typeof since === "number") previous.set(key, since);
      }
    } catch {
      // 无表/坏表 = 空起点。
    }
    // 投递先写转录后移除排队记录。按相反顺序取可达集，避免交接时两头漏读。
    const waiting = await pendingKeys?.();
    const reachable = await collectReachableKeys(jsonlRoots);
    for (const key of waiting ?? []) reachable.add(key);
    const plan = planAttachmentGc([...entries.keys()], reachable, previous, Date.now());
    for (const key of plan.delete) {
      await store.delete(key).catch(() => undefined);
    }
    await fs.mkdir(path.dirname(tombstoneFile), { recursive: true });
    await fs.writeFile(tombstoneFile, JSON.stringify(Object.fromEntries(plan.tombstones), null, 2));
    if (plan.delete.length > 0 || plan.mark.length > 0) {
      log("info", "attachments gc", { marked: plan.mark.length, deleted: plan.delete.length, resurrected: plan.resurrect.length });
    }
  } catch {
    log("warn", "attachments gc failed");
  }
}
