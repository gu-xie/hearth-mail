//! Pure local verification / authentication / OTP code extraction for inbound emails.
//!
//! Zero external dependencies, zero network calls, and strict anti-false-positive guards
//! against order numbers, prices, travel confirmations, promo codes, dates/years, phone
//! numbers, ZIP codes, URLs, and email addresses.
//!
//! Privacy invariant: never logs email content or extracted codes.

/// Extracted authentication / verification code ready for display and 1-click clipboard copy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedVerificationCode {
    /// Normalized code (spaces and numeric hyphens stripped; `G-` prefix removed).
    pub code: String,
    /// Raw code slice as found in the message text.
    pub raw: String,
}

/// Phishing-risk threshold at or above which verification code surfacing is suppressed.
pub const VERIFICATION_CODE_PHISHING_SUPPRESS_THRESHOLD: f64 = 0.7;

const STRONG_OTP_PHRASES: &[&str] = &[
    "verification code",
    "verify code",
    "one-time code",
    "one time code",
    "one-time passcode",
    "one time passcode",
    "one-time password",
    "one time password",
    "one-time pin",
    "one time pin",
    "security code",
    "login code",
    "log-in code",
    "log in code",
    "sign-in code",
    "sign in code",
    "signin code",
    "2fa code",
    "two-factor code",
    "two factor code",
    "mfa code",
    "authentication code",
    "auth code",
    "passcode",
    "temporary code",
    "single-use code",
    "single use code",
    "access code",
    "activation code",
    "reset code",
    "steam guard code",
    "apple account code",
    "apple id code",
    "device verification",
];

const MEDIUM_OTP_PHRASES: &[&str] = &[
    "confirmation code",
    "confirm your email",
    "confirm your account",
    "verify your email",
    "verify your account",
    "verify your identity",
    "verify your login",
    "verify your sign-in",
    "verify your sign in",
    "verify your device",
    "complete your sign-in",
    "complete your sign in",
    "complete your login",
    "your code is",
    "your pin is",
    "enter this code",
    "enter the code",
    "use this code",
    "use the code",
    "following code",
    "code below",
    "code to sign in",
    "code to log in",
    "code to verify",
    "code to confirm",
    "code to continue",
];

const AUTH_SUPPORT_SIGNALS: &[&str] = &[
    "verify",
    "verification",
    "sign in",
    "sign-in",
    "signin",
    "log in",
    "log-in",
    "login",
    "authenticate",
    "authentication",
    "two-factor",
    "2fa",
    "mfa",
    "otp",
    "passcode",
    "one-time",
    "one time",
    "security",
    "password",
    "account",
    "email address",
    "device",
    "expire",
    "expires",
    "expiring",
    "minutes",
];

const COMMERCE_OR_TRAVEL_ANTI_SIGNALS: &[&str] = &[
    "flight",
    "airline",
    "boarding pass",
    "itinerary",
    "passenger",
    "hotel",
    "check-in",
    "check in",
    "reservation",
    "booking",
    "order total",
    "order summary",
    "order confirmation",
    "tracking number",
    "has shipped",
    "out for delivery",
    "invoice",
    "receipt for your",
];

const DISALLOWED_CODE_MODIFIERS: &[&str] = &[
    "promo",
    "promotional",
    "coupon",
    "discount",
    "voucher",
    "gift",
    "referral",
    "invite",
    "invitation",
    "zip",
    "postal",
    "post",
    "area",
    "country",
    "dialing",
    "error",
    "status",
    "exit",
    "http",
    "source",
    "qr",
    "bar",
    "sort",
    "swift",
    "bic",
    "iban",
    "routing",
    "color",
    "colour",
    "hex",
    "product",
    "item",
    "sku",
    "model",
    "serial",
    "tracking",
    "booking",
    "reservation",
    "flight",
    "hotel",
    "pnr",
    "reference",
    "ref",
    "order",
    "invoice",
    "receipt",
    "ticket",
    "case",
    "claim",
    "policy",
    "member",
    "membership",
    "customer",
    "client",
    "patient",
    "employee",
    "student",
    "course",
    "class",
    "room",
    "door",
    "gate",
    "seat",
    "locker",
    "building",
    "apartment",
    "suite",
    "unit",
    "dress",
];

const KNOWN_NON_OTP_ALPHANUMERIC: &[&str] = &[
    "2FA", "3DS", "4K", "5G", "AES128", "AES256", "BASE64", "CRC32", "HTML5", "HTTP2", "HTTP3",
    "IOS17", "IOS18", "IOS19", "IOS26", "IPV4", "IPV6", "MD5", "OAUTH2", "PKCS7", "PKCS8",
    "RSA2048", "SHA1", "SHA256", "SHA512", "TLS12", "TLS13", "UTF8", "UTF16", "W3C", "WEB3",
    "WIN10", "WIN11", "X509",
];

const FOLLOWING_UNITS: &[&str] = &[
    "minute", "minutes", "min", "mins", "hour", "hours", "hr", "hrs", "second", "seconds", "sec",
    "secs", "day", "days", "week", "weeks", "month", "months", "year", "years", "usd", "eur",
    "gbp", "cad", "aud", "jpy", "px", "rem", "em", "pt", "kb", "mb", "gb", "tb", "ms", "hz",
    "ghz", "mhz", "am", "pm", "st", "nd", "rd", "th",
];

const MONTH_WORDS: &[&str] = &[
    "jan", "january", "feb", "february", "mar", "march", "apr", "april", "may", "jun", "june",
    "jul", "july", "aug", "august", "sep", "sept", "september", "oct", "october", "nov",
    "november", "dec", "december",
];

