//! Centralized configuration tables for the deterministic classifier rule engine.
//!
//! Keeping sender domains, no-reply patterns, relay allowlist defaults, and category
//! keyword lists in one module prevents rule drift and makes tuning or auditing easy.
//! Contains ZERO real personal sender addresses or real mail content.

use crate::rules::SenderRuleSpec;

pub const CAT_PRIMARY: &str = "primary";
pub const CAT_NEEDS_REPLY: &str = "needs-reply";
pub const CAT_SOCIAL: &str = "social";
pub const CAT_PROMOTIONS: &str = "promotions";
pub const CAT_UPDATES: &str = "updates";
pub const CAT_FORUMS: &str = "forums";
pub const CAT_RECEIPTS: &str = "receipts";
pub const CAT_SHIPPING: &str = "shipping";
pub const CAT_SECURITY: &str = "security";
pub const CAT_NOTIFICATIONS: &str = "notifications";
pub const CAT_SPAM: &str = "spam";

/// Legacy retired category slug retained ONLY for historical baseline comparison in the eval harness.
/// Never emitted by the active classifier or sent to any classification model.
pub const CAT_NEWSLETTERS: &str = "newsletters";

/// The 5 top-level split-inbox tabs (matching Gmail's 5 inbox categories).
pub const TOP_LEVEL_TABS: [&str; 5] = [
    CAT_PRIMARY,
    CAT_SOCIAL,
    CAT_PROMOTIONS,
    CAT_UPDATES,
    CAT_FORUMS,
];

/// Valid labels sent to a model in fallback mode (5 top-level tabs + spam quarantine).
/// Never includes `newsletters`, `important`, or `needs-reply`.
pub const FALLBACK_MODEL_LABELS: [&str; 6] = [
    CAT_PRIMARY,
    CAT_SOCIAL,
    CAT_PROMOTIONS,
    CAT_UPDATES,
    CAT_FORUMS,
    CAT_SPAM,
];

/// The exact 4 Updates sub-labels (no sub-labels exist outside Updates).
pub const UPDATES_SUB_LABELS: [&str; 4] = [
    CAT_RECEIPTS,
    CAT_SHIPPING,
    CAT_SECURITY,
    CAT_NOTIFICATIONS,
];

/// All active category slugs (5 top-level tabs + cross-category Needs Reply view +
/// 4 Updates sub-labels + Spam quarantine). Excludes retired `important` and `newsletters`.
pub const ALL_CATEGORIES: [&str; 11] = [
    CAT_PRIMARY,
    CAT_NEEDS_REPLY,
    CAT_SOCIAL,
    CAT_PROMOTIONS,
    CAT_UPDATES,
    CAT_FORUMS,
    CAT_RECEIPTS,
    CAT_SHIPPING,
    CAT_SECURITY,
    CAT_NOTIFICATIONS,
    CAT_SPAM,
];

/// Gmail system category label IDs.
pub const GMAIL_CATEGORY_PERSONAL: &str = "CATEGORY_PERSONAL";
pub const GMAIL_CATEGORY_SOCIAL: &str = "CATEGORY_SOCIAL";
pub const GMAIL_CATEGORY_PROMOTIONS: &str = "CATEGORY_PROMOTIONS";
pub const GMAIL_CATEGORY_UPDATES: &str = "CATEGORY_UPDATES";
pub const GMAIL_CATEGORY_FORUMS: &str = "CATEGORY_FORUMS";

pub const GMAIL_CATEGORY_LABELS: [&str; 5] = [
    GMAIL_CATEGORY_PERSONAL,
    GMAIL_CATEGORY_SOCIAL,
    GMAIL_CATEGORY_PROMOTIONS,
    GMAIL_CATEGORY_UPDATES,
    GMAIL_CATEGORY_FORUMS,
];

