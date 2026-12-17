import type {
  Account,
  AccountDraftSyncOverride,
  AccountDraftSyncSetting,
  AccountTabSource,
  AddDraftAttachmentFromBytesRequest,
  AddDraftAttachmentFromPathRequest,
  AddDraftAttachmentResult,
  AppConfig,
  AttachmentInfo,
  AttachmentPreviewResult,
  AttachmentSaveResult,
  BackgroundSendHelperStatus,
  Calendar,
  CalendarEvent,
  ConnectImapAccountResult,
  DraftAttachmentItem,
  DraftRequest,
  DraftResponse,
  DraftSyncState,
  FetchedThread,
  ImapAccountConfig,
  ImapConnectionParams,
  ImapConnectionTestResult,
  ImportMessageAttachmentRequest,
  ImportMessageInlineImageRequest,
  NetworkLogEntry,
  Operation,
  OutboxItem,
  OutboxItemStatus,
  PulledGmailDraft,
  PullGmailDraftsRequest,
  PullGmailDraftsResult,
  PushGmailDraftRequest,
  PushGmailDraftResult,
  QueuedSendRequest,
  QueueSendResult,
  ReconnectImapAccountRequest,
  ReconnectImapAccountResult,
  SenderBundlePref,
  SenderRule,
  SendMessageRequest,
  SendQueuedNowResult,
  SendResult,
  StorageStatus,
  SwitchAccountToAppPasswordRequest,
  SwitchAccountToAppPasswordResult,
  Thread,
  UndoQueuedSendResult,
  UpdateDraftAttachmentRequest,
  UpsertSenderRuleRequest,
} from "./contracts/types";
import {
  MAX_ATTACHMENT_COUNT,
  MAX_ENCODED_MESSAGE_BYTES,
  defaultAltTextFromFilename,
  estimateMessageEncodedBytes,
  estimatePartEncodedBytes,
  extractBasename,
  inferMimeTypeFromFilename,
  isBlockedFilename,
  isInlineEligibleImage,
  isPreviewableInLightbox,
  isRasterImageFile,
  isUnsupportedInlineImage,
  type DraftAttachmentApi,
} from "./ui/compose/attachmentTypes";
import { validateCustomScheduleTime } from "./ui/compose/sendLaterTime";
import { getPlatform } from "./ui/shared/platform";
import {
  DEFAULT_SENDER_BUNDLE_PREFS,
  DEFAULT_SPLIT_CATEGORIES,
  extractPrimarySenderEmail,
  type InboxApiAdapter,
} from "./ui/inbox";
import type { PreflightApi } from "./ui/onboarding";
import { DEFAULT_APP_CONFIG } from "./ui/settings";

const NOW_ISO = "2026-12-14T19:00:00Z";
const NOW_EPOCH = Math.floor(Date.parse(NOW_ISO) / 1000);

export const BROWSER_DEMO_STORAGE_STATUS: StorageStatus = {
  status: "ready",
  encrypted: true,
  show_progress: false,
  message: null,
  unlock_error_reason: null,
  detail: null,
};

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

