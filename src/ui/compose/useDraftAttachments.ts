import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hearthApi } from "../../contracts/commands";
import { HEARTH_EVENTS, listenHearthEvent } from "../../contracts/events";
import type {
  AddDraftAttachmentResult,
  AttachmentPreviewResult,
  DraftAttachmentErrorCode,
  DraftAttachmentItem,
  Message,
} from "../../contracts/types";
import { browserFallbackDraftAttachmentApi } from "../../demoFallback";
import { extractCidReferences, normalizeCid } from "../thread/htmlEmail";
import {
  MAX_ATTACHMENT_COUNT,
  MAX_ENCODED_MESSAGE_BYTES,
  SIZE_DISPLAY_THRESHOLD_BYTES,
  SIZE_WARNING_THRESHOLD_BYTES,
  TOAST_FOLDER_NOT_SUPPORTED,
  TOAST_REMOTE_IMAGE_BLOCKED,
  TOAST_TOO_MANY_ITEMS,
  TOAST_UNSUPPORTED_INLINE_IMAGE,
  defaultAltTextFromFilename,
  draftAttachmentItemToMeta,
  estimateMessageEncodedBytes,
  estimatePartEncodedBytes,
  extractBasename,
  formatAttachmentErrorLabel,
  formatOverLimitBanner,
  inferMimeTypeFromFilename,
  isBlockedFilename,
  isInlineEligibleImage,
  isPreviewableInLightbox,
  isRasterImageFile,
  isRetryableAttachmentError,
  isUnsupportedInlineImage,
  sanitizeDraftAttachmentMeta,
  type DraftAttachmentApi,
  type DraftAttachmentEntry,
  type DraftAttachmentMeta,
  type ForwardInlineImageState,
  type InlineImageNodeAttrs,
} from "./attachmentTypes";

export interface InlineImageEditorBridge {
  insertInlineImage?: (attrs: InlineImageNodeAttrs, pos?: number | null) => void;
  updateInlineImage?: (
    attachmentId: string,
    patch: Partial<InlineImageNodeAttrs>,
  ) => void;
  removeInlineImage?: (attachmentId: string) => void;
  getInlineImageIds?: () => string[];
}

export interface UseDraftAttachmentsOptions {
  accountId: string;
  draftId?: string;
  bodyText: string;
  bodyHtml?: string;
  quotedForwardHtml?: string | null;
  demoMode?: boolean;
  api?: DraftAttachmentApi;
  editorRef?: React.RefObject<InlineImageEditorBridge | null>;
  onForwardCidResolved?: (
    originalCid: string,
    resolved: { attachmentId: string; contentId: string },
  ) => void;
  onForwardCidRemoved?: (originalCid: string) => void;
}

export interface ActiveDraftLightbox {
  localId: string;
  attachmentId: string;
  result: AttachmentPreviewResult;
}

const TOAST_AUTO_DISMISS_MS = 4500;

function hasTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function nextClientId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function readFileAsBase64(file: File): Promise<string> {
  if (typeof file.arrayBuffer === "function") {
    const buf = await file.arrayBuffer();
    return uint8ArrayToBase64(new Uint8Array(buf));
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Couldn't read file"));
    reader.onload = () => {
      if (typeof reader.result === "string") {
        const comma = reader.result.indexOf(",");
        resolve(comma >= 0 ? reader.result.slice(comma + 1) : reader.result);
      } else if (reader.result instanceof ArrayBuffer) {
        resolve(uint8ArrayToBase64(new Uint8Array(reader.result)));
      } else {
        reject(new Error("Couldn't read file"));
      }
    };
    reader.readAsDataURL(file);
  });
}

function dataUrlToBlobUrl(dataUrl: string): { url: string; isObjectUrl: boolean } {
  if (
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function" ||
    !dataUrl.startsWith("data:")
  ) {
    return { url: dataUrl, isObjectUrl: false };
  }
  try {
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return { url: dataUrl, isObjectUrl: false };
    const header = dataUrl.slice(5, comma);
    const mime = header.split(";")[0] || "application/octet-stream";
    const base64 = dataUrl.slice(comma + 1);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mime });
    return { url: URL.createObjectURL(blob), isObjectUrl: true };
  } catch {
    return { url: dataUrl, isObjectUrl: false };
  }
}

/**
 * Inspects a DOM `DataTransfer` for dropped files and directories (AC 45).
 * Uses `webkitGetAsEntry()?.isDirectory` (supported in WKWebView & WebView2).
 */
export function extractDroppedFilesAndFolders(
  dataTransfer: DataTransfer | null | undefined,
): { files: File[]; hadFolder: boolean } {
  if (!dataTransfer) return { files: [], hadFolder: false };
  const files: File[] = [];
  let hadFolder = false;

  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i] as DataTransferItem & {
        webkitGetAsEntry?: () => { isDirectory?: boolean; isFile?: boolean } | null;
      };
      if (item.kind !== "file") continue;
      let isDir = false;
      try {
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) {
          isDir = true;
        }
      } catch {
        // Ignore entry inspection failures.
      }
      if (isDir) {
        hadFolder = true;
        continue;
      }
      const file = item.getAsFile?.();
      if (file) {
        files.push(file);
      }
    }
    if (files.length > 0 || hadFolder) {
      return { files, hadFolder };
    }
  }

  if (dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i += 1) {
      const file = dataTransfer.files[i];
      if (file) files.push(file);
    }
  }
  return { files, hadFolder };
}

function itemToReadyEntry(
  localId: string,
  item: DraftAttachmentItem,
  options?: {
    thumbnailUrl?: string | null;
    sourcePath?: string;
    sourceFile?: File;
    forwardSource?: DraftAttachmentMeta["forwardSource"];
    isAutoCarriedForward?: boolean;
  },
): DraftAttachmentEntry {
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
    localId,
    id: item.id,
    filename: item.file_name,
    mimeType: item.mime_type,
    sizeBytes: item.size,
    encodedSizeBytes: item.encoded_size,
    inline: item.is_inline,
    isImage: item.is_image,
    contentId: item.content_id ?? undefined,
    displayWidth,
    displayHeight,
    naturalWidth,
    naturalHeight,
    originalWidth: item.original_width ?? undefined,
    originalHeight: item.original_height ?? undefined,
    originalSizeBytes: item.original_size ?? undefined,
    useOriginalSize: item.use_original_size,
    wasDownscaled,
    altText: item.alt_text ?? undefined,
    status: "ready",
    progress: null,
    thumbnailUrl: options?.thumbnailUrl ?? null,
    sourcePath: options?.sourcePath,
    sourceFile: options?.sourceFile,
    forwardSource: options?.forwardSource,
    isAutoCarriedForward: options?.isAutoCarriedForward,
  };
}

