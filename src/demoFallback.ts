import type {
  Account,
  AppConfig,
  AttachmentInfo,
  AttachmentSaveResult,
  DraftRequest,
  DraftResponse,
  FetchedThread,
  NetworkLogEntry,
  Operation,
  SendMessageRequest,
  SendResult,
  Thread,
} from "./contracts/types";
import { DEFAULT_SPLIT_CATEGORIES, type InboxApiAdapter } from "./ui/inbox";
import type { PreflightApi } from "./ui/onboarding";
import { DEFAULT_APP_CONFIG } from "./ui/settings";

const NOW_ISO = "2026-12-14T12:30:00Z";

export const BROWSER_DEMO_ACCOUNTS: Account[] = [
  {
    id: "acc-demo-personal",
    provider: "gmail",
    email: "alex.morgan@hearth-demo.example",
    display_name: "Alex Morgan (Personal)",
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
  },
  {
    id: "acc-demo-work",
    provider: "gmail",
    email: "alex@northstar-demo.example",
    display_name: "Alex Morgan (Work)",
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
  },
];

export const BROWSER_DEMO_THREADS: Thread[] = [
  {
    id: "thr-demo-1",
    account_id: "acc-demo-work",
    provider_thread_id: "p-demo-1",
    subject: "Q4 Architecture Review — Sync Latency Budget",
    snippet:
      "Can you confirm whether the 150ms SQLite target holds for multi-account sync?",
    participants: [
      { name: "Maya Lin", email: "maya.lin@northstar-demo.example" },
      { name: "Alex Morgan", email: "alex@northstar-demo.example" },
    ],
    category_id: "needs-reply",
    is_unread: true,
    is_starred: true,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T12:18:00Z",
    message_count: 2,
    label_ids: ["INBOX", "UNREAD", "STARRED"],
    ai_confidence: 0.93,
    ai_provider_id: "local",
    created_at: "2026-12-14T09:30:00Z",
    updated_at: "2026-12-14T12:18:00Z",
  },
  {
    id: "thr-demo-2",
    account_id: "acc-demo-work",
    provider_thread_id: "p-demo-2",
    subject: "Release Sign-Off: Mac Build v0.1.0 Checklist",
    snippet:
      "Notarization dry-run passed; only the final Dock icon asset verification remains.",
    participants: [
      { name: "Devon Park", email: "devon.park@northstar-demo.example" },
      { name: "Alex Morgan", email: "alex@northstar-demo.example" },
    ],
    category_id: "important",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T11:42:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD"],
    ai_confidence: 0.95,
    ai_provider_id: "local",
    created_at: "2026-12-14T11:42:00Z",
    updated_at: "2026-12-14T11:42:00Z",
  },
  {
    id: "thr-demo-3",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-3",
    subject: "Receipt: Cedar Ridge Roasters Order #4821",
    snippet: "Total charged: $28.50 — Single-origin beans shipped via Ground.",
    participants: [
      {
        name: "Cedar Ridge Billing",
        email: "billing@cedarridge-demo.example",
      },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "receipts",
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T10:30:00Z",
    message_count: 1,
    label_ids: ["INBOX"],
    ai_confidence: 0.98,
    ai_provider_id: "local",
    created_at: "2026-12-14T10:30:00Z",
    updated_at: "2026-12-14T10:30:00Z",
  },
  {
    id: "thr-demo-4",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-4",
    subject: "Local-First Weekly #112: Fast SQLite & Zero-Cloud AI",
    snippet:
      "This week: keeping user data on your Mac, deterministic ops queues, and clean keyboard triage.",
    participants: [
      {
        name: "Local-First Weekly",
        email: "digest@localfirst-demo.example",
      },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "newsletters",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T07:30:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD"],
    ai_confidence: 0.91,
    ai_provider_id: "local",
    created_at: "2026-12-14T07:30:00Z",
    updated_at: "2026-12-14T07:30:00Z",
  },
  {
    id: "thr-demo-5",
    account_id: "acc-demo-work",
    provider_thread_id: "p-demo-5",
    subject: "[CI] hearth-mail workspace suite passed (148 checks)",
    snippet:
      "All workspace unit and integration checks completed cleanly on macOS arm64.",
    participants: [
      { name: "Build Runner", email: "ci@northstar-demo.example" },
      { name: "Alex Morgan", email: "alex@northstar-demo.example" },
    ],
    category_id: "notifications",
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T05:30:00Z",
    message_count: 1,
    label_ids: ["INBOX"],
    ai_confidence: 0.96,
    ai_provider_id: "local",
    created_at: "2026-12-14T05:30:00Z",
    updated_at: "2026-12-14T05:30:00Z",
  },
  {
    id: "thr-demo-spam-1",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-spam-1",
    subject: "URGENT: Claim your $5,000 bonus voucher before midnight!",
    snippet:
      "You have been randomly selected for a limited-time cash reward — click immediately to verify your account.",
    participants: [
      { name: "Promo Rewards Center", email: "winner@free-prizes-demo.example" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "cat-spam",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T04:15:00Z",
    message_count: 1,
    label_ids: ["SPAM", "UNREAD"],
    ai_confidence: 0.99,
    ai_provider_id: "local",
    created_at: "2026-12-14T04:15:00Z",
    updated_at: "2026-12-14T04:15:00Z",
  },
];

const DEMO_BODY_BY_THREAD_ID: Record<string, { text?: string; html?: string | null }> = {
  "thr-demo-1": {
    text:
      "Can you confirm whether the 150ms SQLite target holds for multi-account sync?\n\nWe benchmarked 2 accounts with 12k cached threads on an M3 Air and saw p95 query times around 42ms, though WAL checkpointing spiked briefly during initial backfill. Let me know if we should lock the target for the Q4 review deck.",
  },
  "thr-demo-4": {
    text:
      "This week: keeping user data on your Mac, deterministic ops queues, and clean keyboard triage.",
    html:
      "<h2>Local-First Weekly #112</h2><p>This week: keeping user data on your Mac, deterministic ops queues, and clean keyboard triage.</p><ul><li><strong>Zero-Cloud AI:</strong> Run local classification on loopback or LAN with clear destination badges.</li><li><strong>Deterministic Undo:</strong> Optimistic UI backed by an atomic local operation queue.</li></ul><p>Read the full archive in your local workspace.</p>",
  },
  "thr-demo-spam-1": {
    text:
      "You have been randomly selected for a limited-time $5,000 bonus voucher. Reply with your details to claim.",
    html:
      "<p><strong>Congratulations!</strong> You have been selected for a limited-time bonus voucher.</p><img src=\"https://tracker.free-prizes-demo.example/pixel.png\" alt=\"Promo banner\" /><p>Click below to verify immediately.</p>",
  },
};

export const BROWSER_DEMO_FETCHED: Record<string, FetchedThread> =
  Object.fromEntries(
    BROWSER_DEMO_THREADS.map((thread) => {
      const rich = DEMO_BODY_BY_THREAD_ID[thread.id];
      const latestMessage = {
        id: `msg-${thread.id}`,
        thread_id: thread.id,
        account_id: thread.account_id,
        provider_message_id: `p-msg-${thread.id}`,
        from_addr: thread.participants[0] ?? {
          name: "Sender",
          email: "sender@hearth-demo.example",
        },
        to_addrs: thread.participants.slice(1),
        cc_addrs: [],
        bcc_addrs: [],
        subject: thread.subject,
        snippet: thread.snippet,
        body_text: rich?.text ?? thread.snippet,
        body_html: rich?.html ?? null,
        sent_at: thread.last_message_at,
        is_unread: thread.is_unread,
        is_draft: false,
        has_attachments: false,
        headers_json: null,
        label_ids: thread.label_ids,
        created_at: thread.created_at,
      };
      const messages =
        thread.id === "thr-demo-1"
          ? [
              {
                id: `msg-${thread.id}-0`,
                thread_id: thread.id,
                account_id: thread.account_id,
                provider_message_id: `p-msg-${thread.id}-0`,
                from_addr: thread.participants[1] ?? {
                  name: "Alex Morgan",
                  email: "alex@northstar-demo.example",
                },
                to_addrs: thread.participants.slice(0, 1),
                cc_addrs: [],
                bcc_addrs: [],
                subject: thread.subject,
                snippet: "Sharing the draft Q4 sync latency notes ahead of Thursday's architecture review.",
                body_text:
                  "Sharing the draft Q4 sync latency notes ahead of Thursday's architecture review. SQLite WAL mode plus batched upserts keeps cold inbox paint well under our budget.",
                body_html: null,
                sent_at: thread.created_at,
                is_unread: false,
                is_draft: false,
                has_attachments: false,
                headers_json: null,
                label_ids: ["INBOX"],
                created_at: thread.created_at,
              },
              latestMessage,
            ]
          : [latestMessage];
      return [
        thread.id,
        {
          thread,
          labels: [],
          messages,
        },
      ];
    }),
  );

export const BROWSER_DEMO_CATEGORIES = DEFAULT_SPLIT_CATEGORIES;

export const BROWSER_DEMO_CONFIG: AppConfig = DEFAULT_APP_CONFIG;

export const BROWSER_DEMO_NETWORK_LOG: NetworkLogEntry[] = [];

export function createBrowserFallbackInboxApi(): InboxApiAdapter {
  let seq = 0;
  return {
    enqueueOp: async (req) => {
      seq += 1;
      const now = new Date().toISOString();
      const op: Operation = {
        id: `browser-op-${seq}`,
        account_id: req.account_id,
        thread_id: req.thread_id,
        message_id: req.message_id ?? null,
        kind: req.kind,
        payload_json: req.payload_json ?? null,
        status: "pending",
        attempts: 0,
        max_attempts: 5,
        last_error: null,
        undo_of_op_id: null,
        available_at: now,
        created_at: now,
        updated_at: now,
      };
      return op;
    },
    undoOp: async (opId) => {
      const now = new Date().toISOString();
      return {
        id: opId,
        account_id: BROWSER_DEMO_ACCOUNTS[0].id,
        thread_id: BROWSER_DEMO_THREADS[0].id,
        message_id: null,
        kind: "unarchive",
        payload_json: null,
        status: "undone",
        attempts: 0,
        max_attempts: 5,
        last_error: null,
        undo_of_op_id: null,
        available_at: now,
        created_at: now,
        updated_at: now,
      };
    },
    getThread: async (threadId) => {
      const found = BROWSER_DEMO_FETCHED[threadId];
      if (!found) {
        throw new Error(`Thread '${threadId}' not found`);
      }
      return found;
    },
  };
}

export async function browserFallbackGenerateDraft(
  req: DraftRequest,
): Promise<DraftResponse> {
  const topic = (req.prompt.trim() || req.subject?.trim() || "your note").slice(0, 48);
  const typedPrefix = req.typed_prefix ?? "";
  let body: string;
  if (req.suggestion_kind === "continuation_ghost" || typedPrefix.length > 0) {
    if (typedPrefix.length === 0) {
      body = `Hi there, following up on "${topic}" — let me know when you have a moment to connect.`;
    } else if (/\s$/.test(typedPrefix)) {
      body = "let me know if that timing works on your end.";
    } else {
      body = " — let me know if that timing works on your end.";
    }
  } else {
    body =
      req.reply_mode === "forward"
        ? `Sharing "${topic}" below for visibility — let me know what you think.`
        : `Thanks for the note regarding "${topic}". Happy to confirm the details on our side — let me know if anything else is needed.`;
  }
  return {
    request_id: req.request_id,
    provider_id: "browser-demo",
    model: "demo-review-only",
    subject_suggestion: null,
    body_text: body,
    latency_ms: 12,
    leaves_device: false,
  };
}

export async function browserFallbackCancelDraftRequest(
  _requestId: string,
): Promise<void> {
  return;
}

export async function browserFallbackSendMessage(
  req: SendMessageRequest,
): Promise<SendResult> {
  if (req.user_confirmed_send !== true) {
    throw new Error(
      "sendMessage requires explicit user_confirmed_send === true",
    );
  }
  return {
    provider_message_id: `browser-sent-${Date.now()}`,
    provider_thread_id: req.thread_id ?? `browser-thr-${Date.now()}`,
    sent_at: new Date().toISOString(),
  };
}

export const DEMO_ATTACHMENT_UNAVAILABLE_MESSAGE =
  "Attachments are unavailable in demo mode.";

export async function browserFallbackListMessageAttachments(
  _threadId: string,
  _messageId: string,
): Promise<AttachmentInfo[]> {
  throw new Error(DEMO_ATTACHMENT_UNAVAILABLE_MESSAGE);
}

export async function browserFallbackSaveMessageAttachment(
  _threadId: string,
  _messageId: string,
  _partId: string,
  _requestId: string,
): Promise<AttachmentSaveResult> {
  throw new Error(DEMO_ATTACHMENT_UNAVAILABLE_MESSAGE);
}

export async function browserFallbackCancelAttachmentDownload(
  _requestId: string,
): Promise<void> {
  return;
}

export async function browserFallbackOpenAttachmentInProvider(
  _threadId: string,
  _messageId: string,
): Promise<void> {
  throw new Error(DEMO_ATTACHMENT_UNAVAILABLE_MESSAGE);
}

export const browserFallbackAttachmentApi = {
  listMessageAttachments: browserFallbackListMessageAttachments,
  saveMessageAttachment: browserFallbackSaveMessageAttachment,
  cancelAttachmentDownload: browserFallbackCancelAttachmentDownload,
  openAttachmentInProvider: browserFallbackOpenAttachmentInProvider,
};

/** Browser preview of the first-run pre-flight check, answered from the demo data. */
export const browserFallbackPreflightApi: PreflightApi = {
  listAccounts: async () => BROWSER_DEMO_ACCOUNTS,
  triggerSync: async (accountId) => ({
    threads_upserted: BROWSER_DEMO_THREADS.filter((t) => t.account_id === accountId).length,
  }),
  checkAccountConnection: async (accountId) => ({
    email: BROWSER_DEMO_ACCOUNTS.find((a) => a.id === accountId)?.email ?? null,
    latency_ms: 8,
  }),
  checkClassifierHealth: async (profileId) => ({
    status: "healthy",
    latency_ms: 12,
    message: `Demo profile '${profileId}' ready`,
  }),
};