/// Maps a Gmail `CATEGORY_*` label ID into its corresponding top-level tab slug.
pub fn gmail_category_label_to_tab(label: &str) -> Option<&'static str> {
    match label.trim().to_ascii_uppercase().as_str() {
        "CATEGORY_PERSONAL" => Some(CAT_PRIMARY),
        "CATEGORY_SOCIAL" => Some(CAT_SOCIAL),
        "CATEGORY_PROMOTIONS" => Some(CAT_PROMOTIONS),
        "CATEGORY_UPDATES" => Some(CAT_UPDATES),
        "CATEGORY_FORUMS" => Some(CAT_FORUMS),
        _ => None,
    }
}

/// Returns `true` if `slug` is one of the 5 top-level tabs (`primary`, `social`, `promotions`, `updates`, `forums`).
pub fn is_top_level_tab(slug: &str) -> bool {
    normalize_top_level_tab(slug).is_some()
        && !matches!(
            slug.trim().to_ascii_lowercase().strip_prefix("cat-").unwrap_or(&slug.trim().to_ascii_lowercase()),
            "newsletters" | "newsletter" | "important"
        )
}

/// Returns `true` if `slug` is one of the 4 Updates sub-labels (`receipts`, `shipping`, `security`, `notifications`).
pub fn is_updates_sub_label(slug: &str) -> bool {
    normalize_updates_sub_label(slug).is_some()
}

/// Normalizes a category slug, `cat-*` ID, Gmail `CATEGORY_*` label, or display label into a
/// canonical active slug. Maps retired `newsletters` -> `promotions`. Never returns `newsletters`
/// or `important`.
pub fn normalize_category_slug(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim().to_ascii_lowercase();
    let stripped = trimmed.strip_prefix("cat-").unwrap_or(&trimmed);
    match stripped {
        "primary" | "personal" | "category_personal" => Some(CAT_PRIMARY),
        "needs-reply" | "needs_reply" | "needs reply" => Some(CAT_NEEDS_REPLY),
        "social" | "category_social" => Some(CAT_SOCIAL),
        "promotions" | "promotion" | "promo" | "category_promotions" | "newsletters"
        | "newsletter" => Some(CAT_PROMOTIONS),
        "updates" | "update" | "category_updates" => Some(CAT_UPDATES),
        "forums" | "forum" | "category_forums" => Some(CAT_FORUMS),
        "receipts" | "receipt" | "receipts & purchases" | "receipts-and-purchases" => {
            Some(CAT_RECEIPTS)
        }
        "shipping" | "shipping & deliveries" | "shipping-and-deliveries" | "deliveries" => {
            Some(CAT_SHIPPING)
        }
        "security" | "security & account" | "security-and-account" => Some(CAT_SECURITY),
        "notifications" | "notification" => Some(CAT_NOTIFICATIONS),
        "spam" => Some(CAT_SPAM),
        _ => None,
    }
}

/// Normalizes a raw label strictly into one of the 5 top-level tab slugs (mapping retired
/// `newsletters` -> `promotions` and `important` -> `primary`).
pub fn normalize_top_level_tab(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim().to_ascii_lowercase();
    let stripped = trimmed.strip_prefix("cat-").unwrap_or(&trimmed);
    match stripped {
        "primary" | "personal" | "category_personal" | "important" => Some(CAT_PRIMARY),
        "social" | "category_social" => Some(CAT_SOCIAL),
        "promotions" | "promotion" | "promo" | "category_promotions" | "newsletters"
        | "newsletter" => Some(CAT_PROMOTIONS),
        "updates" | "update" | "category_updates" => Some(CAT_UPDATES),
        "forums" | "forum" | "category_forums" => Some(CAT_FORUMS),
        _ => None,
    }
}

/// Normalizes a raw label strictly into one of the 4 Updates sub-labels
/// (`receipts`, `shipping`, `security`, `notifications`).
pub fn normalize_updates_sub_label(raw: &str) -> Option<&'static str> {
    match normalize_category_slug(raw)? {
        CAT_RECEIPTS => Some(CAT_RECEIPTS),
        CAT_SHIPPING => Some(CAT_SHIPPING),
        CAT_SECURITY => Some(CAT_SECURITY),
        CAT_NOTIFICATIONS => Some(CAT_NOTIFICATIONS),
        _ => None,
    }
}

