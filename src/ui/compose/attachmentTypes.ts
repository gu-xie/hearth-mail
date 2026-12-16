import type {
  AddDraftAttachmentFromBytesRequest,
  AddDraftAttachmentFromPathRequest,
  AddDraftAttachmentResult,
  AttachmentInfo,
  AttachmentPreviewResult,
  DraftAttachmentErrorCode,
  DraftAttachmentItem,
  ImportMessageAttachmentRequest,
  ImportMessageInlineImageRequest,
  MailProviderKind,
  UpdateDraftAttachmentRequest,
} from "../../contracts/types";
import { normalizeCid } from "../thread/htmlEmail";
import {
  MAX_ATTACHMENT_COUNT,
  MAX_ENCODED_MESSAGE_BYTES,
  SIZE_DISPLAY_THRESHOLD_BYTES,
  SIZE_WARNING_THRESHOLD_BYTES,
} from "./composeHtml";

export {
  MAX_ATTACHMENT_COUNT,
  MAX_ENCODED_MESSAGE_BYTES,
  SIZE_DISPLAY_THRESHOLD_BYTES,
  SIZE_WARNING_THRESHOLD_BYTES,
};

export const TOAST_FOLDER_NOT_SUPPORTED =
  "Folders can't be attached. Zip it first.";
export const TOAST_UNSUPPORTED_INLINE_IMAGE =
  "This image type can't be shown in the message, so it was attached.";
export const TOAST_REMOTE_IMAGE_BLOCKED =
  "Images from the web aren't downloaded. Save the image and paste it.";
export const TOAST_TOO_MANY_ITEMS =
  "You can attach up to 50 files and images.";

export const BLOCKED_TYPE_TOOLTIP_GMAIL =
  "Gmail doesn't allow this file type, even inside zip files.";
export const BLOCKED_TYPE_TOOLTIP_IMAP =
  "This file type is often blocked by mail servers.";

export const INLINE_IMAGE_PICKER_ACCEPT =
  "image/png,image/jpeg,image/gif,image/webp,image/heic,image/heif,image/svg+xml,image/tiff,.png,.jpg,.jpeg,.gif,.webp,.heic,.heif,.svg,.tif,.tiff";

/**
 * Gmail-blocked executable extensions (applied identically to Gmail and IMAP
 * accounts, matching Rust `src-tauri/src/attachment_validation.rs`).
 */
export const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
  "ade",
  "adp",
  "apk",
  "appx",
  "appxbundle",
  "bat",
  "cab",
  "chm",
  "cmd",
  "com",
  "cpl",
  "diagcab",
  "diagcfg",
  "diagpkg",
  "dll",
  "dmg",
  "ex",
  "ex_",
  "exe",
  "hta",
  "img",
  "ins",
  "iso",
  "isp",
  "jar",
  "jnlp",
  "js",
  "jse",
  "lib",
  "lnk",
  "mde",
  "mjs",
  "msc",
  "msi",
  "msix",
  "msixbundle",
  "msp",
  "mst",
  "nsh",
  "pif",
  "ps1",
  "scr",
  "sct",
  "shb",
  "sys",
  "vb",
  "vbe",
  "vbs",
  "vhd",
  "vxd",
  "wsc",
  "wsf",
  "wsh",
  "xll",
]);

export const INLINE_ELIGIBLE_IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "heic",
  "heif",
]);

export const INLINE_ELIGIBLE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
]);

export const UNSUPPORTED_INLINE_IMAGE_EXTENSIONS = new Set([
  "svg",
  "svgz",
  "tif",
  "tiff",
  "bmp",
  "ico",
  "psd",
  "avif",
]);

export type InlineImageSizePreset =
  | "small"
  | "medium"
  | "large"
  | "original"
  | "custom";

/**
 * Shared attribute contract for the TipTap `hearthInlineImage` node
 * (aligned 1:1 with `inlineImageExtension.ts`).
 */
export interface InlineImageNodeAttrs {
  attachmentId: string;
  contentId: string;
  filename: string;
  alt: string;
  width: number | null;
  height: number | null;
  naturalWidth: number | null;
  naturalHeight: number | null;
  sizePreset: InlineImageSizePreset;
  status?: "loading" | "ready" | "error";
  progress?: number | null;
  errorMessage?: string | null;
  wasDownscaled?: boolean;
}

