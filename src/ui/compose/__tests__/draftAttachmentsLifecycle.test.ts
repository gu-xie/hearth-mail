// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import type { Account, UndoQueuedSendResult } from "../../../contracts/types";
import {
  browserFallbackDraftAttachmentApi,
  getDemoDraftAttachmentStats,
  resetDemoDraftAttachments,
} from "../../../demoFallback";
import { DraftsView } from "../../inbox/DraftsView";
import {
  clearAccountLocalDrafts,
  listAllLiveDraftIds,
  listAllLocalDrafts,
  localDraftId,
  readLocalDraft,
  remapClonedDraftAttachments,
  resolveDraftConflict,
  restoreQueuedSendToLocalDraft,
  writeLocalDraft,
  type ComposeLocalDraft,
} from "../localDraftStore";
import {
  draftAttachmentItemToMeta,
  rewriteCidImagesToDraftAttrs,
  sanitizeDraftAttachmentMeta,
  type DraftAttachmentMeta,
} from "../attachmentTypes";

const TEST_ACCOUNTS: Account[] = [
  {
    id: "acc-life-1",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex",
    created_at: "2026-12-15T00:00:00Z",
    updated_at: "2026-12-15T00:00:00Z",
  },
];

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("Draft attachments IndexedDB metadata, DraftsView icon, and lifecycle", () => {
  beforeEach(async () => {
    resetDemoDraftAttachments();
    await clearAccountLocalDrafts("acc-life-1");
  });

  it("stores only metadata in IndexedDB (never bytes or data: URLs) and surfaces hasAttachments in DraftsView (AC 47, 55)", async () => {
    const id = localDraftId(false, "acc-life-1");
    const meta: DraftAttachmentMeta = sanitizeDraftAttachmentMeta({
      id: "att-meta-1",
      filename: "chart.png",
      mimeType: "image/png",
      sizeBytes: 42000,
      encodedSizeBytes: 58000,
      inline: true,
      isImage: true,
      contentId: "img-att-meta-1@hearth.local",
      displayWidth: 400,
      displayHeight: 225,
      naturalWidth: 800,
      naturalHeight: 450,
      altText: "chart",
    });

    const draft: ComposeLocalDraft = {
      accountId: "acc-life-1",
      toRaw: "sam@example.com",
      ccRaw: "",
      bccRaw: "",
      subject: "Q4 chart",
      bodyText: "Here is the chart [image: chart]",
      bodyHtml:
        '<p>Here is the chart <img data-hearth-attachment-id="att-meta-1" data-hearth-cid="img-att-meta-1@hearth.local" alt="chart" width="400" height="225"></p>',
      tone: "concise",
      instruction: "",
      updatedAt: Date.now(),
      attachments: [meta],
    };

    await writeLocalDraft(id, draft);

    const rawStored = await readLocalDraft<ComposeLocalDraft>(id);
    const serialized = JSON.stringify(rawStored);
    expect(serialized).not.toContain("data:image");
    expect(serialized).not.toContain("base64");
    expect(rawStored?.attachments).toHaveLength(1);

    const listed = await listAllLocalDrafts(["acc-life-1"], { demo: false });
    expect(listed).toHaveLength(1);
    expect(listed[0].hasAttachments).toBe(true);
    expect(listed[0].attachmentCount).toBe(1);

    const liveIds = await listAllLiveDraftIds();
    expect(liveIds).toContain(id);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        createElement(DraftsView, {
          drafts: listed,
          accounts: TEST_ACCOUNTS,
          onCompose: vi.fn(),
          onResumeDraft: vi.fn(),
          onDeleteDraft: vi.fn(),
          onResolveConflict: vi.fn(),
        }),
      );
    });

    expect(
      container.querySelector(".draft-row-attach"),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="draft-preview-attachments"]')
        ?.textContent,
    ).toContain("chart.png");
  });

  it("restores queued/rejected sends with attachments, rewrites cid: back to draft attributes, and preserves provider failure reason (AC 48, 54)", async () => {
    const undone: UndoQueuedSendResult = {
      id: "q-1",
      account_id: "acc-life-1",
      draft_id: localDraftId(false, "acc-life-1"),
      kind: "new",
      request: {
        account_id: "acc-life-1",
        to: [{ email: "sam@example.com" }],
        cc: [],
        bcc: [],
        subject: "Photo deck",
        body_text: "Check this out [image: photo]",
        body_html:
          '<p>Check this out <img src="cid:img-att-99@hearth.local" alt="photo" width="400" height="300"></p>',
        attachment_ids: ["att-99", "att-100"],
        user_confirmed_send: true,
      },
      attachments: [
        {
          id: "att-99",
          draft_id: "draft-1",
          account_id: "acc-life-1",
          file_name: "photo.png",
          mime_type: "image/png",
          size: 120000,
          encoded_size: 165000,
          sha256: "a".repeat(64),
          is_inline: true,
          content_id: "img-att-99@hearth.local",
          display_width: 400,
          alt_text: "photo",
          width: 800,
          height: 600,
          use_original_size: false,
          is_image: true,
          created_at: "2026-12-15T20:00:00Z",
        },
        {
          id: "att-100",
          draft_id: "draft-1",
          account_id: "acc-life-1",
          file_name: "slides.pdf",
          mime_type: "application/pdf",
          size: 500000,
          encoded_size: 680000,
          sha256: "b".repeat(64),
          is_inline: false,
          use_original_size: false,
          is_image: false,
          created_at: "2026-12-15T20:00:00Z",
        },
      ],
      last_error: "552 Message size exceeds fixed maximum message size",
    };

    const restored = await restoreQueuedSendToLocalDraft(undone, {
      demo: false,
    });

    expect(restored.composeDraft.attachments).toHaveLength(2);
    expect(restored.composeDraft.sendFailureNotice).toBe(
      "552 Message size exceeds fixed maximum message size",
    );
    expect(restored.composeDraft.bodyHtml).toContain(
      'data-hearth-attachment-id="att-99"',
    );
    expect(restored.composeDraft.bodyHtml).toContain(
      'data-hearth-cid="img-att-99@hearth.local"',
    );
    expect(restored.composeDraft.bodyHtml).not.toContain('src="cid:');

    // Direct helper check as well.
    const rewritten = rewriteCidImagesToDraftAttrs(
      '<p><img src="cid:img-att-99@hearth.local"></p>',
      restored.composeDraft.attachments!,
    );
    expect(rewritten).toContain('data-hearth-attachment-id="att-99"');
    expect(rewritten).not.toContain("src=");
  });

  it("deduplicates identical blobs per account, clones refs on Keep both, and frees blobs on release/sweep (AC 49)", async () => {
    const payload = btoa("identical-file-bytes-for-dedup-test");

    const r1 = await browserFallbackDraftAttachmentApi.addDraftAttachmentFromBytes({
      request_id: "req-1",
      account_id: "acc-life-1",
      draft_id: "draft-a",
      file_name: "spec.txt",
      mime_type: "text/plain",
      data_base64: payload,
      requested_inline: false,
    });
    const r2 = await browserFallbackDraftAttachmentApi.addDraftAttachmentFromBytes({
      request_id: "req-2",
      account_id: "acc-life-1",
      draft_id: "draft-b",
      file_name: "spec-copy.txt",
      mime_type: "text/plain",
      data_base64: payload,
      requested_inline: false,
    });

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    // Two draft attachment rows sharing 1 deduplicated blob!
    expect(getDemoDraftAttachmentStats()).toEqual({
      attachmentCount: 2,
      blobCount: 1,
    });

    // Clone draft-a -> draft-c increments ref count without duplicating blob.
    const cloned = await browserFallbackDraftAttachmentApi.cloneDraftAttachments(
      "acc-life-1",
      "draft-a",
      "draft-c",
    );
    expect(cloned).toHaveLength(1);
    expect(getDemoDraftAttachmentStats()).toEqual({
      attachmentCount: 3,
      blobCount: 1,
    });

    // Release draft-a and draft-b -> draft-c still pins the blob.
    await browserFallbackDraftAttachmentApi.releaseDraftAttachments(
      "acc-life-1",
      "draft-a",
    );
    await browserFallbackDraftAttachmentApi.releaseDraftAttachments(
      "acc-life-1",
      "draft-b",
    );
    expect(getDemoDraftAttachmentStats()).toEqual({
      attachmentCount: 1,
      blobCount: 1,
    });

    // Orphan sweep with graceSeconds=0 and empty liveDraftIds removes draft-c and prunes blob.
    const swept =
      await browserFallbackDraftAttachmentApi.sweepOrphanDraftAttachments([], 0);
    expect(swept).toBe(1);
    expect(getDemoDraftAttachmentStats()).toEqual({
      attachmentCount: 0,
      blobCount: 0,
    });
  });

  it("remaps cloned attachment IDs and inline data-hearth-attachment-id on conflict Keep both (AC 48, 49)", async () => {
    const origDraftId = localDraftId(false, "acc-life-1");
    const pngBase64 = btoa("\x89PNG\r\n\x1a\nfake-png-bytes");
    const pdfBase64 = btoa("%PDF-1.4 fake-pdf-bytes");

    const inlineRes =
      await browserFallbackDraftAttachmentApi.addDraftAttachmentFromBytes({
        request_id: "req-kb-1",
        account_id: "acc-life-1",
        draft_id: origDraftId,
        file_name: "chart.png",
        mime_type: "image/png",
        data_base64: pngBase64,
        requested_inline: true,
        alt_text: "chart",
      });
    const fileRes =
      await browserFallbackDraftAttachmentApi.addDraftAttachmentFromBytes({
        request_id: "req-kb-2",
        account_id: "acc-life-1",
        draft_id: origDraftId,
        file_name: "summary.pdf",
        mime_type: "application/pdf",
        data_base64: pdfBase64,
        requested_inline: false,
      });

    expect(inlineRes.ok && inlineRes.item).toBeTruthy();
    expect(fileRes.ok && fileRes.item).toBeTruthy();
    const origInline = inlineRes.item!;
    const origFile = fileRes.item!;
    const origMetas: DraftAttachmentMeta[] = [
      sanitizeDraftAttachmentMeta(draftAttachmentItemToMeta(origInline)),
      sanitizeDraftAttachmentMeta(draftAttachmentItemToMeta(origFile)),
    ];

    const origDraft: ComposeLocalDraft = {
      accountId: "acc-life-1",
      toRaw: "sam@example.com",
      ccRaw: "",
      bccRaw: "",
      subject: "Q4 Conflict",
      bodyText: "Here is the chart [image: chart]",
      bodyHtml: `<p>Here is the chart <img data-hearth-attachment-id="${origInline.id}" data-hearth-cid="${origInline.content_id}" alt="chart"></p>`,
      tone: "concise",
      instruction: "",
      updatedAt: Date.now(),
      attachments: origMetas,
      conflictSnapshot: {
        bodyText: "Remote version from another device [image: chart]",
        bodyHtml: `<p>Remote version <img data-hearth-attachment-id="${origInline.id}" data-hearth-cid="${origInline.content_id}" alt="chart"></p>`,
        updatedAt: Date.now(),
        sourceLabel: "Other window",
      },
    };
    await writeLocalDraft(origDraftId, origDraft);

    const resolved = await resolveDraftConflict(origDraftId, "keep_both");
    expect(resolved?.copyId).toBeTruthy();
    const copyId = resolved!.copyId!;

    const clonedItems =
      await browserFallbackDraftAttachmentApi.cloneDraftAttachments(
        "acc-life-1",
        origDraftId,
        copyId,
      );
    expect(clonedItems).toHaveLength(2);

    const remapped = await remapClonedDraftAttachments(
      copyId,
      origMetas,
      clonedItems,
    );
    expect(remapped).toBe(true);

    const copyDraft = await readLocalDraft<ComposeLocalDraft>(copyId);
    expect(copyDraft?.attachments).toHaveLength(2);

    const clonedInline = clonedItems.find((item) => item.is_inline)!;
    const clonedFile = clonedItems.find((item) => !item.is_inline)!;
    expect(clonedInline.id).not.toBe(origInline.id);
    expect(clonedFile.id).not.toBe(origFile.id);

    expect(copyDraft?.attachments?.map((a) => a.id).sort()).toEqual(
      [clonedInline.id, clonedFile.id].sort(),
    );
    expect(copyDraft?.bodyHtml).toContain(
      `data-hearth-attachment-id="${clonedInline.id}"`,
    );
    expect(copyDraft?.bodyHtml).not.toContain(
      `data-hearth-attachment-id="${origInline.id}"`,
    );

    // Releasing the original draft leaves the cloned copy's attachments & blobs intact.
    await browserFallbackDraftAttachmentApi.releaseDraftAttachments(
      "acc-life-1",
      origDraftId,
    );
    const remainingForCopy =
      await browserFallbackDraftAttachmentApi.listDraftAttachments(
        "acc-life-1",
        copyId,
      );
    expect(remainingForCopy).toHaveLength(2);
    expect(getDemoDraftAttachmentStats()).toEqual({
      attachmentCount: 2,
      blobCount: 2,
    });
  });
});