/// Converts a canonical category slug into its `cat-*` database ID.
pub fn category_id_for_slug(slug: &str) -> String {
    let canonical = normalize_category_slug(slug).unwrap_or(CAT_PRIMARY);
    format!("cat-{canonical}")
}

/// Local-part tokens indicating a no-reply or automated system sender.
/// Mirrors `isNoReplyAddress` in `src/ui/compose/helpers.ts` plus system daemons.
pub const NO_REPLY_LOCAL_TOKENS: &[&str] = &[
    "noreply",
    "no-reply",
    "no_reply",
    "no.reply",
    "donotreply",
    "do-not-reply",
    "do_not_reply",
    "do.not.reply",
    "mailer-daemon",
    "mailer_daemon",
    "postmaster",
    "autoreply",
    "auto-reply",
    "auto_reply",
    "bounce",
    "bounces",
];

/// Values of the `Precedence` header that indicate bulk/automated mail.
pub const BULK_PRECEDENCE_VALUES: &[&str] = &["bulk", "list", "junk"];

/// Known e-signature sender domains for the default relay allowlist and completion-notice guard.
pub const ESIGNATURE_DOMAINS: &[&str] = &[
    "docusign.net",
    "docusign.com",
    "hellosign.com",
    "dropboxsign.com",
    "sign.dropbox.com",
    "adobesign.com",
    "echosign.com",
    "pandadoc.com",
    "signnow.com",
    "signrequest.com",
    "boldsign.com",
    "zohosign.com",
];

/// Subject phrases indicating an e-signature completion/cancellation notice (NEVER Needs Reply).
pub const ESIGNATURE_NON_REQUEST_PHRASES: &[&str] = &[
    "completed",
    "everyone has signed",
    "all parties have signed",
    "has been signed",
    "was signed",
    "signed copy",
    "fully signed",
    "declined",
    "voided",
    "canceled",
    "cancelled",
    "expired",
    "signed document",
    "certificate of completion",
];

/// Default relay allowlist entries: narrow sender + subject-pattern exceptions to the bulk guard.
/// Matches the seeds stored in `sender_rules` by migration 4.
pub fn default_relay_allowlist() -> Vec<SenderRuleSpec> {
    let swappa_pattern = "new comment|buyer comment|comment on|new offer|offer on|question about|buyer question|new message on|replied to your listing|commented on your listing|listing comment|!listing expired|!price drop|!weekly|!newsletter|!digest|!promoted|!receipt|!shipped|!payment received|!sold confirmation";
    let esig_pattern = "please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired";

    let mut rules = vec![SenderRuleSpec {
        id: "default-allowlist-swappa".to_string(),
        account_id: None,
        sender_key: "swappa.com".to_string(),
        subject_pattern: Some(swappa_pattern.to_string()),
        category_id: category_id_for_slug(CAT_NEEDS_REPLY),
        source: "allowlist".to_string(),
    }];

    for domain in ESIGNATURE_DOMAINS {
        rules.push(SenderRuleSpec {
            id: format!("default-allowlist-esig-{domain}"),
            account_id: None,
            sender_key: (*domain).to_string(),
            subject_pattern: Some(esig_pattern.to_string()),
            category_id: category_id_for_slug(CAT_NEEDS_REPLY),
            source: "allowlist".to_string(),
        });
    }

    rules
}

// ---------------------------------------------------------------------------
// 4a. Security & Account
// ---------------------------------------------------------------------------

pub const SECURITY_EXACT_SENDERS: &[&str] = &[
    "security-noreply@linkedin.com",
    "no-reply@accounts.google.com",
    "noreply@accounts.google.com",
];

pub const SECURITY_DOMAINS: &[&str] = &["accounts.google.com"];

pub const SECURITY_LOCAL_PREFIXES: &[&str] = &[
    "security",
    "security-alert",
    "security-noreply",
    "account-security",
    "fraud",
    "fraudalerts",
    "fraud-alert",
    "fraud-alerts",
    "trustandsafety",
];