export interface ForwardInlineImageState {
  status: "loading" | "ready" | "error";
  attachmentId?: string;
  url?: string;
}

/**
 * Metadata-only attachment reference persisted in IndexedDB.
 * NEVER stores file bytes or `data:` URLs (AC 47).
 */
export interface DraftAttachmentMeta {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  encodedSizeBytes: number;
  inline: boolean;
  isImage?: boolean;
  contentId?: string;
  displayWidth?: number;
  displayHeight?: number;
  naturalWidth?: number;
  naturalHeight?: number;
  originalWidth?: number;
  originalHeight?: number;
  originalSizeBytes?: number;
  useOriginalSize?: boolean;
  wasDownscaled?: boolean;
  altText?: string;
  forwardSource?: {
    threadId: string;
    messageId: string;
    partId?: string;
    originalCid?: string;
  };
}

export type DraftAttachmentStatus = "copying" | "ready" | "error";

/** Runtime composer state for a regular attachment chip or inline image. */
export interface DraftAttachmentEntry {
  localId: string;
  id?: string;
  requestId?: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  encodedSizeBytes: number;
  inline: boolean;
  isImage: boolean;
  contentId?: string;
  displayWidth?: number;
  displayHeight?: number;
  naturalWidth?: number;
  naturalHeight?: number;
  originalWidth?: number;
  originalHeight?: number;
  originalSizeBytes?: number;
  useOriginalSize?: boolean;
  wasDownscaled?: boolean;
  altText?: string;
  status: DraftAttachmentStatus;
  progress?: number | null;
  errorCode?: DraftAttachmentErrorCode;
  errorMessage?: string;
  retryable?: boolean;
  thumbnailUrl?: string | null;
  sourcePath?: string;
  sourceFile?: File;
  forwardSource?: DraftAttachmentMeta["forwardSource"];
  isAutoCarriedForward?: boolean;
}

/** Adapter interface for all draft attachment IPC calls (real Tauri API or demo fallback). */
export interface DraftAttachmentApi {
  pickDraftAttachments: (imagesOnly?: boolean) => Promise<string[]>;
  addDraftAttachmentFromPath: (
    req: AddDraftAttachmentFromPathRequest,
  ) => Promise<AddDraftAttachmentResult>;
  addDraftAttachmentFromBytes: (
    req: AddDraftAttachmentFromBytesRequest,
  ) => Promise<AddDraftAttachmentResult>;
  cancelDraftAttachment: (requestId: string) => Promise<void>;
  importMessageAttachmentToDraft: (
    req: ImportMessageAttachmentRequest,
  ) => Promise<AddDraftAttachmentResult>;
  importMessageInlineImageToDraft: (
    req: ImportMessageInlineImageRequest,
  ) => Promise<AddDraftAttachmentResult>;
  listDraftAttachments: (
    accountId: string,
    draftId: string,
  ) => Promise<DraftAttachmentItem[]>;
  getDraftAttachmentDataUrl: (
    accountId: string,
    attachmentId: string,
  ) => Promise<string>;
  getDraftAttachmentDataUrlsBatch: (
    accountId: string,
    attachmentIds: string[],
  ) => Promise<Record<string, string>>;
  previewDraftAttachment: (
    accountId: string,
    attachmentId: string,
    openNative?: boolean,
  ) => Promise<AttachmentPreviewResult>;
  updateDraftAttachment: (
    req: UpdateDraftAttachmentRequest,
  ) => Promise<DraftAttachmentItem>;
  removeDraftAttachment: (
    accountId: string,
    draftId: string,
    attachmentId: string,
  ) => Promise<boolean>;
  releaseDraftAttachments: (
    accountId: string,
    draftId: string,
  ) => Promise<number>;
  reconcileDraftAttachments: (
    accountId: string,
    draftId: string,
    activeAttachmentIds: string[],
  ) => Promise<number>;
  sweepOrphanDraftAttachments: (
    liveDraftIds: string[],
    graceSeconds?: number | null,
  ) => Promise<number>;
  cloneDraftAttachments: (
    accountId: string,
    sourceDraftId: string,
    targetDraftId: string,
  ) => Promise<DraftAttachmentItem[]>;
  migrateDraftAttachmentsAccount: (
    sourceAccountId: string,
    sourceDraftId: string,
    targetAccountId: string,
    targetDraftId: string,
  ) => Promise<DraftAttachmentItem[]>;
  listMessageAttachments?: (
    threadId: string,
    messageId: string,
  ) => Promise<AttachmentInfo[]>;
}