export const BROWSER_DEMO_ACCOUNT_TAB_SOURCES: Record<string, AccountTabSource> = {
  "acc-demo-personal": "gmail",
  "acc-demo-work": "gmail",
};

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
    category_id: "primary",
    classification_source: "gmail_category",
    sub_category_id: null,
    sub_classification_source: null,
    needs_reply: true,
    needs_reply_source: "model",
    is_unread: true,
    is_starred: true,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T12:18:00Z",
    message_count: 2,
    label_ids: ["INBOX", "UNREAD", "STARRED", "CATEGORY_PERSONAL"],
    ai_confidence: 0.93,
    ai_provider_id: "local",
    created_at: "2026-12-14T09:30:00Z",
    updated_at: "2026-12-14T12:18:00Z",
  },
  {
    id: "thr-demo-2",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-2",
    subject: "New buyer comment on your listing #48201",
    snippet:
      "A buyer left a comment on your Swappa listing asking about battery health and shipping.",
    participants: [
      { name: "Swappa Marketplace", email: "no-reply@swappa.com" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "primary",
    classification_source: "gmail_category",
    sub_category_id: null,
    sub_classification_source: null,
    needs_reply: false,
    needs_reply_source: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T18:10:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD", "CATEGORY_PERSONAL"],
    ai_confidence: 1.0,
    ai_provider_id: "rules",
    created_at: "2026-12-14T18:10:00Z",
    updated_at: "2026-12-14T18:10:00Z",
  },
  {
    id: "thr-demo-esig",
    account_id: "acc-demo-work",
    provider_thread_id: "p-demo-esig",
    subject: "Please DocuSign: Consulting Agreement 2026",
    snippet:
      "Devon Park sent you a document to review and sign before Friday.",
    participants: [
      { name: "DocuSign", email: "dse@docusign.net" },
      { name: "Alex Morgan", email: "alex@northstar-demo.example" },
    ],
    category_id: "primary",
    classification_source: "gmail_category",
    sub_category_id: null,
    sub_classification_source: null,
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T17:35:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_PERSONAL"],
    ai_confidence: 1.0,
    ai_provider_id: "rules",
    created_at: "2026-12-14T17:35:00Z",
    updated_at: "2026-12-14T17:35:00Z",
  },
  {
    id: "thr-demo-3",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-3",
    subject: "Receipt: Cedar Ridge Roasters Order #4821",
    snippet: "Total charged: $28.50 — Single-origin beans invoice paid.",
    participants: [
      {
        name: "Cedar Ridge Billing",
        email: "billing@cedarridge-demo.example",
      },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "receipts",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T16:40:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_UPDATES"],
    ai_confidence: 0.98,
    ai_provider_id: "rules",
    created_at: "2026-12-14T16:40:00Z",
    updated_at: "2026-12-14T16:40:00Z",
  },
  {
    id: "thr-demo-ship-1",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-ship-1",
    subject: "Out for delivery: Package #9400111",
    snippet:
      "Your parcel is out for delivery today between 2:00 PM and 5:00 PM.",
    participants: [
      { name: "Parcel Express", email: "tracking@shipping-demo.example" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "shipping",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T16:15:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD", "CATEGORY_UPDATES"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T16:15:00Z",
    updated_at: "2026-12-14T16:15:00Z",
  },
  {
    id: "thr-demo-sec-1",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-sec-1",
    subject: "Security alert: New sign-in on MacBook Pro",
    snippet:
      "We noticed a new sign-in to your account. If this was you, no action is needed.",
    participants: [
      { name: "Account Security", email: "security@accounts-demo.example" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "security",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T15:55:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD", "CATEGORY_UPDATES"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T15:55:00Z",
    updated_at: "2026-12-14T15:55:00Z",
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
    category_id: "promotions",
    classification_source: "gmail_category",
    sub_category_id: null,
    sub_classification_source: null,
    needs_reply: false,
    needs_reply_source: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T15:30:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"],
    ai_confidence: 0.91,
    ai_provider_id: "rules",
    created_at: "2026-12-14T15:30:00Z",
    updated_at: "2026-12-14T15:30:00Z",
  },
  {
    id: "thr-demo-promo-1",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-promo-1",
    subject: "Weekend Sale: 30% off desk accessories",
    snippet:
      "Limited-time offer — save 30% sitewide with code WINTER30 through Sunday.",
    participants: [
      { name: "GearStore Deals", email: "deals@gearstore-demo.example" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "promotions",
    classification_source: "gmail_category",
    sub_category_id: null,
    sub_classification_source: null,
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T15:10:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_PROMOTIONS"],
    ai_confidence: 0.97,
    ai_provider_id: "rules",
    created_at: "2026-12-14T15:10:00Z",
    updated_at: "2026-12-14T15:10:00Z",
  },
  {
    id: "thr-demo-soc-1",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-soc-1",
    subject: "Top posts in r/rust and r/localfirst",
    snippet:
      "Weekly Reddit digest: zero-copy parsers, Tauri v2 tips, and SQLite indexing benchmarks.",
    participants: [
      { name: "Reddit", email: "noreply@redditmail.com" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "social",
    classification_source: "gmail_category",
    sub_category_id: null,
    sub_classification_source: null,
    needs_reply: false,
    needs_reply_source: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T14:50:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD", "CATEGORY_SOCIAL"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T14:50:00Z",
    updated_at: "2026-12-14T14:50:00Z",
  },
  {
    id: "thr-demo-soc-2",
    account_id: "acc-demo-work",
    provider_thread_id: "p-demo-soc-2",
    subject: "Jordan Lee messaged you on LinkedIn",
    snippet:
      "Hi Alex, enjoyed your write-up on local-first desktop apps — let's connect sometime.",
    participants: [
      { name: "LinkedIn", email: "messages-noreply@linkedin.com" },
      { name: "Alex Morgan", email: "alex@northstar-demo.example" },
    ],
    category_id: "social",
    classification_source: "gmail_category",
    sub_category_id: null,
    sub_classification_source: null,
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T14:30:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_SOCIAL"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T14:30:00Z",
    updated_at: "2026-12-14T14:30:00Z",
  },
  {
    id: "thr-demo-rh-1",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-rh-1",
    subject: "Your market buy order for AAPL was executed",
    snippet: "Bought 2 shares of AAPL at $228.10.",
    participants: [
      { name: "Robinhood", email: "alerts@robinhood.com" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "notifications",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T18:55:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD", "CATEGORY_UPDATES"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T18:55:00Z",
    updated_at: "2026-12-14T18:55:00Z",
  },
  {
    id: "thr-demo-rh-2",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-rh-2",
    subject: "Your limit buy order for MSFT was executed",
    snippet: "Bought 1 share of MSFT at $432.50.",
    participants: [
      { name: "Robinhood", email: "alerts@robinhood.com" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "notifications",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T18:30:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD", "CATEGORY_UPDATES"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T18:30:00Z",
    updated_at: "2026-12-14T18:30:00Z",
  },
  {
    id: "thr-demo-rh-3",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-rh-3",
    subject: "Order executed: Bought 4 shares of NVDA",
    snippet: "Your market order for NVDA was filled at $138.40.",
    participants: [
      { name: "Robinhood", email: "alerts@robinhood.com" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "notifications",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T17:45:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_UPDATES"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T17:45:00Z",
    updated_at: "2026-12-14T17:45:00Z",
  },
  {
    id: "thr-demo-rh-4",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-rh-4",
    subject: "Your limit sell order for TSLA was replaced",
    snippet: "Updated limit price for TSLA order #88204.",
    participants: [
      { name: "Robinhood", email: "alerts@robinhood.com" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "notifications",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T17:10:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_UPDATES"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T17:10:00Z",
    updated_at: "2026-12-14T17:10:00Z",
  },
  {
    id: "thr-demo-rh-5",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-rh-5",
    subject: "Your market buy order for AMZN was filled",
    snippet: "Bought 3 shares of AMZN at $212.00.",
    participants: [
      { name: "Robinhood", email: "alerts@robinhood.com" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "notifications",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T16:30:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_UPDATES"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T16:30:00Z",
    updated_at: "2026-12-14T16:30:00Z",
  },
  {
    id: "thr-demo-rh-6",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-rh-6",
    subject: "Your stop order for META was canceled",
    snippet: "Your stop sell order for META expired at market close.",
    participants: [
      { name: "Robinhood", email: "alerts@robinhood.com" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "notifications",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T15:50:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_UPDATES"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T15:50:00Z",
    updated_at: "2026-12-14T15:50:00Z",
  },
  {
    id: "thr-demo-rh-7",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-rh-7",
    subject: "Trade confirmation: GOOGL",
    snippet: "Trade confirmation for 2 shares of GOOGL is available.",
    participants: [
      { name: "Robinhood", email: "alerts@robinhood.com" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "notifications",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T15:15:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_UPDATES"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T15:15:00Z",
    updated_at: "2026-12-14T15:15:00Z",
  },
  {
    id: "thr-demo-rh-8",
    account_id: "acc-demo-personal",
    provider_thread_id: "p-demo-rh-8",
    subject: "Your Robinhood account activity notice",
    snippet: "Daily trading activity summary is ready to review in your account.",
    participants: [
      { name: "Robinhood", email: "alerts@robinhood.com" },
      { name: "Alex Morgan", email: "alex.morgan@hearth-demo.example" },
    ],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "notifications",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T14:40:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_UPDATES"],
    ai_confidence: 0.99,
    ai_provider_id: "rules",
    created_at: "2026-12-14T14:40:00Z",
    updated_at: "2026-12-14T14:40:00Z",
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
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "notifications",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T14:05:00Z",
    message_count: 1,
    label_ids: ["INBOX", "CATEGORY_UPDATES"],
    ai_confidence: 0.96,
    ai_provider_id: "rules",
    created_at: "2026-12-14T14:05:00Z",
    updated_at: "2026-12-14T14:05:00Z",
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
    sub_category_id: null,
    sub_classification_source: null,
    needs_reply: false,
    needs_reply_source: null,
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

export const BROWSER_DEMO_BUNDLE_PREFS: SenderBundlePref[] =
  DEFAULT_SENDER_BUNDLE_PREFS.map((pref) => ({
    ...pref,
    updated_at: NOW_EPOCH,
  }));

export const BROWSER_DEMO_SENDER_RULES: SenderRule[] = [
  {
    id: "rule-demo-corr-billing",
    account_id: "acc-demo-personal",
    sender_key: "billing@cedarridge-demo.example",
    subject_pattern: null,
    category_id: "receipts",
    source: "correction",
    hit_count: 4,
    last_used_at: NOW_EPOCH - 7200,
    created_at: NOW_EPOCH - 86400 * 3,
  },
];

export function matchesDemoSenderRule(
  rule: SenderRule,
  thread: Pick<Thread, "account_id" | "subject" | "participants">,
  selfEmails?: readonly string[],
): boolean {
  if (rule.account_id && rule.account_id !== thread.account_id) {
    return false;
  }
  const senderEmail = extractPrimarySenderEmail(thread, selfEmails);
  if (!senderEmail) return false;
  const key = rule.sender_key.trim().toLowerCase();
  if (!key) return false;
  const senderDomain = senderEmail.includes("@")
    ? senderEmail.slice(senderEmail.lastIndexOf("@") + 1)
    : "";
  const senderMatches = key.includes("@")
    ? senderEmail === key
    : senderDomain === key || senderDomain.endsWith(`.${key}`);
  if (!senderMatches) return false;

  if (rule.subject_pattern && rule.subject_pattern.trim()) {
    const subjectLower = thread.subject.toLowerCase();
    const tokens = rule.subject_pattern
      .split("|")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    const positives: string[] = [];
    const exclusions: string[] = [];
    for (const token of tokens) {
      if (token.startsWith("!")) {
        const neg = token.slice(1).trim();
        if (neg) exclusions.push(neg);
      } else {
        positives.push(token);
      }
    }
    if (exclusions.some((neg) => subjectLower.includes(neg))) {
      return false;
    }
    if (positives.length > 0 && !positives.some((pos) => subjectLower.includes(pos))) {
      return false;
    }
  }
  return true;
}

export interface DemoClassificationDecision {
  category_id: string;
  classification_source: NonNullable<Thread["classification_source"]>;
  sub_category_id: string | null;
  sub_classification_source: Thread["sub_classification_source"];
  needs_reply: boolean;
  needs_reply_source: Thread["needs_reply_source"];
}

export function classifyDemoThread(
  thread: Thread,
  activeRules: readonly SenderRule[],
  selfEmails?: readonly string[],
): DemoClassificationDecision {
  const senderEmail = extractPrimarySenderEmail(thread, selfEmails) ?? "";
  const senderDomain = senderEmail.includes("@")
    ? senderEmail.slice(senderEmail.lastIndexOf("@") + 1)
    : "";
  const text = `${thread.subject} ${thread.snippet}`.toLowerCase();
  const labels = thread.label_ids ?? [];

  // 1. Determine top-level tab (Gmail CATEGORY_* label first, else fallback rules)
  let categoryId = "primary";
  let classificationSource: NonNullable<Thread["classification_source"]> = "fallback";
  if (labels.includes("CATEGORY_PERSONAL")) {
    categoryId = "primary";
    classificationSource = "gmail_category";
  } else if (labels.includes("CATEGORY_SOCIAL")) {
    categoryId = "social";
    classificationSource = "gmail_category";
  } else if (labels.includes("CATEGORY_PROMOTIONS")) {
    categoryId = "promotions";
    classificationSource = "gmail_category";
  } else if (labels.includes("CATEGORY_UPDATES")) {
    categoryId = "updates";
    classificationSource = "gmail_category";
  } else if (labels.includes("CATEGORY_FORUMS")) {
    categoryId = "forums";
    classificationSource = "gmail_category";
  } else if (
    /\b(?:sale|coupon|promo|deal|limited-time offer)\b|% off|newsletter|weekly|digest/.test(text)
  ) {
    categoryId = "promotions";
    classificationSource = "rule";
  } else if (/reddit|linkedin/.test(senderEmail) || /messaged you|r\//.test(text)) {
    categoryId = "social";
    classificationSource = "rule";
  } else if (
    /security|sign-in|verification code|password|fraud|delivered|out for delivery|shipped|tracking|receipt|invoice|refund|payment|statement|bill|charged|\[ci\]|alert|notification|build|passed/.test(
      text,
    ) ||
    senderDomain === "robinhood.com" ||
    senderDomain.endsWith(".robinhood.com")
  ) {
    categoryId = "updates";
    classificationSource = "rule";
  }

  // 2. Updates sub-label (ONLY inside Updates)
  let subCategoryId: string | null = null;
  let subClassificationSource: Thread["sub_classification_source"] = null;
  if (categoryId === "updates") {
    const subCorrection = activeRules.find(
      (r) =>
        r.source === "correction" &&
        ["receipts", "shipping", "security", "notifications"].includes(
          r.category_id.replace(/^cat-/, ""),
        ) &&
        matchesDemoSenderRule(r, thread, selfEmails),
    );
    if (subCorrection) {
      subCategoryId = subCorrection.category_id.replace(/^cat-/, "");
      subClassificationSource = "sender_rule";
    } else if (/security|sign-in|verification code|password|fraud/.test(text)) {
      subCategoryId = "security";
      subClassificationSource = "rule";
    } else if (/delivered|out for delivery|shipped|tracking|flight confirmation|usps/.test(text)) {
      subCategoryId = "shipping";
      subClassificationSource = "rule";
    } else if (senderDomain === "robinhood.com" || senderDomain.endsWith(".robinhood.com")) {
      if (/(?:card|credit).*(?:statement|payment|bill)|statement is ready/.test(text)) {
        subCategoryId = "receipts";
      } else {
        subCategoryId = "notifications";
      }
      subClassificationSource = "rule";
    } else if (/receipt|invoice|refund|payment|statement|bill|charged/.test(text)) {
      subCategoryId = "receipts";
      subClassificationSource = "rule";
    } else {
      subCategoryId = "notifications";
      subClassificationSource = "fallback";
    }
  }

  // 3. Cross-category Needs Reply flag
  let needsReply = false;
  let needsReplySource: Thread["needs_reply_source"] = null;
  const needsReplyCorrection = activeRules.find(
    (r) =>
      r.source === "correction" &&
      r.category_id.replace(/^cat-/, "") === "needs-reply" &&
      matchesDemoSenderRule(r, thread, selfEmails),
  );
  if (needsReplyCorrection) {
    needsReply = true;
    needsReplySource = "sender_rule";
  } else {
    const isAutomatedSender =
      /(?:^|[._+-])(?:no-?reply|donotreply|do-not-reply|mailer-daemon|dse)(?:@|$)/.test(
        senderEmail,
      ) ||
      /(?:^|\.)(?:docusign\.(?:net|com)|swappa\.com|hellosign\.com|dropboxsign\.com|adobesign\.com|echosign\.com|pandadoc\.com|signnow\.com)$/.test(
        senderDomain,
      );
    if (!isAutomatedSender && /\?|confirm|reply|review/.test(text)) {
      needsReply = true;
      needsReplySource = "model";
    }
  }

  return {
    category_id: categoryId,
    classification_source: classificationSource,
    sub_category_id: subCategoryId,
    sub_classification_source: subClassificationSource,
    needs_reply: needsReply,
    needs_reply_source: needsReplySource,
  };
}

export interface BrowserFallbackRuleCallbacks {
  onUpsertRule?: (req: UpsertSenderRuleRequest) => Promise<SenderRule> | SenderRule;
  onDeleteRule?: (ruleId: string) => Promise<void> | void;
}

export function createBrowserFallbackInboxApi(
  callbacks?: BrowserFallbackRuleCallbacks,
): InboxApiAdapter {
  let seq = 0;
  const createdRuleByOpId = new Map<string, string>();
  return {
    enqueueOp: async (req) => {
      seq += 1;
      const opId = `browser-op-${seq}`;
      const now = new Date().toISOString();
      let payloadJson: Record<string, unknown> | null = req.payload_json
        ? { ...req.payload_json }
        : null;

      if (
        req.kind === "move_category" &&
        payloadJson &&
        payloadJson.create_sender_rule !== false &&
        typeof payloadJson.sender_key === "string" &&
        typeof payloadJson.category_id === "string" &&
        callbacks?.onUpsertRule
      ) {
        const created = await callbacks.onUpsertRule({
          account_id: req.account_id,
          sender_key: payloadJson.sender_key,
          subject_pattern:
            typeof payloadJson.subject_pattern === "string"
              ? payloadJson.subject_pattern
              : null,
          category_id: payloadJson.category_id,
          source: "correction",
        });
        createdRuleByOpId.set(opId, created.id);
        payloadJson = {
          ...payloadJson,
          created_sender_rule: created,
        };
      }

      const op: Operation = {
        id: opId,
        account_id: req.account_id,
        thread_id: req.thread_id,
        message_id: req.message_id ?? null,
        kind: req.kind,
        payload_json: payloadJson,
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
      const ruleId = createdRuleByOpId.get(opId);
      if (ruleId) {
        createdRuleByOpId.delete(opId);
        await callbacks?.onDeleteRule?.(ruleId);
      }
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
    upsertSenderRule: callbacks?.onUpsertRule
      ? async (req) => callbacks.onUpsertRule!(req)
      : undefined,
    deleteSenderRule: callbacks?.onDeleteRule
      ? async (ruleId) => {
          await callbacks.onDeleteRule!(ruleId);
        }
      : undefined,
    revertMoveCategorySenderRule: async (opId) => {
      const ruleId = createdRuleByOpId.get(opId);
      if (ruleId) {
        createdRuleByOpId.delete(opId);
        await callbacks?.onDeleteRule?.(ruleId);
      }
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

export async function browserFallbackTestImapConnection(
  req: ImapConnectionParams,
): Promise<ImapConnectionTestResult> {
  const isGoogle = req.preset === "gmail" || req.preset === "google_workspace";
  const imapHost = req.imap_host?.trim() || (isGoogle ? "imap.gmail.com" : "imap.example.test");
  const imapPort = req.imap_port ?? 993;
  const imapTls = req.imap_tls_mode ?? "tls";
  const smtpHost = req.smtp_host?.trim() || (isGoogle ? "smtp.gmail.com" : "smtp.example.test");
  const smtpPort = req.smtp_port ?? (req.preset === "icloud" ? 587 : 465);
  const smtpTls = req.smtp_tls_mode ?? (req.preset === "icloud" ? "starttls" : "tls");

  return {
    ok: true,
    steps: [
      { step: "imap_connect", ok: true, latency_ms: 12, error: null },
      { step: "imap_auth", ok: true, latency_ms: 20, error: null },
      { step: "imap_folders", ok: true, latency_ms: 14, error: null },
      { step: "smtp_connect", ok: true, latency_ms: 15, error: null },
      { step: "smtp_auth", ok: true, latency_ms: 18, error: null },
    ],
    failed_step: null,
    error: null,
    is_google_auth_failure: false,
    is_auth_failure: false,
    supports_idle: true,
    is_gmail_ext: isGoogle,
    resolved_imap_host: imapHost,
    resolved_imap_port: imapPort,
    resolved_imap_tls_mode: imapTls,
    resolved_smtp_host: smtpHost,
    resolved_smtp_port: smtpPort,
    resolved_smtp_tls_mode: smtpTls,
    folders: {
      inbox: "INBOX",
      sent: isGoogle ? "[Gmail]/Sent Mail" : "Sent",
      trash: isGoogle ? "[Gmail]/Trash" : "Trash",
      junk: isGoogle ? "[Gmail]/Spam" : "Junk",
      all_mail: isGoogle ? "[Gmail]/All Mail" : null,
      drafts: isGoogle ? "[Gmail]/Drafts" : "Drafts",
      folder_count: 6,
    },
  };
}

export async function browserFallbackConnectImapAccount(
  req: ImapConnectionParams,
): Promise<ConnectImapAccountResult> {
  const test_result = await browserFallbackTestImapConnection(req);
  const now = new Date().toISOString();
  const id = `acc-demo-imap-${Date.now()}`;
  const account: Account = {
    id,
    provider: "imap",
    email: req.email.trim(),
    display_name: req.display_name?.trim() || req.email.trim(),
    created_at: now,
    updated_at: now,
  };
  const imap_config: ImapAccountConfig = {
    account_id: id,
    preset: req.preset,
    imap_host: test_result.resolved_imap_host,
    imap_port: test_result.resolved_imap_port,
    imap_tls_mode: test_result.resolved_imap_tls_mode,
    smtp_host: test_result.resolved_smtp_host,
    smtp_port: test_result.resolved_smtp_port,
    smtp_tls_mode: test_result.resolved_smtp_tls_mode,
    username: req.username?.trim() || req.email.trim(),
    reconnect_required: false,
    reconnect_reason: null,
    failed_auth_timestamps: [],
    updated_at: now,
  };
  return { account, imap_config, test_result };
}

export async function browserFallbackReconnectImapAccount(
  req: ReconnectImapAccountRequest,
): Promise<ReconnectImapAccountResult> {
  const existing =
    BROWSER_DEMO_ACCOUNTS.find((a) => a.id === req.account_id) ?? BROWSER_DEMO_ACCOUNTS[0];
  const test_result = await browserFallbackTestImapConnection({
    preset: "gmail",
    email: existing.email,
    app_password: req.app_password,
  });
  const now = new Date().toISOString();
  const imap_config: ImapAccountConfig = {
    account_id: existing.id,
    preset: "gmail",
    imap_host: test_result.resolved_imap_host,
    imap_port: test_result.resolved_imap_port,
    imap_tls_mode: test_result.resolved_imap_tls_mode,
    smtp_host: test_result.resolved_smtp_host,
    smtp_port: test_result.resolved_smtp_port,
    smtp_tls_mode: test_result.resolved_smtp_tls_mode,
    username: existing.email,
    reconnect_required: false,
    reconnect_reason: null,
    failed_auth_timestamps: [],
    updated_at: now,
  };
  return { ok: true, account: existing, imap_config, test_result };
}

export async function browserFallbackSwitchAccountToAppPassword(
  req: SwitchAccountToAppPasswordRequest,
): Promise<SwitchAccountToAppPasswordResult> {
  const existing =
    BROWSER_DEMO_ACCOUNTS.find((a) => a.id === req.account_id) ?? BROWSER_DEMO_ACCOUNTS[0];
  const preset = req.preset ?? "gmail";
  const test_result = await browserFallbackTestImapConnection({
    preset,
    email: existing.email,
    app_password: req.app_password,
  });
  const now = new Date().toISOString();
  const account: Account = { ...existing, provider: "imap", updated_at: now };
  const imap_config: ImapAccountConfig = {
    account_id: existing.id,
    preset,
    imap_host: test_result.resolved_imap_host,
    imap_port: test_result.resolved_imap_port,
    imap_tls_mode: test_result.resolved_imap_tls_mode,
    smtp_host: test_result.resolved_smtp_host,
    smtp_port: test_result.resolved_smtp_port,
    smtp_tls_mode: test_result.resolved_smtp_tls_mode,
    username: existing.email,
    reconnect_required: false,
    reconnect_reason: null,
    failed_auth_timestamps: [],
    updated_at: now,
  };
  return { ok: true, account, imap_config, test_result };
}

export async function browserFallbackListImapAccountConfigs(): Promise<ImapAccountConfig[]> {
  return [];
}

// ---------------------------------------------------------------------------
// Browser Demo / Vitest Fallback for Compose Phase 2 Draft Attachments (17 cmds)
// ---------------------------------------------------------------------------

interface DemoDraftBlobRecord {
  sha256: string;
  base64: string;
  size: number;
  refCount: number;
}

interface DemoDraftAttachmentRecord {
  item: DraftAttachmentItem;
  originalSha256?: string | null;
  createdAtMs: number;
}

const demoDraftBlobs = new Map<string, DemoDraftBlobRecord>();
const demoDraftAttachments = new Map<string, DemoDraftAttachmentRecord>();
const demoCancelledRequests = new Set<string>();
let demoDraftAttSeq = 0;

function demoBlobKey(accountId: string, sha256: string): string {
  return `${accountId}\0${sha256}`;
}

function demoSimpleHashHex(input: string): string {
  // Deterministic 64-hex pseudo-SHA-256 for browser demo/tests (real app uses Rust SHA-256).
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (c * 31), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ (c ^ 0x55), 0x27d4eb2d) >>> 0;
  }
  const part = (n: number) => n.toString(16).padStart(8, "0");
  return `${part(h1)}${part(h2)}${part(h3)}${part(h4)}${part(h1 ^ h3)}${part(h2 ^ h4)}${part(h1 + h2 >>> 0)}${part(h3 + h4 >>> 0)}`;
}

function demoBase64ByteLength(b64: string): number {
  const cleaned = b64.replace(/\s+/g, "");
  if (!cleaned) return 0;
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function demoUpsertBlob(
  accountId: string,
  base64: string,
  size: number,
): string {
  const sha = demoSimpleHashHex(`${size}:${base64.slice(0, 256)}:${base64.slice(-128)}:${base64.length}`);
  const key = demoBlobKey(accountId, sha);
  const existing = demoDraftBlobs.get(key);
  if (existing) {
    existing.refCount += 1;
  } else {
    demoDraftBlobs.set(key, { sha256: sha, base64, size, refCount: 1 });
  }
  return sha;
}

function demoReleaseBlob(accountId: string, sha256?: string | null): void {
  if (!sha256) return;
  const key = demoBlobKey(accountId, sha256);
  const existing = demoDraftBlobs.get(key);
  if (!existing) return;
  existing.refCount -= 1;
  if (existing.refCount <= 0) {
    demoDraftBlobs.delete(key);
  }
}

function demoExtractPngDimensions(base64: string): { width: number; height: number } | null {
  try {
    const raw = atob(base64.slice(0, 64));
    if (
      raw.length >= 24 &&
      raw.charCodeAt(0) === 0x89 &&
      raw.charCodeAt(1) === 0x50 &&
      raw.charCodeAt(2) === 0x4e &&
      raw.charCodeAt(3) === 0x47
    ) {
      const width =
        ((raw.charCodeAt(16) << 24) |
          (raw.charCodeAt(17) << 16) |
          (raw.charCodeAt(18) << 8) |
          raw.charCodeAt(19)) >>>
        0;
      const height =
        ((raw.charCodeAt(20) << 24) |
          (raw.charCodeAt(21) << 16) |
          (raw.charCodeAt(22) << 8) |
          raw.charCodeAt(23)) >>>
        0;
      if (width > 0 && height > 0) return { width, height };
    }
  } catch {
    // Ignore non-PNG / malformed base64 in demo fallback.
  }
  return null;
}

function demoBuildAttachmentRecord(params: {
  accountId: string;
  draftId: string;
  fileName: string;
  mimeType?: string | null;
  dataBase64: string;
  requestedInline: boolean;
  displayWidth?: number | null;
  altText?: string | null;
}): AddDraftAttachmentResult {
  let fileName = params.fileName.trim() || "attachment.bin";
  if (isBlockedFilename(fileName)) {
    return {
      ok: false,
      item: null,
      preview_data_url: null,
      converted_to_attachment: false,
      error_code: "blocked_type",
      error_message: "Blocked file type",
      file_name: fileName,
      source_path: null,
      size: demoBase64ByteLength(params.dataBase64),
      encoded_size: estimatePartEncodedBytes(demoBase64ByteLength(params.dataBase64)),
    };
  }

  let existingCount = 0;
  for (const rec of demoDraftAttachments.values()) {
    if (
      rec.item.account_id === params.accountId &&
      rec.item.draft_id === params.draftId
    ) {
      existingCount += 1;
    }
  }
  if (existingCount >= MAX_ATTACHMENT_COUNT) {
    return {
      ok: false,
      item: null,
      preview_data_url: null,
      converted_to_attachment: false,
      error_code: "too_many_items",
      error_message: "You can attach up to 50 files and images.",
      file_name: fileName,
      source_path: null,
      size: demoBase64ByteLength(params.dataBase64),
      encoded_size: estimatePartEncodedBytes(demoBase64ByteLength(params.dataBase64)),
    };
  }

  let mimeType =
    params.mimeType?.split(";")[0].trim().toLowerCase() ||
    inferMimeTypeFromFilename(fileName);
  let convertedToAttachment = false;
  let isInline = params.requestedInline;

  if (params.requestedInline) {
    if (isUnsupportedInlineImage(fileName, mimeType) || !isInlineEligibleImage(fileName, mimeType)) {
      isInline = false;
      convertedToAttachment = true;
    } else if (mimeType === "image/heic" || mimeType === "image/heif" || /\.(heic|heif)$/i.test(fileName)) {
      mimeType = "image/jpeg";
      fileName = fileName.replace(/\.(heic|heif)$/i, ".jpg");
    }
  }

  const size = demoBase64ByteLength(params.dataBase64);
  const sha256 = demoUpsertBlob(params.accountId, params.dataBase64, size);
  const isImage = isRasterImageFile(fileName, mimeType);
  const id = `demo-att-${++demoDraftAttSeq}`;
  const contentId = isInline ? `img-${id}@hearth.local` : null;

  let width: number | null = null;
  let height: number | null = null;
  let originalWidth: number | null = null;
  let originalHeight: number | null = null;
  let originalSize: number | null = null;
  let originalSha256: string | null = null;

  if (isImage) {
    const parsedDims = demoExtractPngDimensions(params.dataBase64);
    const natW = parsedDims?.width ?? 640;
    const natH = parsedDims?.height ?? 400;
    if (isInline && natW > 2000) {
      originalWidth = natW;
      originalHeight = natH;
      originalSize = size;
      originalSha256 = demoUpsertBlob(params.accountId, params.dataBase64, size);
      width = 2000;
      height = Math.max(1, Math.round((2000 * natH) / natW));
    } else {
      width = natW;
      height = natH;
    }
  }

  const nowIso = new Date().toISOString();
  const item: DraftAttachmentItem = {
    id,
    draft_id: params.draftId,
    account_id: params.accountId,
    file_name: fileName,
    mime_type: mimeType,
    size,
    encoded_size: estimatePartEncodedBytes(size),
    sha256,
    is_inline: isInline,
    content_id: contentId,
    display_width: params.displayWidth ?? width,
    alt_text: isInline
      ? (params.altText?.trim() || defaultAltTextFromFilename(fileName))
      : null,
    width,
    height,
    original_width: originalWidth,
    original_height: originalHeight,
    original_size: originalSize,
    use_original_size: false,
    is_image: isImage,
    created_at: nowIso,
  };

  demoDraftAttachments.set(id, {
    item,
    originalSha256,
    createdAtMs: Date.now(),
  });

  const previewDataUrl =
    isImage && mimeType !== "image/svg+xml"
      ? `data:${mimeType};base64,${params.dataBase64}`
      : null;

  return {
    ok: true,
    item,
    preview_data_url: previewDataUrl,
    converted_to_attachment: convertedToAttachment,
    error_code: null,
    error_message: null,
    file_name: fileName,
    source_path: null,
    size,
    encoded_size: item.encoded_size,
  };
}

/** Resets in-memory demo draft attachment state (useful in Vitest suites). */
export function resetDemoDraftAttachments(): void {
  demoDraftBlobs.clear();
  demoDraftAttachments.clear();
  demoCancelledRequests.clear();
  demoDraftAttSeq = 0;
}

/** Returns current in-memory demo blob count (useful for dedup & cleanup tests). */
export function getDemoDraftAttachmentStats(): {
  attachmentCount: number;
  blobCount: number;
} {
  return {
    attachmentCount: demoDraftAttachments.size,
    blobCount: demoDraftBlobs.size,
  };
}

const DEMO_FALLBACK_TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export const browserFallbackDraftAttachmentApi: DraftAttachmentApi = {
  pickDraftAttachments: async () => [],

  addDraftAttachmentFromPath: async (
    req: AddDraftAttachmentFromPathRequest,
  ): Promise<AddDraftAttachmentResult> => {
    if (demoCancelledRequests.delete(req.request_id)) {
      return {
        ok: false,
        item: null,
        preview_data_url: null,
        converted_to_attachment: false,
        error_code: "cancelled",
        error_message: "Cancelled",
        file_name: extractBasename(req.path),
        source_path: req.path,
        size: null,
        encoded_size: null,
      };
    }
    const fileName = extractBasename(req.path) || "file.bin";
    const mimeType = inferMimeTypeFromFilename(fileName);
    const dataBase64 = mimeType.startsWith("image/")
      ? DEMO_FALLBACK_TINY_PNG_BASE64
      : btoa(`Demo file content for ${fileName}`);
    const res = demoBuildAttachmentRecord({
      accountId: req.account_id,
      draftId: req.draft_id,
      fileName,
      mimeType,
      dataBase64,
      requestedInline: req.requested_inline,
      displayWidth: req.display_width,
    });
    return { ...res, source_path: req.path };
  },

  addDraftAttachmentFromBytes: async (
    req: AddDraftAttachmentFromBytesRequest,
  ): Promise<AddDraftAttachmentResult> => {
    if (demoCancelledRequests.delete(req.request_id)) {
      return {
        ok: false,
        item: null,
        preview_data_url: null,
        converted_to_attachment: false,
        error_code: "cancelled",
        error_message: "Cancelled",
        file_name: req.file_name,
        source_path: null,
        size: null,
        encoded_size: null,
      };
    }
    return demoBuildAttachmentRecord({
      accountId: req.account_id,
      draftId: req.draft_id,
      fileName: req.file_name,
      mimeType: req.mime_type,
      dataBase64: req.data_base64,
      requestedInline: req.requested_inline,
      displayWidth: req.display_width,
      altText: req.alt_text,
    });
  },

  cancelDraftAttachment: async (requestId: string): Promise<void> => {
    demoCancelledRequests.add(requestId);
  },

  importMessageAttachmentToDraft: async (
    req: ImportMessageAttachmentRequest,
  ): Promise<AddDraftAttachmentResult> => {
    if (demoCancelledRequests.delete(req.request_id)) {
      return {
        ok: false,
        item: null,
        preview_data_url: null,
        converted_to_attachment: false,
        error_code: "cancelled",
        error_message: "Cancelled",
        file_name: req.file_name,
        source_path: null,
        size: null,
        encoded_size: null,
      };
    }
    const mimeType = req.mime_type ?? inferMimeTypeFromFilename(req.file_name);
    const dataBase64 = mimeType.startsWith("image/")
      ? DEMO_FALLBACK_TINY_PNG_BASE64
      : btoa(`Forwarded attachment ${req.file_name} (${req.part_id})`);
    return demoBuildAttachmentRecord({
      accountId: req.account_id,
      draftId: req.draft_id,
      fileName: req.file_name,
      mimeType,
      dataBase64,
      requestedInline: false,
    });
  },

  importMessageInlineImageToDraft: async (
    req: ImportMessageInlineImageRequest,
  ): Promise<AddDraftAttachmentResult> => {
    if (demoCancelledRequests.delete(req.request_id)) {
      return {
        ok: false,
        item: null,
        preview_data_url: null,
        converted_to_attachment: false,
        error_code: "cancelled",
        error_message: "Cancelled",
        file_name: `${req.original_content_id}.png`,
        source_path: null,
        size: null,
        encoded_size: null,
      };
    }
    return demoBuildAttachmentRecord({
      accountId: req.account_id,
      draftId: req.draft_id,
      fileName: `${req.original_content_id.replace(/[^a-zA-Z0-9._-]/g, "_")}.png`,
      mimeType: "image/png",
      dataBase64: DEMO_FALLBACK_TINY_PNG_BASE64,
      requestedInline: true,
      altText: req.alt_text,
    });
  },

  listDraftAttachments: async (
    accountId: string,
    draftId: string,
  ): Promise<DraftAttachmentItem[]> => {
    const items: DraftAttachmentItem[] = [];
    for (const rec of demoDraftAttachments.values()) {
      if (rec.item.account_id === accountId && rec.item.draft_id === draftId) {
        items.push({ ...rec.item });
      }
    }
    return items;
  },

  getDraftAttachmentDataUrl: async (
    accountId: string,
    attachmentId: string,
  ): Promise<string> => {
    const rec = demoDraftAttachments.get(attachmentId);
    if (!rec || rec.item.account_id !== accountId) {
      throw new Error("Draft attachment not found");
    }
    if (!rec.item.is_image || rec.item.mime_type === "image/svg+xml") {
      throw new Error("Attachment is not a safe raster image");
    }
    const sha =
      rec.item.use_original_size && rec.originalSha256
        ? rec.originalSha256
        : rec.item.sha256;
    const blob = demoDraftBlobs.get(demoBlobKey(accountId, sha));
    if (!blob) {
      throw new Error("Attachment bytes not found");
    }
    return `data:${rec.item.mime_type};base64,${blob.base64}`;
  },

  getDraftAttachmentDataUrlsBatch: async (
    accountId: string,
    attachmentIds: string[],
  ): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const id of attachmentIds) {
      try {
        out[id] = await browserFallbackDraftAttachmentApi.getDraftAttachmentDataUrl(
          accountId,
          id,
        );
      } catch {
        // Skip non-image or missing attachments.
      }
    }
    return out;
  },

  previewDraftAttachment: async (
    accountId: string,
    attachmentId: string,
    openNative = false,
  ): Promise<AttachmentPreviewResult> => {
    const rec = demoDraftAttachments.get(attachmentId);
    if (!rec || rec.item.account_id !== accountId) {
      throw new Error("Draft attachment not found");
    }
    const sha =
      rec.item.use_original_size && rec.originalSha256
        ? rec.originalSha256
        : rec.item.sha256;
    const blob = demoDraftBlobs.get(demoBlobKey(accountId, sha));
    const base64 = blob?.base64 ?? "";
    const previewable = isPreviewableInLightbox(
      rec.item.file_name,
      rec.item.mime_type,
    );
    if (openNative || !previewable) {
      return {
        mode: "native_quick_look",
        inline_kind: null,
        filename: rec.item.file_name,
        mime_type: rec.item.mime_type,
        size_bytes: rec.item.size,
      };
    }
    const isPdf =
      rec.item.mime_type === "application/pdf" ||
      rec.item.file_name.toLowerCase().endsWith(".pdf");
    return {
      mode: "inline",
      inline_kind: isPdf ? "pdf" : "image",
      filename: rec.item.file_name,
      mime_type: rec.item.mime_type,
      size_bytes: rec.item.size,
      data_base64: base64,
    };
  },

  updateDraftAttachment: async (
    req: UpdateDraftAttachmentRequest,
  ): Promise<DraftAttachmentItem> => {
    const rec = demoDraftAttachments.get(req.attachment_id);
    if (
      !rec ||
      rec.item.account_id !== req.account_id ||
      rec.item.draft_id !== req.draft_id
    ) {
      throw new Error("Draft attachment not found");
    }
    const next = { ...rec.item };
    if (typeof req.is_inline === "boolean") {
      next.is_inline = req.is_inline;
      if (req.is_inline && !next.content_id) {
        next.content_id = `img-${next.id}@hearth.local`;
      }
      if (req.is_inline && !next.alt_text) {
        next.alt_text = defaultAltTextFromFilename(next.file_name);
      }
    }
    if (req.display_width !== undefined) {
      next.display_width = req.display_width;
    }
    if (req.alt_text !== undefined) {
      next.alt_text = req.alt_text;
    }
    if (typeof req.use_original_size === "boolean") {
      next.use_original_size = req.use_original_size;
      if (req.use_original_size && next.original_size != null) {
        next.size = next.original_size;
        next.encoded_size = estimatePartEncodedBytes(next.original_size);
        if (next.original_width) next.width = next.original_width;
        if (next.original_height) next.height = next.original_height;
      }
    }
    rec.item = next;
    return { ...next };
  },

  removeDraftAttachment: async (
    accountId: string,
    draftId: string,
    attachmentId: string,
  ): Promise<boolean> => {
    const rec = demoDraftAttachments.get(attachmentId);
    if (
      !rec ||
      rec.item.account_id !== accountId ||
      rec.item.draft_id !== draftId
    ) {
      return false;
    }
    demoDraftAttachments.delete(attachmentId);
    demoReleaseBlob(accountId, rec.item.sha256);
    if (rec.originalSha256 && rec.originalSha256 !== rec.item.sha256) {
      demoReleaseBlob(accountId, rec.originalSha256);
    }
    return true;
  },

  releaseDraftAttachments: async (
    accountId: string,
    draftId: string,
  ): Promise<number> => {
    const pinned = collectPinnedDemoAttachmentIds();
    let removed = 0;
    for (const [id, rec] of [...demoDraftAttachments.entries()]) {
      if (
        rec.item.account_id === accountId &&
        rec.item.draft_id === draftId &&
        !pinned.has(id)
      ) {
        demoDraftAttachments.delete(id);
        demoReleaseBlob(accountId, rec.item.sha256);
        if (rec.originalSha256 && rec.originalSha256 !== rec.item.sha256) {
          demoReleaseBlob(accountId, rec.originalSha256);
        }
        removed += 1;
      }
    }
    return removed;
  },

  reconcileDraftAttachments: async (
    accountId: string,
    draftId: string,
    activeAttachmentIds: string[],
  ): Promise<number> => {
    const keep = new Set(activeAttachmentIds);
    const pinned = collectPinnedDemoAttachmentIds();
    let removed = 0;
    for (const [id, rec] of [...demoDraftAttachments.entries()]) {
      if (
        rec.item.account_id === accountId &&
        rec.item.draft_id === draftId &&
        !keep.has(id) &&
        !pinned.has(id)
      ) {
        demoDraftAttachments.delete(id);
        demoReleaseBlob(accountId, rec.item.sha256);
        if (rec.originalSha256 && rec.originalSha256 !== rec.item.sha256) {
          demoReleaseBlob(accountId, rec.originalSha256);
        }
        removed += 1;
      }
    }
    return removed;
  },

  sweepOrphanDraftAttachments: async (
    liveDraftIds: string[],
    graceSeconds = 60,
  ): Promise<number> => {
    const live = new Set(liveDraftIds);
    const pinned = collectPinnedDemoAttachmentIds();
    const cutoff = Date.now() - Math.max(0, graceSeconds ?? 60) * 1000;
    let removed = 0;
    for (const [id, rec] of [...demoDraftAttachments.entries()]) {
      if (
        !live.has(rec.item.draft_id) &&
        !pinned.has(id) &&
        rec.createdAtMs <= cutoff
      ) {
        demoDraftAttachments.delete(id);
        demoReleaseBlob(rec.item.account_id, rec.item.sha256);
        if (rec.originalSha256 && rec.originalSha256 !== rec.item.sha256) {
          demoReleaseBlob(rec.item.account_id, rec.originalSha256);
        }
        removed += 1;
      }
    }
    return removed;
  },

  cloneDraftAttachments: async (
    accountId: string,
    sourceDraftId: string,
    targetDraftId: string,
  ): Promise<DraftAttachmentItem[]> => {
    const cloned: DraftAttachmentItem[] = [];
    for (const rec of [...demoDraftAttachments.values()]) {
      if (
        rec.item.account_id === accountId &&
        rec.item.draft_id === sourceDraftId
      ) {
        const newId = `demo-att-${++demoDraftAttSeq}`;
        const blob = demoDraftBlobs.get(demoBlobKey(accountId, rec.item.sha256));
        if (blob) blob.refCount += 1;
        if (rec.originalSha256 && rec.originalSha256 !== rec.item.sha256) {
          const origBlob = demoDraftBlobs.get(
            demoBlobKey(accountId, rec.originalSha256),
          );
          if (origBlob) origBlob.refCount += 1;
        }
        const copyItem: DraftAttachmentItem = {
          ...rec.item,
          id: newId,
          draft_id: targetDraftId,
          created_at: new Date().toISOString(),
        };
        demoDraftAttachments.set(newId, {
          item: copyItem,
          originalSha256: rec.originalSha256,
          createdAtMs: Date.now(),
        });
        cloned.push(copyItem);
      }
    }
    return cloned;
  },

  migrateDraftAttachmentsAccount: async (
    sourceAccountId: string,
    sourceDraftId: string,
    targetAccountId: string,
    targetDraftId: string,
  ): Promise<DraftAttachmentItem[]> => {
    const migrated: DraftAttachmentItem[] = [];
    for (const rec of demoDraftAttachments.values()) {
      if (
        rec.item.account_id === sourceAccountId &&
        rec.item.draft_id === sourceDraftId
      ) {
        if (sourceAccountId !== targetAccountId) {
          const srcBlob = demoDraftBlobs.get(
            demoBlobKey(sourceAccountId, rec.item.sha256),
          );
          if (srcBlob) {
            demoUpsertBlob(targetAccountId, srcBlob.base64, srcBlob.size);
            demoReleaseBlob(sourceAccountId, rec.item.sha256);
          }
          if (rec.originalSha256 && rec.originalSha256 !== rec.item.sha256) {
            const origBlob = demoDraftBlobs.get(
              demoBlobKey(sourceAccountId, rec.originalSha256),
            );
            if (origBlob) {
              demoUpsertBlob(targetAccountId, origBlob.base64, origBlob.size);
              demoReleaseBlob(sourceAccountId, rec.originalSha256);
            }
          }
        }
        rec.item = {
          ...rec.item,
          account_id: targetAccountId,
          draft_id: targetDraftId,
        };
        migrated.push({ ...rec.item });
      }
    }
    return migrated;
  },
};

// ---------------------------------------------------------------------------
// Browser Demo / Vitest Fallback for Phase 3 Send Later & Background Helper
// ---------------------------------------------------------------------------

interface DemoScheduledSendRecord {
  item: OutboxItem;
  request: SendMessageRequest;
  pinnedAttachmentIds: string[];
  previousStatusBeforeCancel?: OutboxItemStatus;
}

const demoScheduledSends = new Map<string, DemoScheduledSendRecord>();
const demoCanceledScheduledSends = new Map<string, DemoScheduledSendRecord>();
let demoScheduledSeq = 0;

function collectPinnedDemoAttachmentIds(): Set<string> {
  const pinned = new Set<string>();
  for (const rec of demoScheduledSends.values()) {
    if (
      rec.item.status === "queued" ||
      rec.item.status === "sending" ||
      rec.item.status === "missed" ||
      rec.item.status === "failed" ||
      rec.item.status === "unknown"
    ) {
      for (const attId of rec.pinnedAttachmentIds) {
        pinned.add(attId);
      }
    }
  }
  return pinned;
}

function resolveDemoAttachmentsForIds(
  accountId: string,
  attachmentIds?: string[],
): DraftAttachmentItem[] {
  if (!attachmentIds || attachmentIds.length === 0) return [];
  const out: DraftAttachmentItem[] = [];
  for (const id of attachmentIds) {
    const rec = demoDraftAttachments.get(id);
    if (rec && rec.item.account_id === accountId) {
      out.push({ ...rec.item });
    }
  }
  return out;
}

function cloneDemoScheduledItem(rec: DemoScheduledSendRecord): OutboxItem {
  const liveAttachments =
    rec.pinnedAttachmentIds.length > 0
      ? resolveDemoAttachmentsForIds(rec.item.account_id, rec.pinnedAttachmentIds)
      : (rec.item.attachments ?? []).map((att) => ({ ...att }));
  const attachments =
    liveAttachments.length > 0
      ? liveAttachments
      : (rec.item.attachments ?? []).map((att) => ({ ...att }));
  const regularCount = attachments.filter((att) => !att.is_inline).length;
  const inlineCount = attachments.filter((att) => att.is_inline).length;
  return {
    ...rec.item,
    to: rec.item.to.map((addr) => ({ ...addr })),
    cc: rec.item.cc.map((addr) => ({ ...addr })),
    bcc: rec.item.bcc.map((addr) => ({ ...addr })),
    attachments,
    attachment_count: rec.item.attachment_count ?? regularCount,
    inline_image_count: rec.item.inline_image_count ?? inlineCount,
  };
}

/** Resets all in-memory demo scheduled sends (useful in Vitest suites). */
export function resetDemoScheduledSends(): void {
  demoScheduledSends.clear();
  demoCanceledScheduledSends.clear();
  demoScheduledSeq = 0;
}

export interface DemoScheduledSendSeed {
  id?: string;
  account_id?: string;
  draft_id?: string | null;
  kind?: "new" | "reply" | "forward";
  to?: { name?: string | null; email: string }[];
  cc?: { name?: string | null; email: string }[];
  bcc?: { name?: string | null; email: string }[];
  subject?: string;
  body_text?: string;
  body_html?: string | null;
  thread_id?: string | null;
  in_reply_to_message_id?: string | null;
  status?: OutboxItemStatus;
  status_detail?: string | null;
  send_at?: string;
  missed_at?: string | null;
  last_error?: string | null;
  error_code?: string | null;
  attachments?: DraftAttachmentItem[];
}

/** Seeds a scheduled send directly into the browser demo store (queued, missed, failed, etc.). */
export function demoSeedScheduledSend(seed: DemoScheduledSendSeed): OutboxItem {
  const nowIso = new Date().toISOString();
  const id = seed.id ?? `demo-sched-${++demoScheduledSeq}`;
  const accountId = seed.account_id ?? BROWSER_DEMO_ACCOUNTS[0].id;
  const to = seed.to ?? [{ name: "Maya Lin", email: "maya.lin@northstar-demo.example" }];
  const cc = seed.cc ?? [];
  const bcc = seed.bcc ?? [];
  const subject = seed.subject ?? "Scheduled follow-up";
  const bodyText = seed.body_text ?? "Following up as discussed.";
  const bodyHtml = seed.body_html ?? null;
  const sendAt =
    seed.send_at ?? new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const attachments = (seed.attachments ?? []).map((att) => ({ ...att }));
  const pinnedAttachmentIds = attachments.map((att) => att.id);
  const status = seed.status ?? "queued";

  const item: OutboxItem = {
    id,
    idempotency_key: `idem-${id}`,
    account_id: accountId,
    draft_id: seed.draft_id ?? null,
    kind: seed.kind ?? "new",
    to,
    cc,
    bcc,
    subject,
    thread_id: seed.thread_id ?? null,
    in_reply_to_message_id: seed.in_reply_to_message_id ?? null,
    status,
    status_detail: seed.status_detail ?? null,
    send_at: sendAt,
    scheduled: true,
    missed_at:
      seed.missed_at !== undefined
        ? seed.missed_at
        : status === "missed"
          ? nowIso
          : null,
    body_text: bodyText,
    body_html: bodyHtml,
    attachments,
    attempts: status === "failed" ? 1 : 0,
    last_error: seed.last_error ?? null,
    error_code: seed.error_code ?? null,
    attachment_count: attachments.filter((a) => !a.is_inline).length,
    inline_image_count: attachments.filter((a) => a.is_inline).length,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const request: SendMessageRequest = {
    account_id: accountId,
    to,
    cc,
    bcc,
    subject,
    body_text: bodyText,
    body_html: bodyHtml,
    in_reply_to_message_id: seed.in_reply_to_message_id ?? null,
    thread_id: seed.thread_id ?? null,
    ...(pinnedAttachmentIds.length > 0
      ? { attachment_ids: pinnedAttachmentIds }
      : {}),
    user_confirmed_send: true,
  };

  const rec: DemoScheduledSendRecord = {
    item,
    request,
    pinnedAttachmentIds,
  };
  demoScheduledSends.set(id, rec);
  return cloneDemoScheduledItem(rec);
}

/** Queues a scheduled send in the browser demo store, pinning its draft attachments. */
export async function demoQueueScheduledSend(
  req: QueuedSendRequest,
): Promise<QueueSendResult> {
  if (req.user_confirmed_send !== true) {
    throw new Error("queueSend requires explicit user_confirmed_send === true");
  }
  if (!req.send_at) {
    throw new Error("Scheduled sends require send_at");
  }
  const validation = validateCustomScheduleTime(new Date(req.send_at));
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  const nowIso = new Date().toISOString();
  const id = `demo-sched-${++demoScheduledSeq}`;
  const idempotencyKey = req.idempotency_key?.trim() || `idem-${id}`;
  const pinnedIds = [...(req.attachment_ids ?? [])];
  const resolvedAttachments = resolveDemoAttachmentsForIds(
    req.account_id,
    pinnedIds,
  );

  const item: OutboxItem = {
    id,
    idempotency_key: idempotencyKey,
    account_id: req.account_id,
    draft_id: req.draft_id ?? null,
    kind: req.kind ?? "new",
    to: req.to.map((addr) => ({ ...addr })),
    cc: req.cc.map((addr) => ({ ...addr })),
    bcc: req.bcc.map((addr) => ({ ...addr })),
    subject: req.subject,
    thread_id: req.thread_id ?? null,
    in_reply_to_message_id: req.in_reply_to_message_id ?? null,
    status: "queued",
    status_detail: null,
    send_at: validation.sendAtIso,
    scheduled: true,
    missed_at: null,
    body_text: req.body_text,
    body_html: req.body_html ?? null,
    attachments: resolvedAttachments,
    attempts: 0,
    last_error: null,
    error_code: null,
    attachment_count: resolvedAttachments.filter((a) => !a.is_inline).length,
    inline_image_count: resolvedAttachments.filter((a) => a.is_inline).length,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const request: SendMessageRequest = {
    account_id: req.account_id,
    to: req.to.map((addr) => ({ ...addr })),
    cc: req.cc.map((addr) => ({ ...addr })),
    bcc: req.bcc.map((addr) => ({ ...addr })),
    subject: req.subject,
    body_text: req.body_text,
    body_html: req.body_html ?? null,
    in_reply_to_message_id: req.in_reply_to_message_id ?? null,
    thread_id: req.thread_id ?? null,
    ...(pinnedIds.length > 0 ? { attachment_ids: pinnedIds } : {}),
    user_confirmed_send: true,
  };

  demoScheduledSends.set(id, {
    item,
    request,
    pinnedAttachmentIds: pinnedIds,
  });

  return {
    id,
    idempotency_key: idempotencyKey,
    status: "queued",
    delay_seconds: 0,
    send_at: validation.sendAtIso,
    send_result: null,
    scheduled: true,
  };
}

/** Browser demo `queueSend` adapter supporting both Send Later (`scheduled: true`) and immediate sends. */
export async function browserFallbackQueueSend(
  req: QueuedSendRequest,
): Promise<QueueSendResult> {
  if (req.scheduled || req.send_at) {
    return demoQueueScheduledSend(req);
  }
  const sendResult = await browserFallbackSendMessage(req);
  return {
    id: null,
    idempotency_key: req.idempotency_key?.trim() || `idem-demo-${Date.now()}`,
    status: "sent",
    delay_seconds: 0,
    send_at: sendResult.sent_at,
    send_result: sendResult,
    scheduled: false,
  };
}

export async function demoListScheduledSends(
  accountId?: string | null,
): Promise<OutboxItem[]> {
  const items: OutboxItem[] = [];
  for (const rec of demoScheduledSends.values()) {
    if (accountId && rec.item.account_id !== accountId) continue;
    items.push(cloneDemoScheduledItem(rec));
  }
  items.sort((a, b) => {
    const tDiff = Date.parse(a.send_at) - Date.parse(b.send_at);
    if (tDiff !== 0) return tDiff;
    const cDiff = Date.parse(a.created_at) - Date.parse(b.created_at);
    if (cDiff !== 0) return cDiff;
    return a.id.localeCompare(b.id);
  });
  return items;
}

export async function demoRescheduleQueuedSend(
  id: string,
  sendAt: string,
): Promise<OutboxItem> {
  const rec = demoScheduledSends.get(id);
  if (!rec) {
    throw new Error("Scheduled message not found");
  }
  if (rec.item.status === "sending") {
    throw new Error("Already sending");
  }
  const validation = validateCustomScheduleTime(new Date(sendAt));
  if (!validation.valid) {
    throw new Error(validation.error);
  }
  rec.item = {
    ...rec.item,
    status: "queued",
    send_at: validation.sendAtIso,
    missed_at: null,
    status_detail: null,
    last_error: null,
    error_code: null,
    updated_at: new Date().toISOString(),
  };
  return cloneDemoScheduledItem(rec);
}

export async function demoCancelScheduledSend(
  id: string,
): Promise<UndoQueuedSendResult> {
  const rec = demoScheduledSends.get(id);
  if (!rec) {
    throw new Error("Scheduled message not found");
  }
  if (rec.item.status === "sending") {
    throw new Error("Already sending");
  }
  const snapshot = cloneDemoScheduledItem(rec);
  demoScheduledSends.delete(id);
  demoCanceledScheduledSends.set(id, {
    ...rec,
    previousStatusBeforeCancel: rec.item.status,
  });

  return {
    id: rec.item.id,
    account_id: rec.item.account_id,
    draft_id: rec.item.draft_id ?? null,
    kind: rec.item.kind,
    request: {
      ...rec.request,
      to: rec.request.to.map((addr) => ({ ...addr })),
      cc: rec.request.cc.map((addr) => ({ ...addr })),
      bcc: rec.request.bcc.map((addr) => ({ ...addr })),
      ...(rec.request.attachment_ids
        ? { attachment_ids: [...rec.request.attachment_ids] }
        : {}),
    },
    attachments: snapshot.attachments ?? [],
    last_error: rec.item.last_error ?? null,
    scheduled: true,
    send_at: rec.item.send_at,
  };
}

export async function demoRestoreCanceledScheduledSend(
  id: string,
  sendAt?: string | null,
): Promise<OutboxItem> {
  const rec = demoCanceledScheduledSends.get(id);
  if (!rec) {
    throw new Error("Canceled scheduled message not found");
  }
  let nextSendAt = rec.item.send_at;
  let nextStatus: OutboxItemStatus = "queued";
  if (sendAt) {
    const validation = validateCustomScheduleTime(new Date(sendAt));
    if (!validation.valid) {
      throw new Error(validation.error);
    }
    nextSendAt = validation.sendAtIso;
    nextStatus = "queued";
  } else if (rec.previousStatusBeforeCancel === "missed" || rec.item.missed_at) {
    nextStatus = "missed";
  } else if (rec.previousStatusBeforeCancel === "failed" || rec.item.last_error) {
    nextStatus = "failed";
  }

  const restored: DemoScheduledSendRecord = {
    ...rec,
    item: {
      ...rec.item,
      status: nextStatus,
      send_at: nextSendAt,
      updated_at: new Date().toISOString(),
    },
  };
  demoCanceledScheduledSends.delete(id);
  demoScheduledSends.set(id, restored);
  return cloneDemoScheduledItem(restored);
}

export async function demoSendScheduledNow(
  id: string,
): Promise<SendQueuedNowResult> {
  const rec = demoScheduledSends.get(id);
  if (!rec) {
    throw new Error("Scheduled message not found");
  }
  if (rec.item.status !== "queued" && rec.item.status !== "missed") {
    throw new Error("Message cannot be sent right now");
  }
  const sendResult = await browserFallbackSendMessage(rec.request);
  demoScheduledSends.delete(id);
  return {
    id: rec.item.id,
    idempotency_key: rec.item.idempotency_key,
    status: "sent",
    send_result: sendResult,
    error: null,
  };
}

// Background send helper demo state
let demoHelperEnabled = true;
let demoHelperOsDisabled = false;

function buildDemoHelperStatus(): BackgroundSendHelperStatus {
  const platform = getPlatform();
  if (demoHelperOsDisabled) {
    return {
      platform,
      enabled: demoHelperEnabled,
      state: "disabled_in_os",
      registered: false,
      os_disabled: true,
      detail:
        platform === "windows"
          ? "Disabled in Windows Startup Apps / Task Scheduler."
          : "Disabled in macOS Login Items.",
    };
  }
  if (!demoHelperEnabled) {
    return {
      platform,
      enabled: false,
      state: "disabled_by_user",
      registered: false,
      os_disabled: false,
      detail: null,
    };
  }
  return {
    platform,
    enabled: true,
    state: "registered",
    registered: true,
    os_disabled: false,
    detail: null,
  };
}

export function setDemoBackgroundHelperOsDisabled(disabled: boolean): void {
  demoHelperOsDisabled = disabled;
}

export function resetDemoBackgroundHelper(): void {
  demoHelperEnabled = true;
  demoHelperOsDisabled = false;
}

export const browserFallbackBackgroundHelperApi = {
  getStatus: async (): Promise<BackgroundSendHelperStatus> =>
    buildDemoHelperStatus(),
  setEnabled: async (enabled: boolean): Promise<BackgroundSendHelperStatus> => {
    demoHelperEnabled = enabled;
    return buildDemoHelperStatus();
  },
  openOsSettings: async (): Promise<void> => {
    return;
  },
  setDemoBackgroundHelperOsDisabled,
  resetDemoBackgroundHelper,
};

// ---------------------------------------------------------------------------
// Phase 4: Draft sync demo fallback & deterministic test fixture helpers
// ---------------------------------------------------------------------------

function buildDefaultDemoDraftSyncAccounts(): AccountDraftSyncSetting[] {
  return BROWSER_DEMO_ACCOUNTS.map((account) => ({
    account_id: account.id,
    email: account.email,
    provider: account.provider,
    supported: account.provider === "gmail",
    enabled: account.provider === "gmail",
    notice_seen: true,
    updated_at: NOW_ISO,
  }));
}

let demoDraftSyncDisclosureShown = true;
let demoDraftSyncAccounts: AccountDraftSyncSetting[] =
  buildDefaultDemoDraftSyncAccounts();
let demoDraftSyncSimulated = false;
let demoDraftSyncOffline = false;
let demoDraftSyncAuthErrors = new Set<string>();
let demoDraftSyncMaxEncodedBytes = MAX_ENCODED_MESSAGE_BYTES;
let demoDraftSyncSeq = 0;
const demoRemoteGmailDrafts = new Map<string, Map<string, PulledGmailDraft>>();

function cloneDraftSyncState(): DraftSyncState {
  return {
    disclosure_shown: demoDraftSyncDisclosureShown,
    accounts: demoDraftSyncAccounts.map((acc) => ({ ...acc })),
  };
}

function clonePulledGmailDraft(draft: PulledGmailDraft): PulledGmailDraft {
  return {
    ...draft,
    to: draft.to.map((addr) => ({ ...addr })),
    cc: draft.cc.map((addr) => ({ ...addr })),
    bcc: draft.bcc.map((addr) => ({ ...addr })),
    ...(draft.references ? { references: [...draft.references] } : {}),
    attachments: draft.attachments.map((att) => ({ ...att })),
  };
}

function getDemoAccountRemoteMap(
  accountId: string,
): Map<string, PulledGmailDraft> {
  let map = demoRemoteGmailDrafts.get(accountId);
  if (!map) {
    map = new Map<string, PulledGmailDraft>();
    demoRemoteGmailDrafts.set(accountId, map);
  }
  return map;
}

export interface DemoDraftSyncConfigOptions {
  disclosureShown?: boolean;
  accounts?: AccountDraftSyncSetting[];
  simulateRemote?: boolean;
  offline?: boolean;
  authErrorAccountIds?: string[];
  maxEncodedBytes?: number;
}

export function resetDemoDraftSync(): void {
  demoDraftSyncDisclosureShown = true;
  demoDraftSyncAccounts = buildDefaultDemoDraftSyncAccounts();
  demoDraftSyncSimulated = false;
  demoDraftSyncOffline = false;
  demoDraftSyncAuthErrors = new Set<string>();
  demoDraftSyncMaxEncodedBytes = MAX_ENCODED_MESSAGE_BYTES;
  demoDraftSyncSeq = 0;
  demoRemoteGmailDrafts.clear();
}

export function configureDemoDraftSync(
  options: DemoDraftSyncConfigOptions,
): DraftSyncState {
  if (options.disclosureShown !== undefined) {
    demoDraftSyncDisclosureShown = options.disclosureShown;
  }
  if (options.accounts !== undefined) {
    demoDraftSyncAccounts = options.accounts.map((acc) => ({ ...acc }));
  }
  if (options.simulateRemote !== undefined) {
    demoDraftSyncSimulated = options.simulateRemote;
  }
  if (options.offline !== undefined) {
    demoDraftSyncOffline = options.offline;
  }
  if (options.authErrorAccountIds !== undefined) {
    demoDraftSyncAuthErrors = new Set(options.authErrorAccountIds);
  }
  if (options.maxEncodedBytes !== undefined) {
    demoDraftSyncMaxEncodedBytes = options.maxEncodedBytes;
  }
  return cloneDraftSyncState();
}

export function seedDemoRemoteGmailDraft(
  accountId: string,
  draft: PulledGmailDraft,
): void {
  demoDraftSyncSimulated = true;
  getDemoAccountRemoteMap(accountId).set(
    draft.gmail_draft_id,
    clonePulledGmailDraft(draft),
  );
}

export function removeDemoRemoteGmailDraft(
  accountId: string,
  gmailDraftId: string,
): boolean {
  const map = demoRemoteGmailDrafts.get(accountId);
  if (!map) return false;
  return map.delete(gmailDraftId);
}

export function getDemoRemoteGmailDrafts(
  accountId: string,
): PulledGmailDraft[] {
  const map = demoRemoteGmailDrafts.get(accountId);
  if (!map) return [];
  return Array.from(map.values()).map(clonePulledGmailDraft);
}

export const browserFallbackDraftSyncApi = {
  getDraftSyncState: async (): Promise<DraftSyncState> => cloneDraftSyncState(),

  completeDraftSyncDisclosure: async (
    accountOverrides: AccountDraftSyncOverride[],
  ): Promise<DraftSyncState> => {
    const overrideMap = new Map(
      accountOverrides.map((ov) => [ov.account_id, Boolean(ov.enabled)]),
    );
    const nowIso = new Date().toISOString();
    demoDraftSyncDisclosureShown = true;
    demoDraftSyncAccounts = demoDraftSyncAccounts.map((acc) => {
      if (!acc.supported) {
        return { ...acc, enabled: false, notice_seen: true, updated_at: nowIso };
      }
      const nextEnabled = overrideMap.has(acc.account_id)
        ? Boolean(overrideMap.get(acc.account_id))
        : acc.enabled;
      return {
        ...acc,
        enabled: nextEnabled,
        notice_seen: true,
        updated_at: nowIso,
      };
    });
    return cloneDraftSyncState();
  },

  setAccountDraftSync: async (
    accountId: string,
    enabled: boolean,
  ): Promise<DraftSyncState> => {
    const nowIso = new Date().toISOString();
    demoDraftSyncAccounts = demoDraftSyncAccounts.map((acc) => {
      if (acc.account_id !== accountId) return acc;
      if (!acc.supported) {
        return { ...acc, enabled: false, updated_at: nowIso };
      }
      return { ...acc, enabled: Boolean(enabled), updated_at: nowIso };
    });
    return cloneDraftSyncState();
  },

  dismissAccountDraftSyncNotice: async (
    accountId: string,
  ): Promise<DraftSyncState> => {
    const nowIso = new Date().toISOString();
    demoDraftSyncAccounts = demoDraftSyncAccounts.map((acc) =>
      acc.account_id === accountId
        ? { ...acc, notice_seen: true, updated_at: nowIso }
        : acc,
    );
    return cloneDraftSyncState();
  },

  pushGmailDraft: async (
    req: PushGmailDraftRequest,
  ): Promise<PushGmailDraftResult> => {
    if (!demoDraftSyncSimulated) {
      return {
        ok: false,
        skipped: true,
        recreated: false,
        error_code: "unsupported_provider",
        error_message: null,
      };
    }
    if (!demoDraftSyncDisclosureShown) {
      return {
        ok: false,
        skipped: true,
        recreated: false,
        error_code: "disclosure_pending",
        error_message: null,
      };
    }
    const account = demoDraftSyncAccounts.find(
      (a) => a.account_id === req.account_id,
    );
    if (!account || !account.supported || account.provider !== "gmail") {
      return {
        ok: false,
        skipped: true,
        recreated: false,
        error_code: "unsupported_provider",
        error_message: null,
      };
    }
    if (!account.enabled) {
      return {
        ok: false,
        skipped: true,
        recreated: false,
        error_code: "sync_disabled",
        error_message: null,
      };
    }
    if (demoDraftSyncOffline) {
      return {
        ok: false,
        skipped: false,
        recreated: false,
        error_code: "offline",
        error_message: "Offline",
      };
    }
    if (demoDraftSyncAuthErrors.has(req.account_id)) {
      return {
        ok: false,
        skipped: false,
        recreated: false,
        error_code: "auth_error",
        error_message: "Sign in again to sync drafts.",
      };
    }

    const resolvedAttachments = resolveDemoAttachmentsForIds(
      req.account_id,
      req.attachment_ids ?? [],
    );
    const partsEncodedBytes = resolvedAttachments.reduce(
      (sum, item) => sum + item.encoded_size,
      0,
    );
    const encodedSize = estimateMessageEncodedBytes({
      bodyText: req.body_text,
      bodyHtml: req.body_html ?? null,
      partsEncodedBytes,
    });
    if (encodedSize > demoDraftSyncMaxEncodedBytes) {
      return {
        ok: false,
        skipped: false,
        recreated: false,
        encoded_size_bytes: encodedSize,
        error_code: "too_large",
        error_message: "Too large to sync to Gmail",
      };
    }

    const remoteMap = getDemoAccountRemoteMap(req.account_id);
    const requestedDraftId = req.gmail_draft_id?.trim() || null;
    const existed = requestedDraftId ? remoteMap.has(requestedDraftId) : false;
    const recreated = Boolean(requestedDraftId && !existed);
    const gmailDraftId =
      existed && requestedDraftId
        ? requestedDraftId
        : `demo-gdraft-${++demoDraftSyncSeq}`;
    const gmailMessageId = `demo-gmsg-${++demoDraftSyncSeq}`;
    const nowMs = Date.now();

    remoteMap.set(gmailDraftId, {
      gmail_draft_id: gmailDraftId,
      gmail_message_id: gmailMessageId,
      gmail_thread_id: req.thread_id ?? null,
      local_thread_id: req.thread_id ?? null,
      to: req.to.map((addr) => ({ ...addr })),
      cc: req.cc.map((addr) => ({ ...addr })),
      bcc: req.bcc.map((addr) => ({ ...addr })),
      subject: req.subject,
      in_reply_to: req.in_reply_to_message_id ?? null,
      references: req.references ? [...req.references] : [],
      body_text: req.body_text,
      body_html: req.body_html ?? null,
      updated_at_ms: nowMs,
      storage_draft_id: `remote:${gmailDraftId}`,
      attachments: resolvedAttachments,
    });

    return {
      ok: true,
      skipped: false,
      gmail_draft_id: gmailDraftId,
      gmail_message_id: gmailMessageId,
      gmail_thread_id: req.thread_id ?? null,
      recreated,
      synced_at_ms: nowMs,
      encoded_size_bytes: encodedSize,
      error_code: null,
      error_message: null,
    };
  },

  pullGmailDrafts: async (
    req: PullGmailDraftsRequest,
  ): Promise<PullGmailDraftsResult> => {
    if (!demoDraftSyncSimulated) {
      return {
        ok: false,
        skipped: true,
        account_id: req.account_id,
        remote_draft_ids: [],
        updated_drafts: [],
        error_code: "unsupported_provider",
        error_message: null,
      };
    }
    if (!demoDraftSyncDisclosureShown) {
      return {
        ok: false,
        skipped: true,
        account_id: req.account_id,
        remote_draft_ids: [],
        updated_drafts: [],
        error_code: "disclosure_pending",
        error_message: null,
      };
    }
    const account = demoDraftSyncAccounts.find(
      (a) => a.account_id === req.account_id,
    );
    if (!account || !account.supported || account.provider !== "gmail") {
      return {
        ok: false,
        skipped: true,
        account_id: req.account_id,
        remote_draft_ids: [],
        updated_drafts: [],
        error_code: "unsupported_provider",
        error_message: null,
      };
    }
    if (!account.enabled) {
      return {
        ok: false,
        skipped: true,
        account_id: req.account_id,
        remote_draft_ids: [],
        updated_drafts: [],
        error_code: "sync_disabled",
        error_message: null,
      };
    }
    if (demoDraftSyncOffline) {
      return {
        ok: false,
        skipped: false,
        account_id: req.account_id,
        remote_draft_ids: [],
        updated_drafts: [],
        error_code: "offline",
        error_message: "Offline",
      };
    }
    if (demoDraftSyncAuthErrors.has(req.account_id)) {
      return {
        ok: false,
        skipped: false,
        account_id: req.account_id,
        remote_draft_ids: [],
        updated_drafts: [],
        error_code: "auth_error",
        error_message: "Sign in again to sync drafts.",
      };
    }

    const remoteMap = getDemoAccountRemoteMap(req.account_id);
    const remoteDraftIds = Array.from(remoteMap.keys());
    const updatedDrafts: PulledGmailDraft[] = [];
    for (const draft of remoteMap.values()) {
      const knownMsgId = req.known_draft_message_ids[draft.gmail_draft_id];
      if (knownMsgId && knownMsgId === draft.gmail_message_id) {
        continue;
      }
      updatedDrafts.push(clonePulledGmailDraft(draft));
    }

    return {
      ok: true,
      skipped: false,
      account_id: req.account_id,
      remote_draft_ids: remoteDraftIds,
      updated_drafts: updatedDrafts,
      error_code: null,
      error_message: null,
    };
  },

  deleteGmailDraft: async (
    accountId: string,
    gmailDraftId: string,
  ): Promise<boolean> => {
    if (!demoDraftSyncSimulated || !demoDraftSyncDisclosureShown) {
      return false;
    }
    const account = demoDraftSyncAccounts.find(
      (a) => a.account_id === accountId,
    );
    if (!account || !account.supported || !account.enabled) {
      return false;
    }
    if (demoDraftSyncOffline || demoDraftSyncAuthErrors.has(accountId)) {
      return false;
    }
    return removeDemoRemoteGmailDraft(accountId, gmailDraftId);
  },

  resetDemoDraftSync,
  configureDemoDraftSync,
  seedDemoRemoteGmailDraft,
  removeDemoRemoteGmailDraft,
  getDemoRemoteGmailDrafts,
};

function demoLocalIso(dayOffset: number, hour: number, minute = 0): string {
  const now = new Date();
  const d = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + dayOffset,
    hour,
    minute,
    0,
    0,
  );
  return d.toISOString();
}

export const BROWSER_DEMO_CALENDARS: Calendar[] = [
  {
    id: "cal-demo-work",
    account_id: "demo-gmail",
    space_id: null,
    provider: "local",
    provider_calendar_id: null,
    name: "Product & Engineering",
    color_preset: "cobalt",
    is_primary: true,
    is_visible: true,
    is_read_only: false,
    is_local_only: true,
    sync_token: null,
    sort_order: 0,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "cal-demo-releases",
    account_id: "demo-gmail",
    space_id: null,
    provider: "local",
    provider_calendar_id: null,
    name: "Release Windows",
    color_preset: "violet",
    is_primary: false,
    is_visible: true,
    is_read_only: false,
    is_local_only: true,
    sync_token: null,
    sort_order: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "cal-demo-personal",
    account_id: null,
    space_id: null,
    provider: "local",
    provider_calendar_id: null,
    name: "Personal",
    color_preset: "emerald",
    is_primary: false,
    is_visible: true,
    is_read_only: false,
    is_local_only: true,
    sync_token: null,
    sort_order: 2,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "cal-demo-focus",
    account_id: null,
    space_id: null,
    provider: "local",
    provider_calendar_id: null,
    name: "Focus & Local Only",
    color_preset: "amber",
    is_primary: false,
    is_visible: true,
    is_read_only: false,
    is_local_only: true,
    sync_token: null,
    sort_order: 3,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

export function createBrowserDemoCalendarEvents(): CalendarEvent[] {
  const nowIso = new Date().toISOString();
  return [
    {
      id: "cal-ev-1",
      calendar_id: "cal-demo-work",
      uid: "demo-ev-1@example.com",
      provider_event_id: null,
      title: "Design System Critique",
      description: "Walk through Smoked Glass calendar grid, dual timezones, and Share Times.",
      location: "Studio B",
      video_url: "https://meet.google.com/abc-defg-hij",
      start_at: demoLocalIso(0, 10, 0),
      end_at: demoLocalIso(0, 11, 0),
      timezone: "UTC",
      is_all_day: false,
      rrule: null,
      status: "confirmed",
      self_rsvp: "accepted",
      organizer_email: "maya@example.com",
      organizer_name: "Maya Lin",
      linked_thread_id: BROWSER_DEMO_THREADS[0]?.id ?? null,
      is_timeblock: false,
      attendees: [
        {
          id: "att-1",
          event_id: "cal-ev-1",
          email: "maya@example.com",
          display_name: "Maya Lin",
          rsvp_status: "accepted",
          is_optional: false,
          is_organizer: true,
        },
        {
          id: "att-2",
          event_id: "cal-ev-1",
          email: "devon@example.com",
          display_name: "Devon Park",
          rsvp_status: "accepted",
          is_optional: false,
          is_organizer: false,
        },
        {
          id: "att-3",
          event_id: "cal-ev-1",
          email: "sam@example.com",
          display_name: "Sam Rivera",
          rsvp_status: "needs_action",
          is_optional: true,
          is_organizer: false,
        },
      ],
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "cal-ev-2",
      calendar_id: "cal-demo-focus",
      uid: "demo-ev-2@example.com",
      provider_event_id: null,
      title: "Reply: SQLCipher & CalDAV Checklist",
      description: "Timeblocked directly from Needs Reply.",
      location: null,
      video_url: null,
      start_at: demoLocalIso(0, 12, 0),
      end_at: demoLocalIso(0, 12, 45),
      timezone: "UTC",
      is_all_day: false,
      rrule: null,
      status: "confirmed",
      self_rsvp: "accepted",
      organizer_email: null,
      organizer_name: null,
      linked_thread_id: BROWSER_DEMO_THREADS[1]?.id ?? null,
      is_timeblock: true,
      attendees: [],
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "cal-ev-3",
      calendar_id: "cal-demo-work",
      uid: "demo-ev-3@example.com",
      provider_event_id: null,
      title: "Q4 Motion & Calendar Spec Review",
      description: "Pending invite from Maya Lin (.ics attachment).",
      location: null,
      video_url: "https://meet.google.com/q4-motion-spec",
      start_at: demoLocalIso(0, 14, 0),
      end_at: demoLocalIso(0, 14, 45),
      timezone: "UTC",
      is_all_day: false,
      rrule: null,
      status: "confirmed",
      self_rsvp: "needs_action",
      organizer_email: "maya@example.com",
      organizer_name: "Maya Lin",
      linked_thread_id: BROWSER_DEMO_THREADS[0]?.id ?? null,
      is_timeblock: false,
      attendees: [
        {
          id: "att-4",
          event_id: "cal-ev-3",
          email: "maya@example.com",
          display_name: "Maya Lin",
          rsvp_status: "accepted",
          is_optional: false,
          is_organizer: true,
        },
      ],
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "cal-ev-4",
      calendar_id: "cal-demo-releases",
      uid: "demo-ev-4@example.com",
      provider_event_id: null,
      title: "Release Readiness Cut",
      description: "Verify macOS & Windows CI artifacts and release notes.",
      location: null,
      video_url: null,
      start_at: demoLocalIso(1, 11, 0),
      end_at: demoLocalIso(1, 12, 0),
      timezone: "UTC",
      is_all_day: false,
      rrule: null,
      status: "tentative",
      self_rsvp: "tentative",
      organizer_email: "devon@example.com",
      organizer_name: "Devon Park",
      linked_thread_id: null,
      is_timeblock: false,
      attendees: [],
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "cal-ev-5",
      calendar_id: "cal-demo-personal",
      uid: "demo-ev-5@example.com",
      provider_event_id: null,
      title: "Coffee with Sam",
      description: "Catch up on Q1 plans.",
      location: "Blue Bottle Coffee",
      video_url: null,
      start_at: demoLocalIso(1, 15, 0),
      end_at: demoLocalIso(1, 15, 45),
      timezone: "UTC",
      is_all_day: false,
      rrule: null,
      status: "confirmed",
      self_rsvp: "accepted",
      organizer_email: null,
      organizer_name: null,
      linked_thread_id: null,
      is_timeblock: false,
      attendees: [],
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: "cal-ev-6",
      calendar_id: "cal-demo-releases",
      uid: "demo-ev-6@example.com",
      provider_event_id: null,
      title: "Release Freeze Window",
      description: "All-day freeze before tag.",
      location: null,
      video_url: null,
      start_at: demoLocalIso(-1, 0, 0),
      end_at: demoLocalIso(0, 0, 0),
      timezone: "UTC",
      is_all_day: true,
      rrule: null,
      status: "confirmed",
      self_rsvp: "accepted",
      organizer_email: null,
      organizer_name: null,
      linked_thread_id: null,
      is_timeblock: false,
      attendees: [],
      created_at: nowIso,
      updated_at: nowIso,
    },
  ];
}