pub const SECURITY_SUBJECT_PHRASES: &[&str] = &[
    "security alert",
    "critical security alert",
    "new sign-in",
    "new sign in",
    "new login",
    "unusual sign-in",
    "unusual sign in",
    "unusual login",
    "suspicious sign-in",
    "suspicious login",
    "suspicious activity",
    "unusual activity",
    "new device signed in",
    "signed in from a new",
    "signed in on a new",
    "sign in on a new",
    "used to sign in",
    "login from a new",
    "unrecognized login",
    "unrecognized device",
    "new browser sign-in",
    "verification code",
    "login code",
    "sign-in code",
    "signin code",
    "one-time passcode",
    "one-time code",
    "one time passcode",
    "one time code",
    "security code",
    "2fa code",
    "two-factor",
    "two factor",
    "two-step verification",
    "authentication code",
    "passkey",
    "confirm your identity",
    "verify your login",
    "verify your identity",
    "password changed",
    "password reset",
    "reset your password",
    "change your password",
    "password was changed",
    "password has been changed",
    "password updated",
    "forgot your password",
    "data breach",
    "security breach",
    "account compromised",
    "account recovery",
    "recovery email",
    "recovery phone",
    "was granted access",
    "access granted",
    "new app connected",
    "third-party access",
    "oauth access",
    "ssh key added",
    "api key created",
    "personal access token",
    "account locked",
    "account suspended",
    "confirm this transaction",
    "verify this transaction",
    "did you make this purchase",
    "did you authorize",
    "fraud alert",
    "potential fraud",
    "suspected fraud",
    "suspicious charge",
    "unrecognized charge",
    "unrecognized transaction",
    "unauthorized transaction",
    "unusual card activity",
    "card temporarily locked",
    "card blocked",
];

/// High-precision fraud/OTP phrases allowed to match in body excerpt for automated/bulk mail
/// (e.g. bank alert with generic subject `"Important Alert from Bank"`).
pub const SECURITY_BODY_PHRASES: &[&str] = &[
    "confirm this transaction",
    "did you make this purchase",
    "did you authorize this",
    "fraud alert",
    "potential fraud",
    "suspected fraud",
    "your verification code is",
    "your one-time passcode is",
    "your security code is",
    "your login code is",
    "one-time verification code",
    "was granted access to your google account",
    "new sign-in to your account",
];

// ---------------------------------------------------------------------------
// 4b. Shipping & Deliveries (including USPS Informed Delivery & Travel)
// ---------------------------------------------------------------------------

pub const USPS_DOMAINS: &[&str] = &["usps.com", "informeddelivery.usps.com"];

pub const CARRIER_DOMAINS: &[&str] = &[
    "ups.com",
    "fedex.com",
    "dhl.com",
    "ontrac.com",
    "lasership.com",
    "narvar.com",
    "aftership.com",
    "route.com",
    "pitneybowes.com",
];

pub const AMAZON_SHIPPING_SENDERS: &[&str] = &[
    "shipment-tracking@amazon.com",
    "ship-confirm@amazon.com",
    "order-update@amazon.com",
];

pub const SHIPPING_SUBJECT_PHRASES: &[&str] = &[
    "informed delivery",
    "usps daily digest",
    "mailpiece",
    "has shipped",
    "have shipped",
    "order shipped",
    "item shipped",
    "package shipped",
    "shipment confirmation",
    "shipment notification",
    "shipment update",
    "shipping confirmation",
    "shipping update",
    "out for delivery",
    "arriving today",
    "arriving tomorrow",
    "arriving soon",
    "package arriving",
    "your package is",
    "your package has",
    "has been delivered",
    "was delivered",
    "delivered:",
    "delivery confirmation",
    "delivery update",
    "delivery notification",
    "delivery scheduled",
    "delivery exception",
    "track your package",
    "track your order",
    "tracking number",
    "tracking update",
    "in transit",
    "ready for pickup",
    "carrier picked up",
    "shipped:",
    "on its way",
    "scheduled delivery",
];