/** Matches Rust `mime_builder::part_encoded` exactly. */
export function estimatePartEncodedBytes(rawBytes: number): number {
  const safe = Math.max(0, Math.floor(rawBytes));
  const b64 = Math.ceil(safe / 3) * 4;
  const crlf = Math.ceil(b64 / 76) * 2;
  return b64 + crlf + 320;
}

export function utf8ByteLength(text: string): number {
  if (!text) return 0;
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

/** Matches Rust `mime_builder` message encoded size formula. */
export function estimateMessageEncodedBytes(params: {
  bodyText: string;
  bodyHtml?: string | null;
  quotedForwardHtml?: string | null;
  partsEncodedBytes: number;
}): number {
  const bodyBytes =
    utf8ByteLength(params.bodyText) +
    utf8ByteLength(params.bodyHtml ?? "") +
    utf8ByteLength(params.quotedForwardHtml ?? "");
  return 1024 + bodyBytes + Math.max(0, params.partsEncodedBytes);
}

export function extractFileExtension(filename: string): string {
  const cleaned = filename.replace(/[. ]+$/g, "");
  const slashIdx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : cleaned;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return "";
  return base.slice(dotIdx + 1).toLowerCase();
}

export function extractBasename(pathOrName: string): string {
  const normalized = pathOrName.replace(/[/\\]+$/g, "");
  const slashIdx = Math.max(
    normalized.lastIndexOf("/"),
    normalized.lastIndexOf("\\"),
  );
  return slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
}

export function isBlockedFilename(filename: string): boolean {
  const ext = extractFileExtension(filename);
  return ext.length > 0 && BLOCKED_EXECUTABLE_EXTENSIONS.has(ext);
}

export function isInlineEligibleImage(
  filename: string,
  mimeType?: string | null,
): boolean {
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (mime === "image/svg+xml" || mime === "image/tiff" || mime === "image/bmp") {
    return false;
  }
  if (INLINE_ELIGIBLE_IMAGE_MIMES.has(mime)) {
    return true;
  }
  const ext = extractFileExtension(filename);
  return INLINE_ELIGIBLE_IMAGE_EXTENSIONS.has(ext);
}

export function isUnsupportedInlineImage(
  filename: string,
  mimeType?: string | null,
): boolean {
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (mime === "image/svg+xml" || mime === "image/tiff" || mime === "image/bmp") {
    return true;
  }
  if (mime.startsWith("image/") && !INLINE_ELIGIBLE_IMAGE_MIMES.has(mime)) {
    return true;
  }
  const ext = extractFileExtension(filename);
  return UNSUPPORTED_INLINE_IMAGE_EXTENSIONS.has(ext);
}

export function isRasterImageFile(
  filename: string,
  mimeType?: string | null,
): boolean {
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (mime === "image/svg+xml") return false;
  if (mime.startsWith("image/")) return true;
  const ext = extractFileExtension(filename);
  return (
    INLINE_ELIGIBLE_IMAGE_EXTENSIONS.has(ext) ||
    ext === "bmp" ||
    ext === "avif" ||
    ext === "ico"
  );
}

export function isPreviewableInLightbox(
  filename: string,
  mimeType?: string | null,
): boolean {
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  const ext = extractFileExtension(filename);
  if (mime === "application/pdf" || ext === "pdf") return true;
  if (mime === "image/svg+xml" || ext === "svg" || ext === "svgz") return false;
  if (
    mime === "image/png" ||
    mime === "image/jpeg" ||
    mime === "image/jpg" ||
    mime === "image/gif" ||
    mime === "image/webp" ||
    mime === "image/bmp" ||
    mime === "image/avif"
  ) {
    return true;
  }
  return ["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"].includes(ext);
}

export function inferMimeTypeFromFilename(filename: string): string {
  const ext = extractFileExtension(filename);
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "heic":
      return "image/heic";
    case "heif":
      return "image/heif";
    case "svg":
      return "image/svg+xml";
    case "tif":
    case "tiff":
      return "image/tiff";
    case "pdf":
      return "application/pdf";
    case "csv":
      return "text/csv";
    case "txt":
    case "log":
      return "text/plain";
    case "md":
    case "markdown":
      return "text/markdown";
    case "json":
      return "application/json";
    case "zip":
      return "application/zip";
    case "doc":
      return "application/msword";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "xls":
      return "application/vnd.ms-excel";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "ppt":
      return "application/vnd.ms-powerpoint";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    default:
      return "application/octet-stream";
  }
}