function metaToReadyEntry(meta: DraftAttachmentMeta): DraftAttachmentEntry {
  return {
    localId: meta.id,
    id: meta.id,
    filename: meta.filename,
    mimeType: meta.mimeType,
    sizeBytes: meta.sizeBytes,
    encodedSizeBytes: meta.encodedSizeBytes,
    inline: meta.inline,
    isImage: meta.isImage ?? isRasterImageFile(meta.filename, meta.mimeType),
    contentId: meta.contentId,
    displayWidth: meta.displayWidth,
    displayHeight: meta.displayHeight,
    naturalWidth: meta.naturalWidth,
    naturalHeight: meta.naturalHeight,
    originalWidth: meta.originalWidth,
    originalHeight: meta.originalHeight,
    originalSizeBytes: meta.originalSizeBytes,
    useOriginalSize: meta.useOriginalSize,
    wasDownscaled: meta.wasDownscaled,
    altText: meta.altText,
    status: "ready",
    progress: null,
    thumbnailUrl: null,
    forwardSource: meta.forwardSource,
    isAutoCarriedForward: Boolean(meta.forwardSource),
  };
}

export function useDraftAttachments({
  accountId,
  draftId,
  bodyText,
  bodyHtml,
  quotedForwardHtml,
  demoMode = false,
  api: explicitApi,
  editorRef,
  onForwardCidResolved,
  onForwardCidRemoved,
}: UseDraftAttachmentsOptions) {
  const api = useMemo<DraftAttachmentApi>(() => {
    if (explicitApi) return explicitApi;
    if (!demoMode && hasTauriRuntime()) {
      return hearthApi as unknown as DraftAttachmentApi;
    }
    return browserFallbackDraftAttachmentApi;
  }, [explicitApi, demoMode]);

  const effectiveDraftId = draftId || `ephemeral-${accountId || "default"}`;

  const [entries, setEntries] = useState<DraftAttachmentEntry[]>([]);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [activeLightbox, setActiveLightbox] = useState<ActiveDraftLightbox | null>(
    null,
  );
  const [lightboxQuickLookPending, setLightboxQuickLookPending] = useState(false);
  const [lightboxQuickLookFeedback, setLightboxQuickLookFeedback] = useState(false);
  const [forwardInlineImageStates, setForwardInlineImageStates] = useState<
    Record<string, ForwardInlineImageState>
  >({});
  const [liveStatus, setLiveStatus] = useState("");

  const entriesRef = useRef<DraftAttachmentEntry[]>(entries);
  entriesRef.current = entries;
  const accountIdRef = useRef(accountId);
  accountIdRef.current = accountId;
  const draftIdRef = useRef(effectiveDraftId);
  draftIdRef.current = effectiveDraftId;
  const mountedRef = useRef(true);
  const cancelledLocalIdsRef = useRef(new Set<string>());
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const quickLookTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const objectUrlCacheRef = useRef(
    new Map<string, { url: string; isObjectUrl: boolean }>(),
  );
  const previewDataUrlCacheRef = useRef(new Map<string, string>());
  const onForwardCidResolvedRef = useRef(onForwardCidResolved);
  onForwardCidResolvedRef.current = onForwardCidResolved;
  const onForwardCidRemovedRef = useRef(onForwardCidRemoved);
  onForwardCidRemovedRef.current = onForwardCidRemoved;

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    setLiveStatus(message);
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      if (mountedRef.current) setToastMessage(null);
    }, TOAST_AUTO_DISMISS_MS);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToastMessage(null);
  }, []);

  const revokeUrlForAttachment = useCallback((attachmentId: string) => {
    previewDataUrlCacheRef.current.delete(attachmentId);
    const cached = objectUrlCacheRef.current.get(attachmentId);
    if (cached) {
      objectUrlCacheRef.current.delete(attachmentId);
      if (
        cached.isObjectUrl &&
        typeof URL !== "undefined" &&
        typeof URL.revokeObjectURL === "function"
      ) {
        URL.revokeObjectURL(cached.url);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
      if (quickLookTimerRef.current !== null) {
        clearTimeout(quickLookTimerRef.current);
      }
      for (const cached of objectUrlCacheRef.current.values()) {
        if (
          cached.isObjectUrl &&
          typeof URL !== "undefined" &&
          typeof URL.revokeObjectURL === "function"
        ) {
          URL.revokeObjectURL(cached.url);
        }
      }
      objectUrlCacheRef.current.clear();
      previewDataUrlCacheRef.current.clear();
    };
  }, []);

  // Listen to backend copy/processing progress events.
  useEffect(() => {
    if (demoMode || !hasTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void listenHearthEvent(HEARTH_EVENTS.DRAFT_ATTACHMENT_PROGRESS, (ev) => {
      if (!active) return;
      if (ev.draft_id !== draftIdRef.current) return;
      const pct =
        typeof ev.percent === "number" && Number.isFinite(ev.percent)
          ? Math.max(0, Math.min(100, Math.round(ev.percent)))
          : null;
      setEntries((prev) =>
        prev.map((entry) => {
          if (entry.requestId !== ev.request_id || entry.status !== "copying") {
            return entry;
          }
          if (entry.inline) {
            editorRef?.current?.updateInlineImage?.(entry.localId, {
              progress: pct,
            });
          }
          return { ...entry, progress: pct };
        }),
      );
    })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [demoMode, editorRef]);

  const applyAddResult = useCallback(
    (
      localId: string,
      requestedInline: boolean,
      result: AddDraftAttachmentResult,
      extra?: {
        sourcePath?: string;
        sourceFile?: File;
        forwardSource?: DraftAttachmentMeta["forwardSource"];
        isAutoCarriedForward?: boolean;
      },
    ) => {
      if (!mountedRef.current) return;
      if (cancelledLocalIdsRef.current.delete(localId)) {
        if (result.ok && result.item) {
          void api
            .removeDraftAttachment(
              accountIdRef.current,
              draftIdRef.current,
              result.item.id,
            )
            .catch(() => {});
        }
        return;
      }

      if (result.error_code === "cancelled") {
        setEntries((prev) => prev.filter((e) => e.localId !== localId));
        if (requestedInline) {
          editorRef?.current?.removeInlineImage?.(localId);
        }
        return;
      }

      if (result.error_code === "folder_not_supported") {
        setEntries((prev) => prev.filter((e) => e.localId !== localId));
        if (requestedInline) {
          editorRef?.current?.removeInlineImage?.(localId);
        }
        showToast(TOAST_FOLDER_NOT_SUPPORTED);
        return;
      }

      if (result.error_code === "too_many_items") {
        setEntries((prev) => prev.filter((e) => e.localId !== localId));
        if (requestedInline) {
          editorRef?.current?.removeInlineImage?.(localId);
        }
        showToast(TOAST_TOO_MANY_ITEMS);
        return;
      }

      if (!result.ok || !result.item) {
        const code: DraftAttachmentErrorCode =
          result.error_code ??
          (extra?.forwardSource ? "download_failed" : "unreadable_file");
        const label = formatAttachmentErrorLabel(code, result.error_message);
        const retryable = isRetryableAttachmentError(code);
        if (requestedInline && !extra?.forwardSource?.originalCid) {
          if (code === "blocked_type") {
            editorRef?.current?.removeInlineImage?.(localId);
          } else {
            editorRef?.current?.updateInlineImage?.(localId, {
              status: "error",
              progress: null,
              errorMessage: label,
            });
          }
        }
        if (extra?.forwardSource?.originalCid) {
          const origCid = extra.forwardSource.originalCid;
          setForwardInlineImageStates((prev) => ({
            ...prev,
            [origCid]: { status: "error" },
          }));
        }
        setEntries((prev) =>
          prev.map((e) =>
            e.localId === localId
              ? {
                  ...e,
                  inline:
                    code === "blocked_type"
                      ? false
                      : e.inline,
                  status: "error",
                  progress: null,
                  errorCode: code,
                  errorMessage: label,
                  retryable,
                  sizeBytes: result.size ?? e.sizeBytes,
                  encodedSizeBytes: result.encoded_size ?? e.encodedSizeBytes,
                }
              : e,
          ),
        );
        setLiveStatus(`${result.file_name}: ${label}`);
        return;
      }

      const item = result.item;
      let thumbnailUrl: string | null = null;
      if (result.preview_data_url) {
        previewDataUrlCacheRef.current.set(item.id, result.preview_data_url);
        const converted = dataUrlToBlobUrl(result.preview_data_url);
        objectUrlCacheRef.current.set(item.id, converted);
        thumbnailUrl = converted.url;
      }

      const readyEntry = itemToReadyEntry(localId, item, {
        thumbnailUrl,
        sourcePath: extra?.sourcePath ?? result.source_path ?? undefined,
        sourceFile: extra?.sourceFile,
        forwardSource: extra?.forwardSource,
        isAutoCarriedForward: extra?.isAutoCarriedForward,
      });

      if (result.converted_to_attachment) {
        if (requestedInline && !extra?.forwardSource?.originalCid) {
          editorRef?.current?.removeInlineImage?.(localId);
        }
        showToast(TOAST_UNSUPPORTED_INLINE_IMAGE);
      } else if (item.is_inline) {
        if (extra?.forwardSource?.originalCid) {
          const origCid = extra.forwardSource.originalCid;
          setForwardInlineImageStates((prev) => ({
            ...prev,
            [origCid]: {
              status: "ready",
              attachmentId: item.id,
              url: thumbnailUrl ?? undefined,
            },
          }));
          if (item.content_id) {
            onForwardCidResolvedRef.current?.(origCid, {
              attachmentId: item.id,
              contentId: item.content_id,
            });
          }
        } else {
          const liveIds = editorRef?.current?.getInlineImageIds?.();
          if (
            Array.isArray(liveIds) &&
            !liveIds.includes(localId) &&
            !liveIds.includes(item.id)
          ) {
            // User deleted the loading inline placeholder before copy finished.
            revokeUrlForAttachment(item.id);
            setEntries((prev) => prev.filter((e) => e.localId !== localId));
            void api
              .removeDraftAttachment(
                accountIdRef.current,
                draftIdRef.current,
                item.id,
              )
              .catch(() => {});
            return;
          }
          editorRef?.current?.updateInlineImage?.(localId, {
            attachmentId: item.id,
            contentId: item.content_id ?? "",
            filename: item.file_name,
            alt: item.alt_text ?? defaultAltTextFromFilename(item.file_name),
            width: readyEntry.displayWidth ?? null,
            height: readyEntry.displayHeight ?? null,
            naturalWidth: readyEntry.naturalWidth ?? null,
            naturalHeight: readyEntry.naturalHeight ?? null,
            status: "ready",
            progress: null,
            errorMessage: null,
            wasDownscaled: readyEntry.wasDownscaled,
          });
        }
      }

      setEntries((prev) =>
        prev.map((e) => (e.localId === localId ? readyEntry : e)),
      );
      setLiveStatus(`Attached ${item.file_name}`);
    },
    [api, editorRef, showToast],
  );

  const countActiveItems = useCallback(
    () =>
      entriesRef.current.filter(
        (e) => e.status === "ready" || e.status === "copying",
      ).length,
    [],
  );

  const addFiles = useCallback(
    async (
      files: File[],
      options?: {
        dropOnBody?: boolean;
        insertPos?: number | null;
        fromPaste?: boolean;
        forceInline?: boolean;
        hadFolder?: boolean;
      },
    ) => {
      if (options?.hadFolder) {
        showToast(TOAST_FOLDER_NOT_SUPPORTED);
      }
      if (!files.length) return;

      const remainingSlots = Math.max(0, MAX_ATTACHMENT_COUNT - countActiveItems());
      if (remainingSlots <= 0) {
        showToast(TOAST_TOO_MANY_ITEMS);
        return;
      }

      let accepted = files;
      if (files.length > remainingSlots) {
        accepted = files.slice(0, remainingSlots);
        showToast(TOAST_TOO_MANY_ITEMS);
      }

      const targetInlineContext = Boolean(
        options?.dropOnBody || options?.fromPaste || options?.forceInline,
      );

      for (const file of accepted) {
        const filename = file.name || "attachment";
        const mimeType = file.type || inferMimeTypeFromFilename(filename);
        const localId = nextClientId("att");
        const requestId = nextClientId("req");

        if (isBlockedFilename(filename)) {
          const blockedEntry: DraftAttachmentEntry = {
            localId,
            filename,
            mimeType,
            sizeBytes: file.size ?? 0,
            encodedSizeBytes: estimatePartEncodedBytes(file.size ?? 0),
            inline: false,
            isImage: false,
            status: "error",
            progress: null,
            errorCode: "blocked_type",
            errorMessage: "Blocked file type",
            retryable: false,
          };
          setEntries((prev) => [...prev, blockedEntry]);
          setLiveStatus(`${filename}: Blocked file type`);
          continue;
        }

        const wantsInline =
          targetInlineContext &&
          (isInlineEligibleImage(filename, mimeType) ||
            isUnsupportedInlineImage(filename, mimeType));

        // If user drops/pastes an unsupported image (like SVG/TIFF) onto body, we still send
        // requested_inline: true so backend/demo handles conversion & sets converted_to_attachment.
        const isVisiblyInline =
          wantsInline && !isUnsupportedInlineImage(filename, mimeType);

        const copyingEntry: DraftAttachmentEntry = {
          localId,
          requestId,
          filename,
          mimeType,
          sizeBytes: file.size ?? 0,
          encodedSizeBytes: estimatePartEncodedBytes(file.size ?? 0),
          inline: isVisiblyInline,
          isImage: isRasterImageFile(filename, mimeType),
          status: "copying",
          progress: 0,
          sourceFile: file,
        };
        setEntries((prev) => [...prev, copyingEntry]);

        if (isVisiblyInline) {
          editorRef?.current?.insertInlineImage?.(
            {
              attachmentId: localId,
              contentId: "",
              filename,
              alt: defaultAltTextFromFilename(filename),
              width: null,
              height: null,
              naturalWidth: null,
              naturalHeight: null,
              sizePreset: "large",
              status: "loading",
              progress: 0,
            },
            options?.insertPos ?? null,
          );
        }

        try {
          const base64 = await readFileAsBase64(file);
          if (!mountedRef.current) return;
          if (cancelledLocalIdsRef.current.has(localId)) {
            cancelledLocalIdsRef.current.delete(localId);
            setEntries((prev) => prev.filter((e) => e.localId !== localId));
            if (isVisiblyInline) {
              editorRef?.current?.removeInlineImage?.(localId);
            }
            continue;
          }
          const result = await api.addDraftAttachmentFromBytes({
            request_id: requestId,
            account_id: accountIdRef.current,
            draft_id: draftIdRef.current,
            file_name: filename,
            mime_type: mimeType,
            data_base64: base64,
            requested_inline: wantsInline,
            alt_text: wantsInline ? defaultAltTextFromFilename(filename) : null,
          });
          applyAddResult(localId, isVisiblyInline, result, {
            sourceFile: file,
          });
        } catch (err) {
          if (!mountedRef.current) return;
          const errMessage =
            err instanceof Error && err.message.trim()
              ? err.message.trim()
              : "Couldn't read file";
          const isStorage = /storage|disk|sqlite|write/i.test(errMessage);
          const code: DraftAttachmentErrorCode = isStorage
            ? "storage_write_failed"
            : "unreadable_file";
          applyAddResult(
            localId,
            isVisiblyInline,
            {
              ok: false,
              item: null,
              preview_data_url: null,
              converted_to_attachment: false,
              error_code: code,
              error_message: formatAttachmentErrorLabel(code),
              file_name: filename,
              source_path: null,
              size: file.size ?? 0,
              encoded_size: estimatePartEncodedBytes(file.size ?? 0),
            },
            { sourceFile: file },
          );
        }
      }
    },
    [api, applyAddResult, countActiveItems, editorRef, showToast],
  );

  const addPaths = useCallback(
    async (
      paths: string[],
      options?: { requestedInline?: boolean; insertPos?: number | null },
    ) => {
      if (!paths.length) return;
      const remainingSlots = Math.max(0, MAX_ATTACHMENT_COUNT - countActiveItems());
      if (remainingSlots <= 0) {
        showToast(TOAST_TOO_MANY_ITEMS);
        return;
      }
      let accepted = paths;
      if (paths.length > remainingSlots) {
        accepted = paths.slice(0, remainingSlots);
        showToast(TOAST_TOO_MANY_ITEMS);
      }

      const requestedInline = Boolean(options?.requestedInline);

      for (const path of accepted) {
        const filename = extractBasename(path) || "file";
        const mimeType = inferMimeTypeFromFilename(filename);
        const localId = nextClientId("att");
        const requestId = nextClientId("req");
        const isVisiblyInline =
          requestedInline && !isUnsupportedInlineImage(filename, mimeType);

        const copyingEntry: DraftAttachmentEntry = {
          localId,
          requestId,
          filename,
          mimeType,
          sizeBytes: 0,
          encodedSizeBytes: 0,
          inline: isVisiblyInline,
          isImage: isRasterImageFile(filename, mimeType),
          status: "copying",
          progress: 0,
          sourcePath: path,
        };
        setEntries((prev) => [...prev, copyingEntry]);

        if (isVisiblyInline) {
          editorRef?.current?.insertInlineImage?.(
            {
              attachmentId: localId,
              contentId: "",
              filename,
              alt: defaultAltTextFromFilename(filename),
              width: null,
              height: null,
              naturalWidth: null,
              naturalHeight: null,
              sizePreset: "large",
              status: "loading",
              progress: 0,
            },
            options?.insertPos ?? null,
          );
        }

        try {
          const result = await api.addDraftAttachmentFromPath({
            request_id: requestId,
            account_id: accountIdRef.current,
            draft_id: draftIdRef.current,
            path,
            requested_inline: requestedInline,
          });
          applyAddResult(localId, isVisiblyInline, result, {
            sourcePath: path,
          });
        } catch {
          applyAddResult(
            localId,
            isVisiblyInline,
            {
              ok: false,
              item: null,
              preview_data_url: null,
              converted_to_attachment: false,
              error_code: "unreadable_file",
              error_message: "Couldn't read file",
              file_name: filename,
              source_path: path,
              size: 0,
              encoded_size: 0,
            },
            { sourcePath: path },
          );
        }
      }
    },
    [api, applyAddResult, countActiveItems, editorRef, showToast],
  );

  const pickWithNativePicker = useCallback(
    async (imagesOnly: boolean): Promise<boolean> => {
      if (demoMode || !hasTauriRuntime()) return false;
      try {
        const paths = await api.pickDraftAttachments(imagesOnly);
        if (paths && paths.length > 0) {
          await addPaths(paths, { requestedInline: imagesOnly });
        }
        return true;
      } catch {
        return false;
      }
    },
    [api, addPaths, demoMode],
  );

  const cancelItem = useCallback(
    async (localId: string) => {
      const target = entriesRef.current.find((e) => e.localId === localId);
      if (!target) return;
      cancelledLocalIdsRef.current.add(localId);
      setEntries((prev) => prev.filter((e) => e.localId !== localId));
      if (target.inline) {
        if (target.forwardSource?.originalCid) {
          const origCid = target.forwardSource.originalCid;
          setForwardInlineImageStates((prev) => {
            const next = { ...prev };
            delete next[origCid];
            return next;
          });
          onForwardCidRemovedRef.current?.(origCid);
        } else {
          editorRef?.current?.removeInlineImage?.(target.id ?? localId);
        }
      }
      if (target.requestId) {
        await api.cancelDraftAttachment(target.requestId).catch(() => {});
      }
      setLiveStatus(`Cancelled adding ${target.filename}`);
    },
    [api, editorRef],
  );

  const removeItem = useCallback(
    async (localId: string) => {
      const target = entriesRef.current.find(
        (e) => e.localId === localId || e.id === localId,
      );
      if (!target) return;
      if (target.status === "copying") {
        await cancelItem(target.localId);
        return;
      }
      setEntries((prev) => prev.filter((e) => e.localId !== target.localId));
      if (target.id) {
        revokeUrlForAttachment(target.id);
        await api
          .removeDraftAttachment(
            accountIdRef.current,
            draftIdRef.current,
            target.id,
          )
          .catch(() => {});
      }
      if (target.inline) {
        if (target.forwardSource?.originalCid) {
          const origCid = target.forwardSource.originalCid;
          setForwardInlineImageStates((prev) => {
            const next = { ...prev };
            delete next[origCid];
            return next;
          });
          onForwardCidRemovedRef.current?.(origCid);
        } else {
          editorRef?.current?.removeInlineImage?.(target.id ?? target.localId);
        }
      }
      if (activeLightbox?.localId === target.localId) {
        setActiveLightbox(null);
      }
      setLiveStatus(`Removed ${target.filename}`);
    },
    [activeLightbox?.localId, api, cancelItem, editorRef, revokeUrlForAttachment],
  );

  const removeByAttachmentId = useCallback(
    (attachmentId: string) => {
      const target = entriesRef.current.find(
        (e) => e.id === attachmentId || e.localId === attachmentId,
      );
      if (!target) return;
      setEntries((prev) => prev.filter((e) => e.localId !== target.localId));
      if (target.id) {
        revokeUrlForAttachment(target.id);
        void api
          .removeDraftAttachment(
            accountIdRef.current,
            draftIdRef.current,
            target.id,
          )
          .catch(() => {});
      } else if (target.requestId) {
        cancelledLocalIdsRef.current.add(target.localId);
        void api.cancelDraftAttachment(target.requestId).catch(() => {});
      }
    },
    [api, revokeUrlForAttachment],
  );

  // AC 49 / AC 92: Reconcile ready body inline images when range-deleted or cut in TipTap.
  // Never prunes copying/error items or forwarded-block inline images (which live in quotedForward).
  const syncInlineImageIds = useCallback(
    (liveIds: string[]) => {
      const liveSet = new Set(liveIds);
      const stale = entriesRef.current.filter(
        (e) =>
          e.inline &&
          e.status === "ready" &&
          !e.forwardSource?.originalCid &&
          Boolean(e.id) &&
          !liveSet.has(e.id!) &&
          !liveSet.has(e.localId),
      );
      if (stale.length === 0) return;
      const staleLocalIds = new Set(stale.map((e) => e.localId));
      setEntries((prev) => prev.filter((e) => !staleLocalIds.has(e.localId)));
      for (const entry of stale) {
        if (entry.id) {
          revokeUrlForAttachment(entry.id);
          void api
            .removeDraftAttachment(
              accountIdRef.current,
              draftIdRef.current,
              entry.id,
            )
            .catch(() => {});
        }
      }
    },
    [api, revokeUrlForAttachment],
  );

  const retryItem = useCallback(
    async (localId: string) => {
      const target = entriesRef.current.find(
        (e) => e.localId === localId || e.id === localId,
      );
      if (!target || target.status !== "error") return;

      const requestId = nextClientId("req");
      setEntries((prev) =>
        prev.map((e) =>
          e.localId === target.localId
            ? {
                ...e,
                requestId,
                status: "copying",
                progress: 0,
                errorCode: undefined,
                errorMessage: undefined,
              }
            : e,
        ),
      );

      if (target.inline && !target.forwardSource?.originalCid) {
        editorRef?.current?.updateInlineImage?.(target.localId, {
          status: "loading",
          progress: 0,
          errorMessage: null,
        });
      }

      if (target.forwardSource?.originalCid) {
        const origCid = target.forwardSource.originalCid;
        setForwardInlineImageStates((prev) => ({
          ...prev,
          [origCid]: { status: "loading" },
        }));
        try {
          const res = await api.importMessageInlineImageToDraft({
            request_id: requestId,
            account_id: accountIdRef.current,
            draft_id: draftIdRef.current,
            thread_id: target.forwardSource.threadId,
            message_id: target.forwardSource.messageId,
            original_content_id: origCid,
            alt_text: target.altText ?? null,
          });
          applyAddResult(target.localId, true, res, {
            forwardSource: target.forwardSource,
            isAutoCarriedForward: target.isAutoCarriedForward,
          });
        } catch {
          applyAddResult(
            target.localId,
            true,
            {
              ok: false,
              item: null,
              preview_data_url: null,
              converted_to_attachment: false,
              error_code: "download_failed",
              error_message: "Couldn't load image",
              file_name: target.filename,
              source_path: null,
              size: null,
              encoded_size: null,
            },
            {
              forwardSource: target.forwardSource,
              isAutoCarriedForward: target.isAutoCarriedForward,
            },
          );
        }
        return;
      }

      if (target.forwardSource?.partId) {
        try {
          const res = await api.importMessageAttachmentToDraft({
            request_id: requestId,
            account_id: accountIdRef.current,
            draft_id: draftIdRef.current,
            thread_id: target.forwardSource.threadId,
            message_id: target.forwardSource.messageId,
            part_id: target.forwardSource.partId,
            file_name: target.filename,
            mime_type: target.mimeType,
          });
          applyAddResult(target.localId, false, res, {
            forwardSource: target.forwardSource,
            isAutoCarriedForward: target.isAutoCarriedForward,
          });
        } catch {
          applyAddResult(
            target.localId,
            false,
            {
              ok: false,
              item: null,
              preview_data_url: null,
              converted_to_attachment: false,
              error_code: "download_failed",
              error_message: "Couldn't download",
              file_name: target.filename,
              source_path: null,
              size: target.sizeBytes,
              encoded_size: target.encodedSizeBytes,
            },
            {
              forwardSource: target.forwardSource,
              isAutoCarriedForward: target.isAutoCarriedForward,
            },
          );
        }
        return;
      }

      if (target.sourcePath) {
        try {
          const res = await api.addDraftAttachmentFromPath({
            request_id: requestId,
            account_id: accountIdRef.current,
            draft_id: draftIdRef.current,
            path: target.sourcePath,
            requested_inline: target.inline,
          });
          applyAddResult(target.localId, target.inline, res, {
            sourcePath: target.sourcePath,
          });
        } catch {
          applyAddResult(
            target.localId,
            target.inline,
            {
              ok: false,
              item: null,
              preview_data_url: null,
              converted_to_attachment: false,
              error_code: "unreadable_file",
              error_message: "Couldn't read file",
              file_name: target.filename,
              source_path: target.sourcePath,
              size: target.sizeBytes,
              encoded_size: target.encodedSizeBytes,
            },
            { sourcePath: target.sourcePath },
          );
        }
        return;
      }

      if (target.sourceFile) {
        try {
          const base64 = await readFileAsBase64(target.sourceFile);
          const res = await api.addDraftAttachmentFromBytes({
            request_id: requestId,
            account_id: accountIdRef.current,
            draft_id: draftIdRef.current,
            file_name: target.filename,
            mime_type: target.mimeType,
            data_base64: base64,
            requested_inline: target.inline,
            alt_text: target.inline
              ? (target.altText ?? defaultAltTextFromFilename(target.filename))
              : null,
          });
          applyAddResult(target.localId, target.inline, res, {
            sourceFile: target.sourceFile,
          });
        } catch {
          applyAddResult(
            target.localId,
            target.inline,
            {
              ok: false,
              item: null,
              preview_data_url: null,
              converted_to_attachment: false,
              error_code: "unreadable_file",
              error_message: "Couldn't read file",
              file_name: target.filename,
              source_path: null,
              size: target.sizeBytes,
              encoded_size: target.encodedSizeBytes,
            },
            { sourceFile: target.sourceFile },
          );
        }
      }
    },
    [api, applyAddResult, editorRef],
  );

  // AC 94: Convert ready image chip -> inline image at caret (bytes & 25 MB total unchanged).
  const convertChipToInline = useCallback(
    async (localId: string) => {
      const target = entriesRef.current.find(
        (e) => e.localId === localId && e.status === "ready" && !e.inline,
      );
      if (!target || !target.id) return;
      if (
        !target.isImage ||
        isUnsupportedInlineImage(target.filename, target.mimeType)
      ) {
        showToast(TOAST_UNSUPPORTED_INLINE_IMAGE);
        return;
      }
      try {
        const updated = await api.updateDraftAttachment({
          account_id: accountIdRef.current,
          draft_id: draftIdRef.current,
          attachment_id: target.id,
          is_inline: true,
          alt_text: target.altText ?? defaultAltTextFromFilename(target.filename),
        });
        if (!mountedRef.current) return;
        const nextEntry = itemToReadyEntry(target.localId, updated, {
          thumbnailUrl: target.thumbnailUrl,
          sourcePath: target.sourcePath,
          sourceFile: target.sourceFile,
          forwardSource: target.forwardSource,
          isAutoCarriedForward: target.isAutoCarriedForward,
        });
        setEntries((prev) =>
          prev.map((e) => (e.localId === target.localId ? nextEntry : e)),
        );
        editorRef?.current?.insertInlineImage?.({
          attachmentId: updated.id,
          contentId: updated.content_id ?? `img-${updated.id}@hearth.local`,
          filename: updated.file_name,
          alt: updated.alt_text ?? defaultAltTextFromFilename(updated.file_name),
          width: nextEntry.displayWidth ?? null,
          height: nextEntry.displayHeight ?? null,
          naturalWidth: nextEntry.naturalWidth ?? null,
          naturalHeight: nextEntry.naturalHeight ?? null,
          sizePreset: nextEntry.useOriginalSize ? "original" : "large",
          status: "ready",
          progress: null,
          wasDownscaled: nextEntry.wasDownscaled,
        });
        setLiveStatus(`Moved ${target.filename} into message body`);
      } catch {
        showToast(TOAST_UNSUPPORTED_INLINE_IMAGE);
      }
    },
    [api, editorRef, showToast],
  );

  // AC 94: Convert inline image -> attachment chip (bytes & 25 MB total unchanged).
  const convertInlineToChip = useCallback(
    async (attachmentId: string) => {
      const target = entriesRef.current.find(
        (e) =>
          (e.id === attachmentId || e.localId === attachmentId) &&
          e.status === "ready" &&
          e.inline,
      );
      if (!target || !target.id) return;
      try {
        const updated = await api.updateDraftAttachment({
          account_id: accountIdRef.current,
          draft_id: draftIdRef.current,
          attachment_id: target.id,
          is_inline: false,
        });
        if (!mountedRef.current) return;
        const nextEntry = itemToReadyEntry(target.localId, updated, {
          thumbnailUrl: target.thumbnailUrl,
          sourcePath: target.sourcePath,
          sourceFile: target.sourceFile,
          forwardSource: target.forwardSource,
          isAutoCarriedForward: target.isAutoCarriedForward,
        });
        setEntries((prev) =>
          prev.map((e) => (e.localId === target.localId ? nextEntry : e)),
        );
        setLiveStatus(`Moved ${target.filename} to attachments`);
      } catch {
        // Ignore if attachment was already removed.
      }
    },
    [api],
  );

  const requestOriginalInlineImage = useCallback(
    async (
      attachmentId: string,
    ): Promise<{
      naturalWidth: number;
      naturalHeight: number;
      sizeBytes: number;
      encodedSizeBytes: number;
    } | null> => {
      const target = entriesRef.current.find(
        (e) => e.id === attachmentId || e.localId === attachmentId,
      );
      if (!target || !target.id) return null;
      try {
        const updated = await api.updateDraftAttachment({
          account_id: accountIdRef.current,
          draft_id: draftIdRef.current,
          attachment_id: target.id,
          use_original_size: true,
        });
        if (!mountedRef.current) return null;
        revokeUrlForAttachment(target.id);
        const nextEntry = itemToReadyEntry(target.localId, updated, {
          thumbnailUrl: null,
          sourcePath: target.sourcePath,
          sourceFile: target.sourceFile,
          forwardSource: target.forwardSource,
          isAutoCarriedForward: target.isAutoCarriedForward,
        });
        setEntries((prev) =>
          prev.map((e) => (e.localId === target.localId ? nextEntry : e)),
        );
        return {
          naturalWidth: nextEntry.naturalWidth ?? updated.original_width ?? updated.width ?? 1,
          naturalHeight: nextEntry.naturalHeight ?? updated.original_height ?? updated.height ?? 1,
          sizeBytes: updated.size,
          encodedSizeBytes: updated.encoded_size,
        };
      } catch {
        return null;
      }
    },
    [api, revokeUrlForAttachment],
  );

  const resolveInlineImageUrl = useCallback(
    async (attachmentId: string): Promise<string | null> => {
      const cached = objectUrlCacheRef.current.get(attachmentId);
      if (cached) return cached.url;
      const previewData = previewDataUrlCacheRef.current.get(attachmentId);
      if (previewData) {
        const converted = dataUrlToBlobUrl(previewData);
        objectUrlCacheRef.current.set(attachmentId, converted);
        return converted.url;
      }
      try {
        const dataUrl = await api.getDraftAttachmentDataUrl(
          accountIdRef.current,
          attachmentId,
        );
        if (!mountedRef.current) return null;
        previewDataUrlCacheRef.current.set(attachmentId, dataUrl);
        const converted = dataUrlToBlobUrl(dataUrl);
        objectUrlCacheRef.current.set(attachmentId, converted);
        return converted.url;
      } catch {
        return null;
      }
    },
    [api],
  );

  const openPreview = useCallback(
    async (localId: string, openNativeOverride?: boolean) => {
      const target = entriesRef.current.find(
        (e) => e.localId === localId && e.status === "ready",
      );
      if (!target || !target.id) return;
      const openNative =
        openNativeOverride ??
        !isPreviewableInLightbox(target.filename, target.mimeType);
      if (openNative && activeLightbox?.attachmentId === target.id) {
        setLightboxQuickLookPending(true);
        setLightboxQuickLookFeedback(false);
      }
      try {
        const result = await api.previewDraftAttachment(
          accountIdRef.current,
          target.id,
          openNative,
        );
        if (!mountedRef.current) return;
        if (result.mode === "inline") {
          setActiveLightbox({
            localId: target.localId,
            attachmentId: target.id,
            result,
          });
          setLightboxQuickLookFeedback(false);
          setLiveStatus(`Previewing ${result.filename}`);
        } else {
          if (activeLightbox?.attachmentId === target.id) {
            setLightboxQuickLookFeedback(true);
            if (quickLookTimerRef.current !== null) {
              clearTimeout(quickLookTimerRef.current);
            }
            quickLookTimerRef.current = setTimeout(() => {
              quickLookTimerRef.current = null;
              if (mountedRef.current) setLightboxQuickLookFeedback(false);
            }, 3500);
          }
          setLiveStatus(`Opened ${result.filename} in system viewer`);
        }
      } catch {
        setLiveStatus(`Couldn't preview ${target.filename}`);
      } finally {
        if (mountedRef.current) {
          setLightboxQuickLookPending(false);
        }
      }
    },
    [activeLightbox?.attachmentId, api],
  );

  const closeLightbox = useCallback(() => {
    setActiveLightbox(null);
    setLightboxQuickLookPending(false);
    setLightboxQuickLookFeedback(false);
  }, []);

  // AC 50 & AC 93: Forward hydration with inline CID deduplication.
  const hydrateForwardAttachments = useCallback(
    async (message: Message) => {
      if (!message) return;
      const cids = message.body_html
        ? extractCidReferences(message.body_html)
        : [];
      const referencedCidSet = new Set(
        cids.map((cid) => normalizeCid(cid).toLowerCase()),
      );

      let parts: Array<{
        part_id: string;
        filename: string;
        size?: number | null;
        mime_type?: string | null;
        content_id?: string | null;
      }> = [];

      if (message.has_attachments && api.listMessageAttachments) {
        try {
          parts = await api.listMessageAttachments(message.thread_id, message.id);
        } catch {
          parts = [];
        }
      }
      if (!mountedRef.current) return;

      // Deduplicate: any part whose normalized Content-ID matches a cid: in body_html
      // is hydrated ONLY once inline (never duplicated as a chip).
      const regularParts = parts.filter((part) => {
        if (!part.content_id) return true;
        const norm = normalizeCid(part.content_id).toLowerCase();
        return !referencedCidSet.has(norm);
      });

      const availableSlots = Math.max(
        0,
        MAX_ATTACHMENT_COUNT - countActiveItems(),
      );
      let usedSlots = 0;

      // 1. Download original regular attachments as removable chips.
      for (const part of regularParts) {
        if (usedSlots >= availableSlots) {
          showToast(TOAST_TOO_MANY_ITEMS);
          break;
        }
        usedSlots += 1;
        const localId = nextClientId("fwd-att");
        const requestId = nextClientId("req");
        const filename = part.filename || "attachment";
        const mimeType = part.mime_type || inferMimeTypeFromFilename(filename);
        const forwardSource = {
          threadId: message.thread_id,
          messageId: message.id,
          partId: part.part_id,
        };
        const copyingEntry: DraftAttachmentEntry = {
          localId,
          requestId,
          filename,
          mimeType,
          sizeBytes: part.size ?? 0,
          encodedSizeBytes: estimatePartEncodedBytes(part.size ?? 0),
          inline: false,
          isImage: isRasterImageFile(filename, mimeType),
          status: "copying",
          progress: 0,
          forwardSource,
          isAutoCarriedForward: true,
        };
        setEntries((prev) => [...prev, copyingEntry]);

        void api
          .importMessageAttachmentToDraft({
            request_id: requestId,
            account_id: accountIdRef.current,
            draft_id: draftIdRef.current,
            thread_id: message.thread_id,
            message_id: message.id,
            part_id: part.part_id,
            file_name: filename,
            mime_type: mimeType,
          })
          .then((res) => {
            applyAddResult(localId, false, res, {
              forwardSource,
              isAutoCarriedForward: true,
            });
          })
          .catch(() => {
            applyAddResult(
              localId,
              false,
              {
                ok: false,
                item: null,
                preview_data_url: null,
                converted_to_attachment: false,
                error_code: "download_failed",
                error_message: "Couldn't download",
                file_name: filename,
                source_path: null,
                size: part.size ?? 0,
                encoded_size: estimatePartEncodedBytes(part.size ?? 0),
              },
              { forwardSource, isAutoCarriedForward: true },
            );
          });
      }

      // 2. Download original cid: inline images into forwarded body.
      for (const cid of cids) {
        if (usedSlots >= availableSlots) {
          showToast(TOAST_TOO_MANY_ITEMS);
          break;
        }
        usedSlots += 1;
        const localId = nextClientId("fwd-cid");
        const requestId = nextClientId("req");
        const forwardSource = {
          threadId: message.thread_id,
          messageId: message.id,
          originalCid: cid,
        };
        const copyingEntry: DraftAttachmentEntry = {
          localId,
          requestId,
          filename: `${cid}.png`,
          mimeType: "image/png",
          sizeBytes: 0,
          encodedSizeBytes: 0,
          inline: true,
          isImage: true,
          status: "copying",
          progress: 0,
          forwardSource,
          isAutoCarriedForward: true,
        };
        setEntries((prev) => [...prev, copyingEntry]);
        setForwardInlineImageStates((prev) => ({
          ...prev,
          [cid]: { status: "loading" },
        }));

        void api
          .importMessageInlineImageToDraft({
            request_id: requestId,
            account_id: accountIdRef.current,
            draft_id: draftIdRef.current,
            thread_id: message.thread_id,
            message_id: message.id,
            original_content_id: cid,
            alt_text: null,
          })
          .then((res) => {
            applyAddResult(localId, true, res, {
              forwardSource,
              isAutoCarriedForward: true,
            });
          })
          .catch(() => {
            applyAddResult(
              localId,
              true,
              {
                ok: false,
                item: null,
                preview_data_url: null,
                converted_to_attachment: false,
                error_code: "download_failed",
                error_message: "Couldn't load image",
                file_name: `${cid}.png`,
                source_path: null,
                size: 0,
                encoded_size: 0,
              },
              { forwardSource, isAutoCarriedForward: true },
            );
          });
      }
    },
    [api, applyAddResult, countActiveItems, showToast],
  );

  const retryForwardInlineImage = useCallback(
    (originalCid: string) => {
      const target = entriesRef.current.find(
        (e) => e.forwardSource?.originalCid === originalCid,
      );
      if (target) {
        void retryItem(target.localId);
      }
    },
    [retryItem],
  );

  const removeForwardInlineImage = useCallback(
    (originalCid: string) => {
      const target = entriesRef.current.find(
        (e) => e.forwardSource?.originalCid === originalCid,
      );
      if (target) {
        void removeItem(target.localId);
      } else {
        setForwardInlineImageStates((prev) => {
          const next = { ...prev };
          delete next[originalCid];
          return next;
        });
        onForwardCidRemovedRef.current?.(originalCid);
      }
    },
    [removeItem],
  );

  // AC 51: Switching forward -> reply/replyAll drops auto-carried forward items while keeping user files.
  const dropAutoCarriedForwardAttachments = useCallback(() => {
    const autoCarried = entriesRef.current.filter((e) => e.isAutoCarriedForward);
    if (autoCarried.length === 0) {
      setForwardInlineImageStates({});
      return;
    }
    const autoIds = new Set(autoCarried.map((e) => e.localId));
    setEntries((prev) => prev.filter((e) => !autoIds.has(e.localId)));
    setForwardInlineImageStates({});
    for (const entry of autoCarried) {
      if (entry.status === "copying" && entry.requestId) {
        cancelledLocalIdsRef.current.add(entry.localId);
        void api.cancelDraftAttachment(entry.requestId).catch(() => {});
      }
      if (entry.id) {
        revokeUrlForAttachment(entry.id);
        void api
          .removeDraftAttachment(
            accountIdRef.current,
            draftIdRef.current,
            entry.id,
          )
          .catch(() => {});
      }
    }
  }, [api, revokeUrlForAttachment]);

  const restoreFromDraftMeta = useCallback(
    (metas: DraftAttachmentMeta[] | undefined, restoreAccountId?: string) => {
      const validMetas = Array.isArray(metas) ? metas : [];
      const restored = validMetas.map(metaToReadyEntry);
      setEntries(restored);

      // Hydrate forward inline image state map if any restored inline items came from forward.
      const fwdStates: Record<string, ForwardInlineImageState> = {};
      for (const entry of restored) {
        if (entry.inline && entry.forwardSource?.originalCid && entry.id) {
          fwdStates[entry.forwardSource.originalCid] = {
            status: "ready",
            attachmentId: entry.id,
          };
        }
      }
      setForwardInlineImageStates(fwdStates);

      const imageIds = restored
        .filter((e) => e.isImage && e.id)
        .map((e) => e.id as string);
      if (imageIds.length === 0) return;

      const acct = restoreAccountId || accountIdRef.current;
      void api
        .getDraftAttachmentDataUrlsBatch(acct, imageIds)
        .then((urlMap) => {
          if (!mountedRef.current || !urlMap) return;
          const resolvedThumbnails = new Map<string, string>();
          for (const [id, dataUrl] of Object.entries(urlMap)) {
            if (!dataUrl) continue;
            previewDataUrlCacheRef.current.set(id, dataUrl);
            const converted = dataUrlToBlobUrl(dataUrl);
            objectUrlCacheRef.current.set(id, converted);
            resolvedThumbnails.set(id, converted.url);
          }
          if (resolvedThumbnails.size === 0) return;
          setEntries((prev) =>
            prev.map((e) =>
              e.id && resolvedThumbnails.has(e.id)
                ? { ...e, thumbnailUrl: resolvedThumbnails.get(e.id) ?? null }
                : e,
            ),
          );
          setForwardInlineImageStates((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const [cid, state] of Object.entries(next)) {
              if (state.attachmentId && resolvedThumbnails.has(state.attachmentId)) {
                next[cid] = {
                  ...state,
                  url: resolvedThumbnails.get(state.attachmentId),
                };
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        })
        .catch(() => {});
    },
    [api],
  );

  const migrateAccount = useCallback(
    async (
      sourceAccountId: string,
      sourceDraftId: string,
      targetAccountId: string,
      targetDraftId: string,
    ) => {
      if (entriesRef.current.length === 0) return;
      try {
        await api.migrateDraftAttachmentsAccount(
          sourceAccountId,
          sourceDraftId,
          targetAccountId,
          targetDraftId,
        );
      } catch {
        // Non-fatal if there were no persisted SQLite rows yet.
      }
    },
    [api],
  );

  const clearLocalState = useCallback(
    (options?: { releaseRemote?: boolean }) => {
      const current = entriesRef.current;
      for (const entry of current) {
        if (entry.status === "copying" && entry.requestId) {
          cancelledLocalIdsRef.current.add(entry.localId);
          void api.cancelDraftAttachment(entry.requestId).catch(() => {});
        }
        if (entry.id) {
          revokeUrlForAttachment(entry.id);
        }
      }
      setEntries([]);
      setForwardInlineImageStates({});
      setActiveLightbox(null);
      if (options?.releaseRemote) {
        void api
          .releaseDraftAttachments(accountIdRef.current, draftIdRef.current)
          .catch(() => {});
      }
    },
    [api, revokeUrlForAttachment],
  );

  const notifyRemoteImageBlocked = useCallback(() => {
    showToast(TOAST_REMOTE_IMAGE_BLOCKED);
  }, [showToast]);

  const regularChips = useMemo(
    () => entries.filter((e) => !e.inline),
    [entries],
  );
  const inlineItems = useMemo(
    () => entries.filter((e) => e.inline),
    [entries],
  );

  const activeRegularCount = useMemo(
    () => regularChips.filter((e) => e.status !== "error" || e.errorCode === "over_limit").length,
    [regularChips],
  );
  const activeInlineCount = useMemo(
    () => inlineItems.filter((e) => e.status !== "error" || e.errorCode === "over_limit").length,
    [inlineItems],
  );

  const partsEncodedBytes = useMemo(
    () =>
      entries.reduce((sum, entry) => {
        if (entry.status === "error" && entry.errorCode !== "over_limit") {
          return sum;
        }
        return sum + Math.max(0, entry.encodedSizeBytes);
      }, 0),
    [entries],
  );

  const totalEncodedBytes = useMemo(
    () =>
      entries.length === 0
        ? 0
        : estimateMessageEncodedBytes({
            bodyText,
            bodyHtml,
            quotedForwardHtml,
            partsEncodedBytes,
          }),
    [entries.length, bodyText, bodyHtml, quotedForwardHtml, partsEncodedBytes],
  );

  const hasOverLimitChip = useMemo(
    () => entries.some((e) => e.errorCode === "over_limit"),
    [entries],
  );
  const isOverLimit =
    hasOverLimitChip || totalEncodedBytes > MAX_ENCODED_MESSAGE_BYTES;
  const isWarningLimit =
    !isOverLimit && totalEncodedBytes > SIZE_WARNING_THRESHOLD_BYTES;
  const showTotalLine =
    entries.length > 0 &&
    (totalEncodedBytes >= SIZE_DISPLAY_THRESHOLD_BYTES || isOverLimit);

  const hasCopying = useMemo(
    () => entries.some((e) => e.status === "copying"),
    [entries],
  );
  const hasErrors = useMemo(
    () => entries.some((e) => e.status === "error"),
    [entries],
  );
  const sendBlockedByAttachments = hasCopying || hasErrors || isOverLimit;

  const overLimitBannerText = useMemo(
    () =>
      isOverLimit
        ? formatOverLimitBanner({
            inlineCount: activeInlineCount,
            totalEncodedBytes,
          })
        : null,
    [isOverLimit, activeInlineCount, totalEncodedBytes],
  );

  const sendBlockedReason = useMemo(() => {
    if (overLimitBannerText) return overLimitBannerText;
    if (hasCopying) return "Wait for attachments to finish copying before sending.";
    if (hasErrors) return "Remove or retry failed attachments before sending.";
    return null;
  }, [overLimitBannerText, hasCopying, hasErrors]);

  // IndexedDB-safe metadata list (strictly ready items, zero bytes/URLs).
  const persistedMeta = useMemo<DraftAttachmentMeta[]>(
    () =>
      entries
        .filter((e) => e.status === "ready" && e.id)
        .map((e) =>
          sanitizeDraftAttachmentMeta({
            id: e.id!,
            filename: e.filename,
            mimeType: e.mimeType,
            sizeBytes: e.sizeBytes,
            encodedSizeBytes: e.encodedSizeBytes,
            inline: e.inline,
            isImage: e.isImage,
            contentId: e.contentId,
            displayWidth: e.displayWidth,
            displayHeight: e.displayHeight,
            naturalWidth: e.naturalWidth,
            naturalHeight: e.naturalHeight,
            originalWidth: e.originalWidth,
            originalHeight: e.originalHeight,
            originalSizeBytes: e.originalSizeBytes,
            useOriginalSize: e.useOriginalSize,
            wasDownscaled: e.wasDownscaled,
            altText: e.altText,
            forwardSource: e.forwardSource,
          }),
        ),
    [entries],
  );

  const sendAttachmentIds = useMemo(
    () =>
      entries
        .filter((e) => e.status === "ready" && Boolean(e.id))
        .map((e) => e.id as string),
    [entries],
  );

  return {
    entries,
    regularChips,
    inlineItems,
    activeRegularCount,
    activeInlineCount,
    totalEncodedBytes,
    isOverLimit,
    isWarningLimit,
    showTotalLine,
    overLimitBannerText,
    hasCopying,
    hasErrors,
    sendBlockedByAttachments,
    sendBlockedReason,
    persistedMeta,
    sendAttachmentIds,
    toastMessage,
    dismissToast,
    liveStatus,
    activeLightbox,
    lightboxQuickLookPending,
    lightboxQuickLookFeedback,
    forwardInlineImageStates,
    addFiles,
    addPaths,
    pickWithNativePicker,
    cancelItem,
    removeItem,
    removeByAttachmentId,
    syncInlineImageIds,
    retryItem,
    convertChipToInline,
    convertInlineToChip,
    requestOriginalInlineImage,
    resolveInlineImageUrl,
    openPreview,
    closeLightbox,
    hydrateForwardAttachments,
    retryForwardInlineImage,
    removeForwardInlineImage,
    dropAutoCarriedForwardAttachments,
    restoreFromDraftMeta,
    migrateAccount,
    clearLocalState,
    notifyRemoteImageBlocked,
  };
}

export { draftAttachmentItemToMeta };