pub const TRAVEL_DOMAINS: &[&str] = &[
    "united.com",
    "delta.com",
    "aa.com",
    "southwest.com",
    "alaskaair.com",
    "jetblue.com",
    "marriott.com",
    "hilton.com",
    "hyatt.com",
    "ihg.com",
    "airbnb.com",
    "expedia.com",
    "booking.com",
    "hertz.com",
    "enterprise.com",
    "nationalcar.com",
    "avis.com",
    "amtrak.com",
    "tripit.com",
];

pub const TRAVEL_SUBJECT_PHRASES: &[&str] = &[
    "flight confirmation",
    "flight itinerary",
    "boarding pass",
    "check in for your flight",
    "check-in is now open",
    "check-in for your flight",
    "e-ticket",
    "eticket",
    "electronic ticket",
    "hotel confirmation",
    "hotel reservation",
    "reservation confirmed",
    "reservation confirmation",
    "booking confirmation",
    "trip confirmation",
    "upcoming trip",
    "car rental confirmation",
    "rental car confirmation",
    "rental car reservation",
    "your stay at",
    "airbnb reservation",
    "gate change",
    "flight delayed",
    "flight canceled",
    "flight cancelled",
    "flight status",
    "travel itinerary",
    "your itinerary",
];

pub const TRAVEL_DOMAIN_SUBJECT_HINTS: &[&str] = &[
    "confirmation",
    "confirmed",
    "itinerary",
    "reservation",
    "flight",
    "boarding",
    "check-in",
    "check in",
    "ticket",
    "stay",
    "trip",
];

// ---------------------------------------------------------------------------
// 4c. Receipts & Purchases (and Trading Alert exclusions)
// ---------------------------------------------------------------------------

pub const BROKERAGE_DOMAINS: &[&str] = &[
    "robinhood.com",
    "schwab.com",
    "fidelity.com",
    "etrade.com",
    "vanguard.com",
    "webull.com",
    "interactivebrokers.com",
    "ibkr.com",
    "coinbase.com",
    "tdameritrade.com",
];

pub const TRADING_ALERT_PHRASES: &[&str] = &[
    "order executed",
    "order filled",
    "order partially filled",
    "order canceled",
    "order cancelled",
    "order replaced",
    "order placed",
    "order queued",
    "order received",
    "limit order",
    "market order",
    "stop order",
    "stop-limit order",
    "buy order",
    "sell order",
    "trade confirmation",
    "your buy of",
    "your sell of",
    "option order",
    "option contract",
    "option assignment",
    "option exercise",
    "margin call",
    "price alert",
    "recurring investment",
];

pub const ROBINHOOD_RECEIPT_PHRASES: &[&str] = &[
    "card statement",
    "credit card statement",
    "gold card statement",
    "monthly statement",
    "billing statement",
    "account statement",
    "statement is ready",
    "statement available",
    "your statement",
    "e-statement",
    "payment received",
    "payment confirmed",
    "payment confirmation",
    "payment processed",
    "payment due",
    "payment scheduled",
    "minimum payment",
    "autopay",
    "auto-pay",
    "automatic payment",
    "gold membership",
    "subscription",
    "cash back redeemed",
];

pub const RECEIPT_SENDER_LOCAL_PREFIXES: &[&str] = &[
    "billing",
    "receipt",
    "receipts",
    "invoice",
    "invoices",
    "payments",
    "payment",
    "orders",
    "auto-confirm",
    "statements",
];

pub const RECEIPT_SUBJECT_PHRASES: &[&str] = &[
    "receipt",
    "e-receipt",
    "invoice",
    "refund",
    "refunded",
    "credit memo",
    "payment received",
    "payment confirmed",
    "payment confirmation",
    "payment processed",
    "payment sent",
    "payment due",
    "payment reminder",
    "payment scheduled",
    "payment failed",
    "your payment",
    "autopay",
    "auto-pay",
    "automatic payment",
    "monthly statement",
    "billing statement",
    "account statement",
    "card statement",
    "credit card statement",
    "bank statement",
    "statement is ready",
    "statement available",
    "your statement",
    "e-statement",
    "estatement",
    "your bill",
    "bill is ready",
    "bill ready",
    "bill due",
    "e-bill",
    "ebill",
    "utility bill",
    "new bill",
    "bill pay",
    "order confirmation",
    "order confirmed",
    "thanks for your order",
    "thank you for your order",
    "thanks for your purchase",
    "thank you for your purchase",
    "purchase confirmation",
    "purchase receipt",
    "your order #",
    "subscription",
    "membership",
    "subscription renewal",
    "membership renewal",
    "domain renewal",
    "renewal notice",
    "renewal receipt",
    "renewal confirmation",
    "renewed",
    "auto-renew",
    "will renew",
    "plan renewed",
    "canceled your",
    "cancelled your",
    "cancellation confirmation",
    "trial ends",
    "trial ending",
    "free trial ending",
    "billing update",
    "billing summary",
    "you paid",
    "you sent $",
    "charged $",
    "charge of $",
    "transaction receipt",
];