export function defaultAltTextFromFilename(filename: string): string {
  const base = extractBasename(filename).trim();
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0) {
    return base.slice(0, dotIdx);
  }
  return base || "image";
}

export function middleTruncateFilename(name: string, maxLen = 28): string {
  if (name.length <= maxLen || maxLen < 8) return name;
  const dotIdx = name.lastIndexOf(".");
  const hasExt = dotIdx > 0 && name.length - dotIdx <= 8;
  const ext = hasExt ? name.slice(dotIdx) : "";
  const stem = hasExt ? name.slice(0, dotIdx) : name;
  const budget = maxLen - ext.length - 1; // 1 char for ellipsis
  if (budget <= 4) {
    return `${name.slice(0, Math.max(4, maxLen - 1))}…`;
  }
  const head = Math.ceil(budget * 0.62);
  const tail = Math.max(2, budget - head);
  return `${stem.slice(0, head)}…${stem.slice(stem.length - tail)}${ext}`;
}

export function formatEncodedSizeMb(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

export function formatAttachmentTotalLine(params: {
  regularCount: number;
  inlineCount: number;
  totalEncodedBytes: number;
  isOverLimit: boolean;
}): string {
  const parts: string[] = [];
  if (params.regularCount > 0) {
    parts.push(
      `${params.regularCount} attachment${params.regularCount === 1 ? "" : "s"}`,
    );
  }
  if (params.inlineCount > 0) {
    parts.push(
      `${params.inlineCount} inline image${params.inlineCount === 1 ? "" : "s"}`,
    );
  }
  if (parts.length === 0) {
    parts.push("0 attachments");
  }
  const sizeStr = formatEncodedSizeMb(params.totalEncodedBytes);
  const sizeSegment = params.isOverLimit
    ? `${sizeStr} encoded of 25 MB`
    : `${sizeStr} of 25 MB`;
  return `${parts.join(" · ")} · ${sizeSegment}`;
}

export function formatOverLimitBanner(params: {
  inlineCount: number;
  totalEncodedBytes: number;
}): string {
  const encodedStr = formatEncodedSizeMb(params.totalEncodedBytes);
  if (params.inlineCount > 0) {
    return `Attachments and images are over the 25 MB limit (encoded size ${encodedStr}). Remove something or make an image smaller to send.`;
  }
  return `Attachments are over the 25 MB limit (encoded size ${encodedStr}). Remove or replace a file to send.`;
}

export function formatAttachmentErrorLabel(
  errorCode?: DraftAttachmentErrorCode | null,
  fallbackMessage?: string | null,
): string {
  switch (errorCode) {
    case "blocked_type":
      return "Blocked file type";
    case "unreadable_file":
      return "Couldn't read file";
    case "download_failed":
      return "Couldn't download";
    case "storage_write_failed":
      return "Couldn't save attachment";
    case "over_limit":
      return "Over 25 MB limit";
    case "folder_not_supported":
      return TOAST_FOLDER_NOT_SUPPORTED;
    case "too_many_items":
      return TOAST_TOO_MANY_ITEMS;
    default:
      return fallbackMessage?.trim() || "Couldn't read file";
  }
}

export function isRetryableAttachmentError(
  errorCode?: DraftAttachmentErrorCode | null,
): boolean {
  return (
    errorCode === "unreadable_file" ||
    errorCode === "download_failed" ||
    errorCode === "storage_write_failed"
  );
}

export function getBlockedTypeTooltip(provider?: MailProviderKind | null): string {
  return provider === "imap"
    ? BLOCKED_TYPE_TOOLTIP_IMAP
    : BLOCKED_TYPE_TOOLTIP_GMAIL;
}

/** Converts a backend `DraftAttachmentItem` into IndexedDB-safe metadata (never includes bytes). */
export function draftAttachmentItemToMeta(
  item: DraftAttachmentItem,
  forwardSource?: DraftAttachmentMeta["forwardSource"],
): DraftAttachmentMeta {
  const naturalWidth = item.use_original_size
    ? (item.original_width ?? item.width ?? undefined)
    : (item.width ?? undefined);
  const naturalHeight = item.use_original_size
    ? (item.original_height ?? item.height ?? undefined)
    : (item.height ?? undefined);
  const displayWidth = item.display_width ?? naturalWidth;
  const displayHeight =
    displayWidth && naturalWidth && naturalHeight
      ? Math.round((displayWidth * naturalHeight) / naturalWidth)
      : naturalHeight;
  const wasDownscaled = Boolean(
    item.original_width &&
      item.width &&
      item.original_width > item.width &&
      !item.use_original_size,
  );
  return {
    id: item.id,
    filename: item.file_name,
    mimeType: item.mime_type,
    sizeBytes: item.size,
    encodedSizeBytes: item.encoded_size,
    inline: item.is_inline,
    isImage: item.is_image,
    ...(item.content_id ? { contentId: item.content_id } : {}),
    ...(displayWidth ? { displayWidth } : {}),
    ...(displayHeight ? { displayHeight } : {}),
    ...(naturalWidth ? { naturalWidth } : {}),
    ...(naturalHeight ? { naturalHeight } : {}),
    ...(item.original_width ? { originalWidth: item.original_width } : {}),
    ...(item.original_height ? { originalHeight: item.original_height } : {}),
    ...(item.original_size != null ? { originalSizeBytes: item.original_size } : {}),
    ...(item.use_original_size ? { useOriginalSize: true } : {}),
    ...(wasDownscaled ? { wasDownscaled: true } : {}),
    ...(item.alt_text ? { altText: item.alt_text } : {}),
    ...(forwardSource ? { forwardSource } : {}),
  };
}

/** Defensive sanitization before writing attachment metadata to IndexedDB (zero bytes/URLs). */
export function sanitizeDraftAttachmentMeta(
  meta: DraftAttachmentMeta,
): DraftAttachmentMeta {
  return {
    id: meta.id,
    filename: meta.filename,
    mimeType: meta.mimeType,
    sizeBytes: meta.sizeBytes,
    encodedSizeBytes: meta.encodedSizeBytes,
    inline: Boolean(meta.inline),
    ...(meta.isImage !== undefined ? { isImage: Boolean(meta.isImage) } : {}),
    ...(meta.contentId ? { contentId: meta.contentId } : {}),
    ...(typeof meta.displayWidth === "number" && meta.displayWidth > 0
      ? { displayWidth: Math.round(meta.displayWidth) }
      : {}),
    ...(typeof meta.displayHeight === "number" && meta.displayHeight > 0
      ? { displayHeight: Math.round(meta.displayHeight) }
      : {}),
    ...(typeof meta.naturalWidth === "number" && meta.naturalWidth > 0
      ? { naturalWidth: Math.round(meta.naturalWidth) }
      : {}),
    ...(typeof meta.naturalHeight === "number" && meta.naturalHeight > 0
      ? { naturalHeight: Math.round(meta.naturalHeight) }
      : {}),
    ...(typeof meta.originalWidth === "number" && meta.originalWidth > 0
      ? { originalWidth: Math.round(meta.originalWidth) }
      : {}),
    ...(typeof meta.originalHeight === "number" && meta.originalHeight > 0
      ? { originalHeight: Math.round(meta.originalHeight) }
      : {}),
    ...(typeof meta.originalSizeBytes === "number" && meta.originalSizeBytes >= 0
      ? { originalSizeBytes: Math.round(meta.originalSizeBytes) }
      : {}),
    ...(meta.useOriginalSize ? { useOriginalSize: true } : {}),
    ...(meta.wasDownscaled ? { wasDownscaled: true } : {}),
    ...(meta.altText ? { altText: meta.altText } : {}),
    ...(meta.forwardSource ? { forwardSource: { ...meta.forwardSource } } : {}),
  };
}

export function isValidDraftAttachmentMeta(
  value: unknown,
): value is DraftAttachmentMeta {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Partial<DraftAttachmentMeta>;
  return (
    typeof c.id === "string" &&
    c.id.length > 0 &&
    typeof c.filename === "string" &&
    typeof c.mimeType === "string" &&
    typeof c.sizeBytes === "number" &&
    Number.isFinite(c.sizeBytes) &&
    typeof c.encodedSizeBytes === "number" &&
    Number.isFinite(c.encodedSizeBytes) &&
    typeof c.inline === "boolean"
  );
}

/**
 * Rewrites outgoing `<img src="cid:...">` back to TipTap draft attributes
 * (`data-hearth-attachment-id`, `data-hearth-cid`, etc., stripping `src`)
 * when restoring a queued or failed send back into a local draft (AC 48, 54).
 */
export function rewriteCidImagesToDraftAttrs(
  html: string,
  attachments: DraftAttachmentMeta[],
): string {
  if (!html || !/cid:/i.test(html) || attachments.length === 0) {
    return html;
  }
  const byCid = new Map<string, DraftAttachmentMeta>();
  for (const att of attachments) {
    if (att.contentId) {
      const key = normalizeCid(att.contentId).toLowerCase();
      if (key) byCid.set(key, att);
    }
  }
  if (byCid.size === 0) return html;

  if (typeof DOMParser !== "undefined") {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, "text/html");
    let changed = false;
    doc.querySelectorAll("img[src]").forEach((img) => {
      const src = img.getAttribute("src") ?? "";
      if (!/^cid:/i.test(src.trim())) return;
      const cidKey = normalizeCid(src).toLowerCase();
      const att = byCid.get(cidKey);
      if (!att) return;
      changed = true;
      img.removeAttribute("src");
      img.setAttribute("data-hearth-attachment-id", att.id);
      if (att.contentId) {
        img.setAttribute("data-hearth-cid", att.contentId);
      }
      img.setAttribute("data-hearth-filename", att.filename);
      if (!img.getAttribute("alt") && att.altText) {
        img.setAttribute("alt", att.altText);
      }
      if (!img.getAttribute("width") && att.displayWidth) {
        img.setAttribute("width", String(att.displayWidth));
      }
      if (!img.getAttribute("height") && att.displayHeight) {
        img.setAttribute("height", String(att.displayHeight));
      }
      if (att.naturalWidth) {
        img.setAttribute("data-hearth-natural-width", String(att.naturalWidth));
      }
      if (att.naturalHeight) {
        img.setAttribute("data-hearth-natural-height", String(att.naturalHeight));
      }
    });
    return changed ? doc.body.innerHTML : html;
  }

  return html.replace(/<img\b([^>]*)>/gi, (full, attrs: string) => {
    const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const src = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? "") : "";
    if (!/^cid:/i.test(src.trim())) return full;
    const att = byCid.get(normalizeCid(src).toLowerCase());
    if (!att) return full;
    const cleanedAttrs = attrs.replace(
      /\s*\bsrc\s*=\s*(?:"[^"]*"|'[^']*')/i,
      "",
    );
    const extra: string[] = [
      `data-hearth-attachment-id="${att.id.replace(/"/g, "&quot;")}"`,
      `data-hearth-filename="${att.filename.replace(/"/g, "&quot;")}"`,
    ];
    if (att.contentId) {
      extra.push(`data-hearth-cid="${att.contentId.replace(/"/g, "&quot;")}"`);
    }
    if (att.naturalWidth) {
      extra.push(`data-hearth-natural-width="${att.naturalWidth}"`);
    }
    if (att.naturalHeight) {
      extra.push(`data-hearth-natural-height="${att.naturalHeight}"`);
    }
    return `<img ${extra.join(" ")}${cleanedAttrs}>`;
  });
}