const NON_OTP_PREFIX_WORDS: &[&str] = &[
    "order",
    "invoice",
    "receipt",
    "ticket",
    "case",
    "claim",
    "tracking",
    "shipment",
    "flight",
    "gate",
    "seat",
    "room",
    "suite",
    "apt",
    "box",
    "port",
    "ext",
    "extension",
    "tel",
    "phone",
    "call",
    "fax",
    "zip",
    "postal",
    "member",
    "customer",
    "account",
    "digits",
];

const LABEL_PHRASES: &[&str] = &[
    "verification code",
    "verify code",
    "one-time verification code",
    "one time verification code",
    "one-time security code",
    "one time security code",
    "one-time passcode",
    "one time passcode",
    "one-time password",
    "one time password",
    "one-time code",
    "one time code",
    "one-time pin",
    "one time pin",
    "security code",
    "login code",
    "log-in code",
    "log in code",
    "sign-in code",
    "sign in code",
    "signin code",
    "2fa code",
    "two-factor code",
    "two factor code",
    "mfa code",
    "authentication code",
    "auth code",
    "temporary code",
    "single-use code",
    "single use code",
    "confirmation code",
    "access code",
    "activation code",
    "reset code",
    "steam guard code",
    "apple account code",
    "apple id code",
    "passcode",
    "your code",
    "the code",
    "this code",
    "following code",
    "code below",
    "your pin",
    "otp",
];

fn is_invisible_char(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{034F}'
            | '\u{061C}'
            | '\u{180E}'
            | '\u{200B}'..='\u{200F}'
            | '\u{2060}'
            | '\u{FEFF}'
    )
}

fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi_rel) = input[i + 1..].find(';') {
                if semi_rel > 0 && semi_rel <= 12 {
                    let entity = &input[i + 1..i + 1 + semi_rel];
                    if let Some(decoded) = decode_single_entity(entity) {
                        out.push_str(&decoded);
                        i += semi_rel + 2;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn decode_single_entity(entity: &str) -> Option<String> {
    if let Some(hex) = entity
        .strip_prefix("#x")
        .or_else(|| entity.strip_prefix("#X"))
    {
        let cp = u32::from_str_radix(hex, 16).ok()?;
        if cp == 0xa0 {
            return Some(" ".to_string());
        }
        return char::from_u32(cp).map(|c| c.to_string());
    }
    if let Some(dec) = entity.strip_prefix('#') {
        let cp = dec.parse::<u32>().ok()?;
        if cp == 0xa0 {
            return Some(" ".to_string());
        }
        return char::from_u32(cp).map(|c| c.to_string());
    }
    match entity.to_ascii_lowercase().as_str() {
        "amp" => Some("&".to_string()),
        "lt" => Some("<".to_string()),
        "gt" => Some(">".to_string()),
        "quot" => Some("\"".to_string()),
        "apos" => Some("'".to_string()),
        "nbsp" | "ensp" | "emsp" | "thinsp" => Some(" ".to_string()),
        "ndash" => Some("–".to_string()),
        "mdash" => Some("—".to_string()),
        "hellip" => Some("…".to_string()),
        "lsquo" => Some("\u{2018}".to_string()),
        "rsquo" => Some("\u{2019}".to_string()),
        "ldquo" => Some("\u{201C}".to_string()),
        "rdquo" => Some("\u{201D}".to_string()),
        "zwnj" | "zwj" | "shy" | "lrm" | "rlm" => Some(String::new()),
        _ => None,
    }
}

/// Extracts plain text from HTML while preserving cell boundaries (`</td>` -> space)
/// and block/row boundaries (`<tr>`, `<p>`, `<div>`, `<br>` -> newline) so styled
/// OTP cards and per-digit HTML tables decode cleanly.
pub fn extract_text_for_otp_from_html(html: &str) -> String {
    if html.is_empty() {
        return String::new();
    }

    let mut out = String::with_capacity(html.len().min(4096));
    let mut i = 0;
    let bytes = html.as_bytes();
    let mut skip_until_close: Option<&'static str> = None;

    while i < bytes.len() {
        if let Some(tag_name) = skip_until_close {
            if bytes[i] == b'<' && i + 2 < bytes.len() && bytes[i + 1] == b'/' {
                if let Some(gt_rel) = html[i..].find('>') {
                    let inner = html[i + 2..i + gt_rel].trim();
                    if inner.eq_ignore_ascii_case(tag_name) {
                        skip_until_close = None;
                        out.push(' ');
                    }
                    i += gt_rel + 1;
                    continue;
                }
            }
            let ch = html[i..].chars().next().unwrap();
            i += ch.len_utf8();
            continue;
        }

        if bytes[i] == b'<' {
            // HTML comment
            if html[i..].starts_with("<!--") {
                if let Some(end_rel) = html[i + 4..].find("-->") {
                    i += 4 + end_rel + 3;
                    continue;
                } else {
                    break;
                }
            }
            if let Some(gt_rel) = html[i..].find('>') {
                let raw_tag = html[i + 1..i + gt_rel].trim();
                let is_closing = raw_tag.starts_with('/');
                let name_start = if is_closing { 1 } else { 0 };
                let tag_word = raw_tag[name_start..]
                    .split(|c: char| c.is_ascii_whitespace() || c == '/')
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase();

                if !is_closing {
                    match tag_word.as_str() {
                        "head" => skip_until_close = Some("head"),
                        "title" => skip_until_close = Some("title"),
                        "template" => skip_until_close = Some("template"),
                        "script" => skip_until_close = Some("script"),
                        "style" => skip_until_close = Some("style"),
                        "noscript" => skip_until_close = Some("noscript"),
                        "iframe" => skip_until_close = Some("iframe"),
                        "object" => skip_until_close = Some("object"),
                        "embed" => skip_until_close = Some("embed"),
                        "svg" => skip_until_close = Some("svg"),
                        "xml" => skip_until_close = Some("xml"),
                        "br" | "p" | "div" | "li" | "tr" | "table" | "h1" | "h2" | "h3" | "h4"
                        | "h5" | "h6" | "blockquote" | "section" | "article" | "header"
                        | "footer" | "hr" => {
                            out.push('\n');
                        }
                        _ => {}
                    }
                } else {
                    match tag_word.as_str() {
                        "p" | "div" | "li" | "tr" | "table" | "h1" | "h2" | "h3" | "h4" | "h5"
                        | "h6" | "blockquote" | "section" | "article" | "header" | "footer"
                        | "hr" => {
                            out.push('\n');
                        }
                        "td" | "th" => {
                            out.push(' ');
                        }
                        _ => {}
                    }
                }

                i += gt_rel + 1;
                continue;
            }
        }

        let ch = html[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    let decoded = decode_html_entities(&out);
    normalize_whitespace_preserve_lines(&decoded)
}

fn normalize_whitespace_preserve_lines(input: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut blank_run = 0usize;

    for raw_line in input.replace("\r\n", "\n").split('\n') {
        let mut cleaned = String::with_capacity(raw_line.len());
        let mut prev_space = false;
        for ch in raw_line.chars() {
            if is_invisible_char(ch) {
                continue;
            }
            if ch == '\u{00A0}' || ch == '\t' || ch == ' ' || ch == '\r' {
                if !prev_space {
                    cleaned.push(' ');
                    prev_space = true;
                }
            } else {
                cleaned.push(ch);
                prev_space = false;
            }
        }
        let trimmed = cleaned.trim();
        if trimmed.is_empty() {
            blank_run += 1;
            if blank_run <= 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            blank_run = 0;
            lines.push(trimmed.to_string());
        }
    }

    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

fn scrub_non_code_artifacts(input: &str) -> String {
    let decoded = decode_html_entities(input);
    let mut base = String::with_capacity(decoded.len());
    for ch in decoded.replace("\r\n", "\n").chars() {
        if is_invisible_char(ch) {
            continue;
        }
        if ch == '\u{00A0}' {
            base.push(' ');
        } else {
            base.push(ch);
        }
    }

    // Strip URLs (`http://...` or `https://...`) and email addresses token-by-token
    // while preserving line breaks.
    let mut out = String::with_capacity(base.len());
    for (line_idx, line) in base.split('\n').enumerate() {
        if line_idx > 0 {
            out.push('\n');
        }
        let mut first = true;
        for raw_tok in line.split(' ') {
            if !first {
                out.push(' ');
            }
            first = false;
            let trimmed_tok = raw_tok.trim_matches(|c: char| {
                matches!(c, '<' | '>' | '(' | ')' | '[' | ']' | '"' | '\'' | ',' | ';')
            });
            let lower = trimmed_tok.to_ascii_lowercase();
            if lower.starts_with("http://") || lower.starts_with("https://") {
                out.push(' ');
                continue;
            }
            if looks_like_email_token(trimmed_tok) {
                out.push(' ');
                continue;
            }
            out.push_str(raw_tok);
        }
    }
    out
}

fn looks_like_email_token(tok: &str) -> bool {
    let Some((local, domain)) = tok.split_once('@') else {
        return false;
    };
    if local.is_empty() || domain.is_empty() || domain.contains('@') {
        return false;
    }
    let trimmed_domain = domain.trim_end_matches('.');
    trimmed_domain.contains('.') && trimmed_domain.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}

fn has_standalone_word(lower: &str, word: &str) -> bool {
    lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|tok| tok == word)
}

fn has_strong_otp_context(lower: &str) -> bool {
    STRONG_OTP_PHRASES.iter().any(|p| lower.contains(p)) || has_standalone_word(lower, "otp")
}

fn has_medium_otp_context(lower: &str) -> bool {
    if !MEDIUM_OTP_PHRASES.iter().any(|p| lower.contains(p)) {
        return false;
    }
    if COMMERCE_OR_TRAVEL_ANTI_SIGNALS
        .iter()
        .any(|s| lower.contains(s))
    {
        return false;
    }
    AUTH_SUPPORT_SIGNALS.iter().any(|s| lower.contains(s))
}

fn is_likely_year(digits: &str) -> bool {
    if digits.len() != 4 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    matches!(digits.parse::<u32>(), Ok(1900..=2099))
}

fn normalize_candidate(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Google `G-482910` -> `482910`
    if let Some(rest) = trimmed
        .strip_prefix("G-")
        .or_else(|| trimmed.strip_prefix("g-"))
    {
        if rest.len() == 6 && rest.bytes().all(|b| b.is_ascii_digit()) {
            return Some(rest.to_string());
        }
    }

    // Spaced single digits: `4 8 2 9 1 0` (4..=8 digits)
    {
        let parts: Vec<&str> = trimmed.split(' ').collect();
        if (4..=8).contains(&parts.len())
            && parts
                .iter()
                .all(|p| p.len() == 1 && p.bytes().all(|b| b.is_ascii_digit()))
        {
            return Some(parts.concat());
        }
    }

    // Plain numeric 4..=8 digits
    if (4..=8).contains(&trimmed.len()) && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Some(trimmed.to_string());
    }

    // Grouped numeric: `123 456`, `123-456`, `1234 5678`, `1234-5678`, `12 34 56`
    if let Some((a, b)) = trimmed
        .split_once(' ')
        .or_else(|| trimmed.split_once('-'))
    {
        if (a.len() == 3 && b.len() == 3 || a.len() == 4 && b.len() == 4)
            && a.bytes().all(|c| c.is_ascii_digit())
            && b.bytes().all(|c| c.is_ascii_digit())
        {
            return Some(format!("{a}{b}"));
        }
    }
    {
        let parts: Vec<&str> = trimmed.split(' ').collect();
        if parts.len() == 3
            && parts
                .iter()
                .all(|p| p.len() == 2 && p.bytes().all(|c| c.is_ascii_digit()))
        {
            return Some(parts.concat());
        }
    }

    // Uppercase alphanumeric: `K7M9P`, `A7K9M2`, `X7K-9M2`, `A4P9-Q2M8`
    let is_plain_alnum = (5..=8).contains(&trimmed.len())
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
    let is_hyphen_alnum = if let Some((a, b)) = trimmed.split_once('-') {
        (3..=4).contains(&a.len())
            && (3..=4).contains(&b.len())
            && a.bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            && b.bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    } else {
        false
    };

    if is_plain_alnum || is_hyphen_alnum {
        let compact: String = trimmed.chars().filter(|&c| c != '-').collect();
        if !(5..=8).contains(&compact.len()) {
            return None;
        }
        let has_digit = compact.bytes().any(|b| b.is_ascii_digit());
        let has_alpha = compact.bytes().any(|b| b.is_ascii_uppercase());
        if !has_digit || !has_alpha {
            return None;
        }
        if KNOWN_NON_OTP_ALPHANUMERIC.contains(&compact.as_str()) {
            return None;
        }
        if looks_like_unit_alnum(&compact) {
            return None;
        }
        return Some(trimmed.to_string());
    }

    None
}

fn looks_like_unit_alnum(compact: &str) -> bool {
    let digit_end = compact
        .bytes()
        .take_while(|b| b.is_ascii_digit())
        .count();
    if digit_end == 0 || digit_end > 3 {
        return false;
    }
    let suffix = &compact[digit_end..];
    matches!(
        suffix,
        "MIN"
            | "MINS"
            | "HR"
            | "HRS"
            | "SEC"
            | "SECS"
            | "DAY"
            | "DAYS"
            | "USD"
            | "EUR"
            | "GBP"
            | "MB"
            | "GB"
            | "KB"
            | "PX"
            | "MS"
            | "AM"
            | "PM"
            | "TH"
            | "ST"
            | "ND"
            | "RD"
    )
}

fn floor_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.min(s.len());
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

fn has_disallowed_code_label(window_lower: &str) -> bool {
    let words: Vec<&str> = window_lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    for pair in words.windows(2) {
        if pair[1] == "code" && DISALLOWED_CODE_MODIFIERS.contains(&pair[0]) {
            return true;
        }
    }
    false
}

fn looks_like_phone_span(span: &str) -> bool {
    // Detect `XXX-XXX-XXXX`, `(XXX) XXX-XXXX`, `+1 XXX-XXX-XXXX`, etc.
    let mut groups: Vec<usize> = Vec::new();
    let mut run = 0usize;
    let mut sep_count = 0usize;
    for b in span.bytes() {
        if b.is_ascii_digit() {
            run += 1;
        } else {
            if run > 0 {
                groups.push(run);
                run = 0;
            }
            if matches!(b, b'-' | b'.' | b' ' | b'(' | b')') {
                sep_count += 1;
            }
        }
    }
    if run > 0 {
        groups.push(run);
    }
    if sep_count == 0 {
        return false;
    }
    groups
        .windows(3)
        .any(|w| w[0] == 3 && w[1] == 3 && w[2] == 4)
}

fn is_rejected_by_context(
    text: &str,
    match_start: usize,
    match_end: usize,
    normalized: &str,
    strict_year_guard: bool,
) -> bool {
    let before_char = text[..match_start].chars().next_back();
    let after_char = text[match_end..].chars().next();

    if before_char
        .is_some_and(|ch| matches!(ch, '#' | '$' | '€' | '£' | '¥' | '@' | '/' | '+' | '.' | ',' | '\\'))
    {
        return true;
    }

    let before_start = floor_char_boundary(text, match_start.saturating_sub(48));
    let before_window = &text[before_start..match_start];
    let before_trimmed = before_window.trim_end();
    if before_trimmed
        .chars()
        .next_back()
        .is_some_and(|c| matches!(c, '#' | '$' | '€' | '£' | '¥'))
    {
        return true;
    }

    if let Some(ch) = after_char {
        if matches!(ch, '%' | '/' | '@') {
            return true;
        }
        if ch == '.'
            && text[match_end + 1..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_digit())
        {
            return true;
        }
        if ch == ','
            && text[match_end + 1..]
                .bytes()
                .take(3)
                .filter(|b| b.is_ascii_digit())
                .count()
                == 3
        {
            return true;
        }
    }

    let after_end = ceil_char_boundary(text, (match_end + 28).min(text.len()));
    let after_window = &text[match_end..after_end];
    if let Some(next_word) = after_window
        .trim_start()
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()
    {
        let lw = next_word.to_ascii_lowercase();
        if !lw.is_empty() && FOLLOWING_UNITS.contains(&lw.as_str()) {
            return true;
        }
    }

    let before_lower = before_window.to_ascii_lowercase();
    if has_disallowed_code_label(&before_lower) {
        return true;
    }

    let span_start = floor_char_boundary(text, match_start.saturating_sub(16));
    let span_end = ceil_char_boundary(text, (match_end + 16).min(text.len()));
    if looks_like_phone_span(&text[span_start..span_end]) {
        return true;
    }

    if is_likely_year(normalized) {
        let lower_trim = before_lower.trim_end();
        if lower_trim.ends_with('©')
            || lower_trim.ends_with("(c)")
            || lower_trim.ends_with("copyright")
        {
            return true;
        }
        // Date like `Dec 23, 2026`
        let bwords: Vec<&str> = lower_trim
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|w| !w.is_empty())
            .collect();
        if bwords.len() >= 2 {
            let last = bwords[bwords.len() - 1];
            let prev = bwords[bwords.len() - 2];
            if last.len() <= 2
                && last.bytes().all(|b| b.is_ascii_digit())
                && MONTH_WORDS.contains(&prev)
            {
                return true;
            }
        }
        if (after_window.starts_with('-') || after_window.starts_with('/'))
            && after_window[1..]
                .bytes()
                .next()
                .is_some_and(|b| b.is_ascii_digit())
        {
            return true;
        }
        if strict_year_guard {
            return true;
        }
    }

    // US State + 5-digit ZIP (`CA 94105`, `NY 10001`)
    if normalized.len() == 5
        && normalized.bytes().all(|b| b.is_ascii_digit())
        && before_trimmed
            .trim_end_matches(',')
            .split_whitespace()
            .last()
            .is_some_and(|tok| tok.len() == 2 && tok.bytes().all(|b| b.is_ascii_uppercase()))
    {
        return true;
    }

    // Preceded immediately by non-OTP prefix word (`Order #`, `Account number:`, `Call `)
    let prefix_clean = before_lower.trim_end_matches(|c: char| {
        c.is_ascii_whitespace() || matches!(c, ':' | '#' | '-' | '.')
    });
    let mut prefix_words: Vec<&str> = prefix_clean
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    // Strip optional `no`, `num`, `number`, `id`
    while prefix_words
        .last()
        .is_some_and(|w| matches!(*w, "no" | "num" | "number" | "id"))
    {
        prefix_words.pop();
    }
    if let Some(last) = prefix_words.last() {
        if NON_OTP_PREFIX_WORDS.contains(last) {
            return true;
        }
        if *last == "in" && prefix_words.len() >= 2 && prefix_words[prefix_words.len() - 2] == "ending" {
            return true;
        }
    }

    false
}

/// Scans a slice for the first candidate token (checking compound forms like
/// `G-123456`, `123 456`, `4 8 2 9 1 0` before falling back to single tokens).
fn find_candidate_at_start(slice: &str) -> Option<(&str, usize, usize, String)> {
    // Skip leading whitespace and opening quotes/brackets
    let mut start = 0usize;
    for (idx, ch) in slice.char_indices() {
        if ch.is_whitespace() || matches!(ch, '"' | '\'' | '(' | '[' | '`') {
            start = idx + ch.len_utf8();
        } else {
            break;
        }
    }
    let rest = &slice[start..];
    if rest.is_empty() {
        return None;
    }

    // 1. Spaced single digits: `4 8 2 9 1 0` (4..=8 digits)
    {
        let bytes = rest.as_bytes();
        if bytes[0].is_ascii_digit() {
            let mut end = 1usize;
            let mut count = 1usize;
            while count < 8
                && end + 1 < bytes.len()
                && bytes[end] == b' '
                && bytes[end + 1].is_ascii_digit()
                && !bytes
                    .get(end + 2)
                    .is_some_and(|b| b.is_ascii_alphanumeric())
            {
                end += 2;
                count += 1;
            }
            if count >= 4 {
                let raw = &rest[..end];
                if let Some(norm) = normalize_candidate(raw) {
                    return Some((raw, start, start + end, norm));
                }
            }
        }
    }

    // 2. Space-grouped numeric: `12 34 56`, `1234 5678`, `123 456`
    {
        let bytes = rest.as_bytes();
        // `dd dd dd`
        if bytes.len() >= 8
            && bytes[0].is_ascii_digit()
            && bytes[1].is_ascii_digit()
            && bytes[2] == b' '
            && bytes[3].is_ascii_digit()
            && bytes[4].is_ascii_digit()
            && bytes[5] == b' '
            && bytes[6].is_ascii_digit()
            && bytes[7].is_ascii_digit()
            && !bytes.get(8).is_some_and(|b| b.is_ascii_alphanumeric())
        {
            let raw = &rest[..8];
            if let Some(norm) = normalize_candidate(raw) {
                return Some((raw, start, start + 8, norm));
            }
        }
        // `dddd dddd`
        if bytes.len() >= 9
            && bytes[0..4].iter().all(|b| b.is_ascii_digit())
            && bytes[4] == b' '
            && bytes[5..9].iter().all(|b| b.is_ascii_digit())
            && !bytes.get(9).is_some_and(|b| b.is_ascii_alphanumeric())
        {
            let raw = &rest[..9];
            if let Some(norm) = normalize_candidate(raw) {
                return Some((raw, start, start + 9, norm));
            }
        }
        // `ddd ddd`
        if bytes.len() >= 7
            && bytes[0..3].iter().all(|b| b.is_ascii_digit())
            && bytes[3] == b' '
            && bytes[4..7].iter().all(|b| b.is_ascii_digit())
            && !bytes.get(7).is_some_and(|b| b.is_ascii_alphanumeric())
        {
            let raw = &rest[..7];
            if let Some(norm) = normalize_candidate(raw) {
                return Some((raw, start, start + 7, norm));
            }
        }
    }

    // 3. Single contiguous token (`G-482910`, `482910`, `482-910`, `X7K-9M2`, `K7M9P`, `A7K9M2`)
    let tok_end = rest
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
        .count();
    if tok_end == 0 {
        return None;
    }
    let raw = rest[..tok_end].trim_end_matches('-');
    if raw.is_empty() {
        return None;
    }
    let norm = normalize_candidate(raw)?;
    Some((raw, start, start + raw.len(), norm))
}

fn scan_google_codes(text: &str) -> Option<ExtractedVerificationCode> {
    let lower = text.to_ascii_lowercase();
    if !lower.contains("google") && !lower.contains("verification") && !lower.contains("code") {
        return None;
    }
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 8 <= bytes.len() {
        if matches!(bytes[i], b'G' | b'g')
            && bytes[i + 1] == b'-'
            && bytes[i + 2..i + 8].iter().all(|b| b.is_ascii_digit())
        {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            let next_ok = i + 8 == bytes.len() || !bytes[i + 8].is_ascii_alphanumeric();
            if prev_ok && next_ok {
                let raw = &text[i..i + 8];
                if let Some(code) = normalize_candidate(raw) {
                    if !is_rejected_by_context(text, i, i + 8, &code, false) {
                        return Some(ExtractedVerificationCode {
                            code,
                            raw: raw.to_string(),
                        });
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn scan_code_before_label(
    text: &str,
    allow_medium_context: bool,
) -> Option<ExtractedVerificationCode> {
    let lower = text.to_ascii_lowercase();
    let has_strong = has_strong_otp_context(&lower);
    let mut search_from = 0;

    while let Some(rel) = lower[search_from..].find(" is ") {
        let is_pos = search_from + rel;
        search_from = is_pos + 4;
        let after_is = &lower[is_pos + 4..];
        let after_your = after_is
            .strip_prefix("your ")
            .or_else(|| after_is.strip_prefix("the "));
        let Some(phrase_tail) = after_your else {
            continue;
        };
        let tail_words: Vec<&str> = phrase_tail
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
            .filter(|w| !w.is_empty())
            .take(6)
            .collect();
        let has_code_noun = tail_words
            .iter()
            .any(|w| matches!(*w, "code" | "passcode" | "pin" | "otp" | "password"));
        if !has_code_noun {
            continue;
        }
        if tail_words.contains(&"confirmation") && !allow_medium_context && !has_strong {
            continue;
        }

        // Look right before ` is ` for the candidate code.
        let before = text[..is_pos].trim_end();
        let scan_start = floor_char_boundary(before, before.len().saturating_sub(16));
        let candidate_region = &before[scan_start..];
        // Find the last candidate-like slice ending at `before.len()`.
        let mut best: Option<(&str, usize, String)> = None;
        for (offset, _) in candidate_region.char_indices() {
            let sub = &candidate_region[offset..];
            if offset > 0
                && candidate_region[..offset]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_ascii_alphanumeric())
            {
                continue;
            }
            if let Some((raw, rel_s, rel_e, norm)) = find_candidate_at_start(sub) {
                if rel_s == 0 && rel_e == sub.len() {
                    let abs_start = scan_start + offset;
                    best = Some((raw, abs_start, norm));
                    break;
                }
            }
        }

        if let Some((raw, abs_start, code)) = best {
            if !is_rejected_by_context(text, abs_start, abs_start + raw.len(), &code, false) {
                return Some(ExtractedVerificationCode {
                    code,
                    raw: raw.to_string(),
                });
            }
        }
    }

    None
}

fn scan_verb_before_code(text: &str) -> Option<ExtractedVerificationCode> {
    let lower = text.to_ascii_lowercase();
    for verb in ["use ", "enter ", "type ", "input "] {
        let mut search_from = 0;
        while let Some(rel) = lower[search_from..].find(verb) {
            let pos = search_from + rel;
            search_from = pos + verb.len();
            if pos > 0
                && lower[..pos]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_ascii_alphanumeric())
            {
                continue;
            }
            let mut tail_start = pos + verb.len();
            if lower[tail_start..].starts_with("the code ") {
                tail_start += "the code ".len();
            } else if lower[tail_start..].starts_with("the ") {
                tail_start += "the ".len();
            }
            if let Some((raw, rel_s, rel_e, code)) = find_candidate_at_start(&text[tail_start..]) {
                if rel_s > 2 {
                    continue;
                }
                let abs_start = tail_start + rel_s;
                let abs_end = tail_start + rel_e;
                let after = lower[abs_end..].trim_start();
                let valid_purpose = after.starts_with("to verify")
                    || after.starts_with("to confirm")
                    || after.starts_with("to sign in")
                    || after.starts_with("to log in")
                    || after.starts_with("to authenticate")
                    || after.starts_with("to complete your")
                    || after.starts_with("to activate")
                    || after.starts_with("as your ");
                if valid_purpose && !is_rejected_by_context(text, abs_start, abs_end, &code, false) {
                    return Some(ExtractedVerificationCode {
                        code,
                        raw: raw.to_string(),
                    });
                }
            }
        }
    }
    None
}

fn scan_label_before_code(
    text: &str,
    allow_medium_context: bool,
) -> Option<ExtractedVerificationCode> {
    let lower = text.to_ascii_lowercase();
    let has_strong = has_strong_otp_context(&lower);

    for &phrase in LABEL_PHRASES {
        let is_medium_phrase = matches!(
            phrase,
            "confirmation code"
                | "your code"
                | "the code"
                | "this code"
                | "following code"
                | "code below"
                | "your pin"
        );
        if is_medium_phrase && !allow_medium_context && !has_strong {
            continue;
        }

        let mut search_from = 0;
        while let Some(rel) = lower[search_from..].find(phrase) {
            let pos = search_from + rel;
            let phrase_end = pos + phrase.len();
            search_from = phrase_end;

            // Word-boundary check on phrase
            if pos > 0
                && lower[..pos]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_ascii_alphanumeric())
            {
                continue;
            }
            if lower[phrase_end..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric())
            {
                continue;
            }

            // Reject disallowed modifiers right before the label (`promo code`, `zip code`, etc.)
            let before_label_start = floor_char_boundary(&lower, pos.saturating_sub(24));
            let label_ctx = &lower[before_label_start..phrase_end];
            if has_disallowed_code_label(label_ctx) {
                continue;
            }

            // Scan forward up to 56 chars (stopping at sentence punctuation `.`, `!`, `?`
            // except when immediately after `code below.` on the next line).
            let window_end = ceil_char_boundary(text, (phrase_end + 64).min(text.len()));
            let window = &text[phrase_end..window_end];

            // Try scanning candidate positions inside `window` after optional separator/filler.
            let mut offset = 0usize;
            let mut newline_count = 0usize;
            while offset < window.len() {
                let sub = &window[offset..];
                let ch = sub.chars().next().unwrap();

                // Stop if we cross a sentence break (unless we haven't checked a trailing newline yet).
                if matches!(ch, ';' | '!' | '?') || (ch == '.' && !sub[1..].starts_with('\n')) {
                    break;
                }
                if ch == '\n' {
                    newline_count += 1;
                    if newline_count > 2 {
                        break;
                    }
                }

                let at_boundary = offset == 0
                    || !window[..offset]
                        .chars()
                        .next_back()
                        .is_some_and(|c| c.is_ascii_alphanumeric());

                if at_boundary && (ch.is_ascii_alphanumeric() || matches!(ch, '"' | '\'' | '(' | '[')) {
                    if let Some((raw, rel_s, rel_e, code)) = find_candidate_at_start(sub) {
                        if rel_s <= 1 {
                            let abs_start = phrase_end + offset + rel_s;
                            let abs_end = phrase_end + offset + rel_e;
                            if !is_rejected_by_context(text, abs_start, abs_end, &code, false) {
                                return Some(ExtractedVerificationCode {
                                    code,
                                    raw: raw.to_string(),
                                });
                            }
                        }
                    }
                }

                offset += ch.len_utf8();
            }
        }
    }

    None
}

fn scan_standalone_lines(text: &str) -> Option<ExtractedVerificationCode> {
    let mut offset = 0usize;
    let mut last_non_empty = "";

    for raw_line in text.split('\n') {
        let trimmed = raw_line.trim();
        let line_start = offset + raw_line.find(trimmed).unwrap_or(0);
        offset += raw_line.len() + 1;

        if trimmed.is_empty() {
            continue;
        }

        let unwrapped = trimmed
            .trim_start_matches(|c: char| matches!(c, '"' | '\'' | '`' | '(' | '['))
            .trim_end_matches(|c: char| matches!(c, '"' | '\'' | '`' | ')' | ']' | '.'))
            .trim();

        if let Some(code) = normalize_candidate(unwrapped) {
            let prev_lower = last_non_empty.to_ascii_lowercase();
            let preceded_by_prompt = prev_lower.ends_with(':')
                || LABEL_PHRASES.iter().any(|p| prev_lower.contains(p))
                || prev_lower.contains("code");
            let strict_year_guard = !preceded_by_prompt;
            if !is_rejected_by_context(
                text,
                line_start,
                line_start + trimmed.len(),
                &code,
                strict_year_guard,
            ) {
                return Some(ExtractedVerificationCode {
                    code,
                    raw: unwrapped.to_string(),
                });
            }
        }

        last_non_empty = trimmed;
    }

    None
}

fn scan_direct_patterns(
    text: &str,
    allow_medium_context: bool,
) -> Option<ExtractedVerificationCode> {
    if text.is_empty() {
        return None;
    }
    if let Some(hit) = scan_google_codes(text) {
        return Some(hit);
    }
    if let Some(hit) = scan_code_before_label(text, allow_medium_context) {
        return Some(hit);
    }
    if let Some(hit) = scan_verb_before_code(text) {
        return Some(hit);
    }
    scan_label_before_code(text, allow_medium_context)
}

/// Extracts a high-confidence authentication / verification / OTP code from an email's
/// subject, plain text body, HTML body, and/or snippet.
pub fn extract_verification_code(
    subject: Option<&str>,
    body_text: Option<&str>,
    body_html: Option<&str>,
    snippet: Option<&str>,
) -> Option<ExtractedVerificationCode> {
    let subj = scrub_non_code_artifacts(subject.unwrap_or_default())
        .trim()
        .to_string();
    let plain = scrub_non_code_artifacts(body_text.unwrap_or_default())
        .trim()
        .to_string();
    let html_text = body_html
        .filter(|h| !h.trim().is_empty())
        .map(|h| scrub_non_code_artifacts(&extract_text_for_otp_from_html(h)))
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let snip = scrub_non_code_artifacts(snippet.unwrap_or_default())
        .trim()
        .to_string();

    let combined_body = if !plain.is_empty() {
        plain.as_str()
    } else if !html_text.is_empty() {
        html_text.as_str()
    } else {
        snip.as_str()
    };
    let combined_lower = format!("{subj}\n{combined_body}").to_ascii_lowercase();
    let strong = has_strong_otp_context(&combined_lower);
    let medium = !strong && has_medium_otp_context(&combined_lower);

    if !strong && !medium {
        return None;
    }

    // 1. Subject fast path
    if !subj.is_empty() {
        if let Some(hit) = scan_direct_patterns(&subj, strong || medium) {
            return Some(hit);
        }
    }

    // 2. Body sources in preference order
    let mut body_candidates: Vec<&str> = Vec::with_capacity(3);
    if !plain.is_empty() {
        body_candidates.push(plain.as_str());
    }
    if !html_text.is_empty() && html_text != plain {
        body_candidates.push(html_text.as_str());
    }
    if !snip.is_empty() && snip != plain && snip != html_text {
        body_candidates.push(snip.as_str());
    }

    for body in &body_candidates {
        if let Some(hit) = scan_direct_patterns(body, strong || medium) {
            return Some(hit);
        }
    }

    // 3. Standalone-line layout fallback
    for body in &body_candidates {
        if let Some(hit) = scan_standalone_lines(body) {
            return Some(hit);
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_google_g_prefix_code() {
        let hit = extract_verification_code(
            Some("Google verification code"),
            Some("G-482910 is your Google verification code."),
            None,
            None,
        )
        .expect("should extract Google code");
        assert_eq!(hit.code, "482910");
        assert_eq!(hit.raw, "G-482910");
    }

    #[test]
    fn extracts_subject_and_label_before_code_variants() {
        assert_eq!(
            extract_verification_code(
                Some("849201 is your Acme login code"),
                Some("Enter this code to finish signing in."),
                None,
                None,
            )
            .map(|h| h.code)
            .as_deref(),
            Some("849201")
        );

        assert_eq!(
            extract_verification_code(
                Some("Sign-in request"),
                Some("Your verification code for GitHub is 739104. It expires in 15 minutes."),
                None,
                None,
            )
            .map(|h| h.code)
            .as_deref(),
            Some("739104")
        );

        assert_eq!(
            extract_verification_code(
                Some("Apple Account Code"),
                Some("Your Apple Account Code is: 391 847. Do not share it."),
                None,
                None,
            )
            .map(|h| h.code)
            .as_deref(),
            Some("391847")
        );

        assert_eq!(
            extract_verification_code(
                Some("Login verification"),
                Some("Use verification code 482-910 to sign in."),
                None,
                None,
            )
            .map(|h| h.code)
            .as_deref(),
            Some("482910")
        );
    }

    #[test]
    fn extracts_alphanumeric_and_standalone_and_html_table_codes() {
        assert_eq!(
            extract_verification_code(
                Some("Slack confirmation code: X7K-9M2"),
                Some("Enter this code to sign in to your workspace."),
                None,
                None,
            )
            .map(|h| h.code)
            .as_deref(),
            Some("X7K-9M2")
        );

        assert_eq!(
            extract_verification_code(
                Some("Steam Guard"),
                Some("Here is the Steam Guard code you need to login to account alex: K7M9P"),
                None,
                None,
            )
            .map(|h| h.code)
            .as_deref(),
            Some("K7M9P")
        );

        assert_eq!(
            extract_verification_code(
                Some("Your Amazon verification code"),
                Some("To authenticate, please use the following One Time Password (OTP):\n\n592041\n\nDon't share this OTP."),
                None,
                None,
            )
            .map(|h| h.code)
            .as_deref(),
            Some("592041")
        );

        let html = r#"
            <html><head><style>.code{color:#123456;}</style></head>
            <body>
              <p>Enter this verification code to sign in:</p>
              <table><tr><td>4</td><td>8</td><td>2</td><td>9</td><td>1</td><td>0</td></tr></table>
            </body></html>
        "#;
        assert_eq!(
            extract_verification_code(Some("Sign-in verification"), None, Some(html), None)
                .map(|h| h.code)
                .as_deref(),
            Some("482910")
        );
    }

    #[test]
    fn rejects_false_positives() {
        assert!(extract_verification_code(
            Some("Order confirmation #482910"),
            Some("Thank you for your order confirmation #482910. Order total: $1299.00."),
            None,
            None,
        )
        .is_none());

        assert!(extract_verification_code(
            Some("Your flight confirmation code: K7M9P2"),
            Some("Check-in opens 24 hours before departure. Airline itinerary for passenger Alex."),
            None,
            None,
        )
        .is_none());

        assert!(extract_verification_code(
            Some("Save 25% today!"),
            Some("Use promo code SAVE2026 at checkout to confirm your discount."),
            None,
            None,
        )
        .is_none());

        assert!(extract_verification_code(
            Some("Security alert: Password changed"),
            Some("Your password was updated on Dec 23, 2026.\n\n© 2026 Acme Corp, San Francisco, CA 94105"),
            None,
            None,
        )
        .is_none());

        assert!(extract_verification_code(
            Some("Verify your account"),
            Some("Call 800-555-0199 to verify your account security settings."),
            None,
            None,
        )
        .is_none());

        assert!(extract_verification_code(
            Some("Verify your email"),
            Some("Click https://example.com/verify?code=482910 to verify your email address."),
            None,
            None,
        )
        .is_none());
    }
}
