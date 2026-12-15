import type {
  Account,
  AccountTabSource,
  AppConfig,
  AttachmentInfo,
  AttachmentSaveResult,
  ConnectImapAccountResult,
  DraftRequest,
  DraftResponse,
  FetchedThread,
  ImapAccountConfig,
  ImapConnectionParams,
  ImapConnectionTestResult,
  NetworkLogEntry,
  Operation,
  ReconnectImapAccountRequest,
  ReconnectImapAccountResult,
  SenderBundlePref,
  SenderRule,
  SendMessageRequest,
  SendResult,
  SwitchAccountToAppPasswordRequest,
  SwitchAccountToAppPasswordResult,
  Thread,
  UpsertSenderRuleRequest,
} from "./contracts/types";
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
    needs_reply: true,
    needs_reply_source: "allowlist",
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
    needs_reply: true,
    needs_reply_source: "allowlist",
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
    id: "rule-demo-allow-swappa",
    account_id: null,
    sender_key: "swappa.com",
    subject_pattern: "buyer comment|new comment|new offer",
    category_id: "needs-reply",
    source: "allowlist",
    hit_count: 3,
    last_used_at: NOW_EPOCH - 3600,
    created_at: NOW_EPOCH - 86400 * 7,
  },
  {
    id: "rule-demo-allow-docusign",
    account_id: null,
    sender_key: "docusign.net",
    subject_pattern: "please docusign|please sign|signature requested|!completed|!signed",
    category_id: "needs-reply",
    source: "allowlist",
    hit_count: 2,
    last_used_at: NOW_EPOCH - 5400,
    created_at: NOW_EPOCH - 86400 * 7,
  },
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
  const allowlist = activeRules.find(
    (r) =>
      r.source === "allowlist" &&
      r.category_id.replace(/^cat-/, "") === "needs-reply" &&
      matchesDemoSenderRule(r, thread, selfEmails),
  );
  if (allowlist) {
    needsReply = true;
    needsReplySource = "allowlist";
  } else {
    const isAutomatedRelaySender =
      /(?:^|[._+-])(?:no-?reply|donotreply|do-not-reply|mailer-daemon|dse)(?:@|$)/.test(
        senderEmail,
      ) ||
      /(?:^|\.)(?:docusign\.(?:net|com)|swappa\.com|hellosign\.com|dropboxsign\.com|adobesign\.com|echosign\.com|pandadoc\.com|signnow\.com)$/.test(
        senderDomain,
      );
    if (!isAutomatedRelaySender && /\?|confirm|reply|review/.test(text)) {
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