// ---------------------------------------------------------------------------
// 4d. Social
// ---------------------------------------------------------------------------

pub const REDDIT_DOMAINS: &[&str] = &["redditmail.com", "reddit.com"];

pub const LINKEDIN_DOMAINS: &[&str] = &["linkedin.com"];

pub const LINKEDIN_NEWSLETTER_SENDERS: &[&str] = &[
    "editors-noreply@linkedin.com",
    "newsletters-noreply@linkedin.com",
    "linkedin-news@linkedin.com",
];

pub const OTHER_SOCIAL_DOMAINS: &[&str] = &[
    "facebookmail.com",
    "instagram.com",
    "x.com",
    "twitter.com",
    "discord.com",
    "nextdoor.com",
    "strava.com",
    "goodreads.com",
];

// ---------------------------------------------------------------------------
// 4f. Newsletters vs Promotions vs Automated Notifications
// ---------------------------------------------------------------------------

pub const NEWSLETTER_PLATFORM_DOMAINS: &[&str] = &[
    "substack.com",
    "beehiiv.com",
    "ghost.io",
    "buttondown.email",
    "buttondown.com",
    "convertkit.com",
    "ck.page",
    "kit.com",
    "revue.email",
    "tinyletter.com",
    "morningbrew.com",
    "tldrnewsletter.com",
    "stratechery.com",
    "thehustle.co",
    "axios.com",
    "pragmaticengineer.com",
    "bytebytego.com",
    "ben-evans.com",
];

pub const MEDIUM_DIGEST_HINTS: &[&str] = &[
    "digest",
    "daily",
    "weekly",
    "stories",
    "reading",
    "recommended",
    "published",
];

pub const PROMO_SUBJECT_PHRASES: &[&str] = &[
    "% off",
    "percent off",
    "sale",
    "flash sale",
    "clearance",
    "limited time",
    "limited-time",
    "special offer",
    "exclusive offer",
    "promo code",
    "coupon",
    "discount",
    "save $",
    "save up to",
    "black friday",
    "cyber monday",
    "free shipping on",
    "shop now",
    "deal",
    "deals",
    "offer",
    "bonus points",
    "earn up to",
    "cash back offer",
    "pre-approved",
    "pre-qualified",
    "credit card offer",
    "apply now",
    "take our survey",
    "quick survey",
    "share your feedback",
    "how did we do",
    "rate your experience",
    "we want your feedback",
    "refer a friend",
    "last chance",
    "ends tonight",
    "don't miss out",
    "new arrivals",
    "upgrade and save",
    "unlock your",
    "claim your",
    "final hours",
    "book a demo",
    "schedule a demo",
    "free webinar",
    "register now",
    "limited seats",
];

/// Secondary promo/marketing/cold-outreach phrases used for bulk mail that may look
/// conversational or reply-worthy (e.g. `"Quick question for you"` with `List-Unsubscribe`).
pub const BULK_MARKETING_OUTREACH_PHRASES: &[&str] = &[
    "quick question",
    "are you still interested",
    "following up on your",
    "did you forget",
    "still thinking about",
    "we miss you",
    "come back",
    "your opinion matters",
    "tell us what you think",
    "feedback request",
    "survey",
    "exclusive invite",
    "vip access",
    "early access",
    "earn rewards",
    "rewards points",
    "apr",
    "0% intro",
];

pub const EDITORIAL_NEWSLETTER_PHRASES: &[&str] = &[
    "newsletter",
    "digest",
    "weekly",
    "daily",
    "issue #",
    "edition",
    "dispatch",
    "roundup",
    "briefing",
    "reading list",
    "top stories",
    "curated",
    "column",
    "essay",
    "podcast",
    "insights",
    "notes from",
    "letter from",
    "this week in",
    "what we're reading",
    "deep dive",
];

pub const SYSTEM_NOTIFICATION_DOMAINS: &[&str] = &[
    "github.com",
    "gitlab.com",
    "vercel.com",
    "netlify.com",
    "linear.app",
    "atlassian.net",
    "jira.com",
    "pagerduty.com",
    "datadoghq.com",
    "sentry.io",
    "circleci.com",
    "buildkite.com",
    "cloudflare.com",
    "aws.amazon.com",
    "docs.google.com",
    "slack.com",
    "notion.so",
    "figma.com",
    "zoom.us",
];

pub const SYSTEM_NOTIFICATION_SUBJECT_PHRASES: &[&str] = &[
    "build failed",
    "build succeeded",
    "workflow run",
    "deployment failed",
    "deployment succeeded",
    "pull request",
    "support ticket",
    "ticket #",
    "case #",
    "shared a document",
    "shared a file",
    "invited you to edit",
    "assigned to you",
    "commented on",
    "reminder:",
    "appointment reminder",
    "terms of service",
    "privacy policy",
    "policy update",
    "service status",
    "scheduled maintenance",
    "incident update",
    "status update",
    "listing is live",
    "listing expired",
    "action required",
    "document ready",
    "report ready",
    "export complete",
];

/// Calendar RSVP prefixes that arrive from human senders yet are automated notifications.
pub const CALENDAR_RSVP_PREFIXES: &[&str] = &[
    "accepted:",
    "declined:",
    "tentative:",
    "updated invitation:",
    "canceled event:",
    "cancelled event:",
];

// ---------------------------------------------------------------------------
// Forums / Mailing Lists (fallback mode)
// ---------------------------------------------------------------------------

/// Known mailing-list and online forum domains for fallback mode routing to `forums`.
pub const FORUM_DOMAINS: &[&str] = &[
    "googlegroups.com",
    "groups.io",
    "freelists.org",
    "discourse.org",
    "lists.sourceforge.net",
    "lists.debian.org",
    "lists.apache.org",
    "lists.gnu.org",
    "lists.kernel.org",
    "lists.rust-lang.org",
    "mailman.org",
];

// ---------------------------------------------------------------------------
// Needs Reply deterministic human-signal phrases (cross-category flag)
// ---------------------------------------------------------------------------

/// Action/reply request phrases indicating a real person expects a response.
pub const NEEDS_REPLY_ACTION_PHRASES: &[&str] = &[
    "let me know",
    "please confirm",
    "can you",
    "could you",
    "would you",
    "please send",
    "please review",
    "are you free",
    "are you available",
    "thoughts on",
    "rsvp",
    "reply with",
    "waiting on your",
    "your approval",
    "what times work",
    "want a ride",
    "any chance",
    "please reply",
    "get back to me",
    "when can we",
    "do you have",
    "would you mind",
    "need your",
    "can we",
    "should we",
];

/// Brief closure / thank-you / FYI phrases that do NOT qualify for Needs Reply
/// when no question or action request is present.
pub const NEEDS_REPLY_CLOSURE_PHRASES: &[&str] = &[
    "no action needed",
    "no reply needed",
    "no need to reply",
    "no response needed",
    "just fyi",
    "thank you so much",
    "thanks so much",
    "thanks, got it",
    "appreciate it",
    "sounds good, see you",
    "for your records",
];

/// High-precision scam/phishing phrases never flagged as Needs Reply.
pub const OBVIOUS_SPAM_PHRASES: &[&str] = &[
    "wire transfer",
    "claim your prize",
    "lottery winner",
    "urgent beneficiary",
    "send bank details",
    "crypto doubling",
    "inheritance fund",
];
