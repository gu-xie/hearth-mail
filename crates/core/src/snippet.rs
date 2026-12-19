//! Clean message preview / snippet extraction for plain text and HTML emails.
//!
//! Guarantees that message-list previews never leak `<style>`, `<head>`, `<script>`,
//! HTML comments, MSO conditional blocks, or leftover CSS rules and at-rules
//! (`@media`, `@import`, `@font-face`), while preserving ordinary plain text
//! (including text that happens to contain braces like `{name}` or JSON).

/// Maximum character length of generated message/thread preview snippets.
pub const MAX_SNIPPET_CHARS: usize = 180;

const IGNORED_HTML_ELEMENTS: &[&str] = &[
    "head", "style", "script", "noscript", "title", "template", "svg", "iframe", "object", "xml",
];

const BLOCK_HTML_ELEMENTS: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "br",
    "caption",
    "dd",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "li",
    "main",
    "nav",
    "ol",
    "p",
    "pre",
    "section",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "ul",
];

const HTML_SELECTOR_TAGS: &[&str] = &[
    "a",
    "abbr",
    "address",
    "article",
    "aside",
    "audio",
    "b",
    "blockquote",
    "body",
    "br",
    "button",
    "canvas",
    "caption",
    "center",
    "cite",
    "code",
    "col",
    "colgroup",
    "dd",
    "del",
    "details",
    "div",
    "dl",
    "dt",
    "em",
    "fieldset",
    "figcaption",
    "figure",
    "font",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "html",
    "i",
    "iframe",
    "img",
    "input",
    "ins",
    "label",
    "li",
    "main",
    "mark",
    "nav",
    "ol",
    "p",
    "path",
    "pre",
    "q",
    "s",
    "section",
    "select",
    "small",
    "span",
    "strong",
    "sub",
    "summary",
    "sup",
    "svg",
    "table",
    "tbody",
    "td",
    "textarea",
    "tfoot",
    "th",
    "thead",
    "tr",
    "u",
    "ul",
    "video",
];

const STATEMENT_AT_RULES: &[&str] = &["import", "charset", "namespace"];

const BLOCK_AT_RULES: &[&str] = &[
    "media",
    "font-face",
    "supports",
    "keyframes",
    "-webkit-keyframes",
    "-moz-keyframes",
    "-o-keyframes",
    "page",
    "layer",
    "container",
    "-ms-viewport",
    "-o-viewport",
    "document",
    "-moz-document",
];

const KNOWN_CSS_PROPERTY_PREFIXES: &[&str] = &[
    "mso-",
    "-webkit-",
    "-ms-",
    "-moz-",
    "-o-",
    "--",
    "background",
    "border",
    "margin",
    "padding",
    "font",
    "text",
    "line-",
    "letter-",
    "word-",
    "white-",
    "vertical-",
    "list-",
    "table-",
    "outline",
    "overflow",
    "box-",
    "flex",
    "grid",
    "align-",
    "justify-",
    "min-",
    "max-",
    "column",
    "transition",
    "transform",
    "animation",
    "clip",
    "pointer-",
    "user-",
    "scroll-",
    "object-",
    "aspect-",
    "backdrop-",
    "break-",
    "page-break-",
];

const KNOWN_CSS_PROPERTIES: &[&str] = &[
    "appearance",
    "bottom",
    "clear",
    "color",
    "content",
    "cursor",
    "direction",
    "display",
    "fill",
    "filter",
    "float",
    "gap",
    "height",
    "hyphens",
    "inset",
    "isolation",
    "left",
    "opacity",
    "order",
    "orphans",
    "position",
    "quotes",
    "resize",
    "right",
    "size",
    "src",
    "stroke",
    "tab-size",
    "top",
    "unicode-range",
    "visibility",
    "widows",
    "width",
    "z-index",
    "zoom",
];

/// Builds a clean preview snippet from a message's MIME parts and optional provider snippet.
///
/// Precedence:
/// 1. `body_html` (`text/html`), extracting visible text (keeping preheaders while stripping
///    non-visible elements, comments, MSO conditionals, CSS, URLs, leading Markdown markers,
///    and separator runs), decoding entities, and collapsing whitespace.
/// 2. `body_text` (`text/plain`), cleaned of CSS, `[url]`, `<url>`, `[alt](url)` (keeping alt),
///    bare `http(s)://` URLs, leading Markdown markers, and separator runs.
/// 3. `fallback_snippet` (e.g., provider-supplied snippet or previously stored snippet), cleaned
///    through the same sanitizer so raw CSS/HTML/URLs/markup never leak.
///
/// If cleaning empties a source, falls through to the next source.
pub fn build_snippet(
    body_text: Option<&str>,
    body_html: Option<&str>,
    fallback_snippet: Option<&str>,
) -> String {
    if let Some(html) = body_html.map(str::trim).filter(|s| !s.is_empty()) {
        let cleaned = clean_html_for_snippet(html);
        if !cleaned.is_empty() {
            return truncate_snippet(&cleaned);
        }
    }

    if let Some(text) = body_text.map(str::trim).filter(|s| !s.is_empty()) {
        let cleaned = clean_plain_text_for_snippet(text);
        if !cleaned.is_empty() {
            return truncate_snippet(&cleaned);
        }
    }

    if let Some(fallback) = fallback_snippet.map(str::trim).filter(|s| !s.is_empty()) {
        let cleaned = sanitize_snippet_text(fallback);
        if !cleaned.is_empty() {
            return truncate_snippet(&cleaned);
        }
    }

    String::new()
}

/// Sanitizes an arbitrary snippet string (such as a provider snippet or legacy DB snippet)
/// by stripping any HTML markup/comments/style/script/head/MSO blocks, decoding entities,
/// scrubbing leftover CSS rules/at-rules, removing URLs/Markdown markers/separator runs,
/// and collapsing whitespace.
pub fn sanitize_snippet_text(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_html = strip_html_to_text(trimmed);
    let decoded = decode_html_entities(&without_html);
    let without_css = strip_css_blocks(&decoded);
    let cleaned = clean_markdown_and_urls(&without_css);
    let normalized = collapse_whitespace_and_invisibles(&cleaned);
    truncate_snippet(&normalized)
}

/// Extracts visible, entity-decoded, whitespace-collapsed plain text from an HTML body.
///
/// Strips `<head>`, `<style>`, `<script>`, `<noscript>`, `<title>`, `<template>`, `<svg>`,
/// `<iframe>`, `<object>`, `<xml>`, HTML comments, MSO conditional blocks, leftover CSS
/// rules/at-rules, and invisible preheader spacer characters.
pub fn extract_visible_text_from_html(html: &str) -> String {
    if html.trim().is_empty() {
        return String::new();
    }
    let without_html = strip_html_to_text(html);
    let decoded = decode_html_entities(&without_html);
    let without_css = strip_css_blocks(&decoded);
    collapse_whitespace_and_invisibles(&without_css)
}

fn clean_html_for_snippet(html: &str) -> String {
    if html.trim().is_empty() {
        return String::new();
    }
    let without_html = strip_html_to_text(html);
    let decoded = decode_html_entities(&without_html);
    let without_css = strip_css_blocks(&decoded);
    let cleaned = clean_markdown_and_urls(&without_css);
    collapse_whitespace_and_invisibles(&cleaned)
}

fn clean_plain_text_for_snippet(text: &str) -> String {
    if looks_like_html_document(text) {
        return clean_html_for_snippet(text);
    }
    let without_css = strip_css_blocks(text);
    let cleaned = clean_markdown_and_urls(&without_css);
    collapse_whitespace_and_invisibles(&cleaned)
}

fn looks_like_html_document(text: &str) -> bool {
    let sample: String = text.chars().take(4096).collect();
    let lower = sample.to_ascii_lowercase();
    lower.contains("<!doctype html")
        || lower.contains("<html")
        || lower.contains("<head")
        || lower.contains("<style")
        || lower.contains("<script")
        || lower.contains("<body")
        || lower.contains("<!--[if ")
}

fn truncate_snippet(text: &str) -> String {
    let truncated: String = text.chars().take(MAX_SNIPPET_CHARS).collect();
    truncated.trim_end().to_string()
}

fn collapse_whitespace_and_invisibles(input: &str) -> String {
    let mut out = String::with_capacity(input.len().min(1024));
    let mut prev_space = true;
    for ch in input.chars() {
        if is_invisible_spacer(ch) {
            continue;
        }
        if ch.is_whitespace() || ch == '\u{00A0}' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

fn is_invisible_spacer(ch: char) -> bool {
    matches!(
        ch,
        '\0' // NUL control byte
        | '\u{00AD}' // soft hyphen
        | '\u{034F}' // combining grapheme joiner (&#847;)
        | '\u{061C}' // arabic letter mark
        | '\u{180E}' // mongolian vowel separator
        | '\u{200B}' // zero-width space
        | '\u{200C}' // zero-width non-joiner (&zwnj;)
        | '\u{200D}' // zero-width joiner (&zwj;)
        | '\u{200E}' // left-to-right mark
        | '\u{200F}' // right-to-left mark
        | '\u{2060}' // word joiner
        | '\u{FEFF}' // zero-width no-break space / BOM
    )
}

/// Removes Markdown links (`[alt](url)` keeping `alt`), bracketed/angle-bracketed/parenthesized
/// URLs (`[url]`, `<url>`, `(url)`), bare `http(s)://` URLs, separator runs of 3+ `-`, `=`, `_`,
/// or `*`, and leading Markdown markers (`#`, `*`, `>`) per line.
fn clean_markdown_and_urls(input: &str) -> String {
    let without_invisibles: std::borrow::Cow<'_, str> = if input.chars().any(is_invisible_spacer) {
        std::borrow::Cow::Owned(
            input
                .chars()
                .filter(|&c| !is_invisible_spacer(c))
                .collect::<String>(),
        )
    } else {
        std::borrow::Cow::Borrowed(input)
    };
    let without_md_links = replace_markdown_links(&without_invisibles);
    let without_urls = strip_urls(&without_md_links);
    let without_seps = strip_separator_runs(&without_urls);
    strip_leading_markdown_markers(&without_seps)
}

fn starts_with_http_scheme(s: &str) -> bool {
    starts_with_ignore_ascii_case(s, "http://") || starts_with_ignore_ascii_case(s, "https://")
}

fn push_space_between_tokens(out: &mut String, next_char: Option<char>) {
    if out.is_empty() || out.ends_with(char::is_whitespace) {
        return;
    }
    if let Some(ch) = next_char {
        if !ch.is_whitespace() && !matches!(ch, ',' | '.' | ';' | ':' | '!' | '?' | ')' | ']') {
            out.push(' ');
        }
    }
}

/// Replaces Markdown links/images (`[alt](http(s)://...)` and `![alt](http(s)://...)`)
/// with their `alt` text. Runs up to 4 passes to unwrap nested forms such as
/// `[![Logo](https://cdn.example.com/logo.png)](https://click.example.com/go)`.
fn replace_markdown_links(input: &str) -> String {
    if !input.contains('[') || !input.contains('(') {
        return input.to_string();
    }

    let mut current = input.to_string();
    for _ in 0..4 {
        let (next, changed) = replace_markdown_links_once(&current);
        current = next;
        if !changed {
            break;
        }
    }
    current
}

fn replace_markdown_links_once(input: &str) -> (String, bool) {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    let mut changed = false;

    while i < len {
        let bracket_open = if bytes[i] == b'!' && bytes.get(i + 1) == Some(&b'[') {
            Some(i + 1)
        } else if bytes[i] == b'[' {
            Some(i)
        } else {
            None
        };

        if let Some(open) = bracket_open {
            if let Some((alt_start, alt_end, after_link)) = try_parse_markdown_link(input, open) {
                let alt = &input[alt_start..alt_end];
                if alt.trim().is_empty() {
                    let next_ch = input[after_link..].chars().next();
                    push_space_between_tokens(&mut out, next_ch);
                } else {
                    out.push_str(alt);
                }
                i = after_link;
                changed = true;
                continue;
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    (out, changed)
}

fn try_parse_markdown_link(input: &str, bracket_open: usize) -> Option<(usize, usize, usize)> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut p = bracket_open + 1;
    let max_alt_end = (p + 1024).min(len);
    let mut depth = 1usize;

    while p < max_alt_end {
        match bytes[p] {
            b'\\' if p + 1 < max_alt_end => {
                p += 2;
                continue;
            }
            b'[' => depth += 1,
            b']' => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            b'\n' if p + 1 < max_alt_end && bytes[p + 1] == b'\n' => return None,
            b'\r'
                if p + 3 < max_alt_end
                    && bytes[p + 1] == b'\n'
                    && bytes[p + 2] == b'\r'
                    && bytes[p + 3] == b'\n' =>
            {
                return None;
            }
            _ => {}
        }
        p += 1;
    }

    if depth != 0 || p >= len || bytes[p] != b']' {
        return None;
    }

    let bracket_close = p;
    if bytes.get(bracket_close + 1) != Some(&b'(') {
        return None;
    }

    let after_link = parse_markdown_link_dest(input, bracket_close + 1)?;
    Some((bracket_open + 1, bracket_close, after_link))
}

fn parse_markdown_link_dest(input: &str, paren_open: usize) -> Option<usize> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut p = paren_open + 1;

    while p < len && matches!(bytes[p], b' ' | b'\t') {
        p += 1;
    }
    if p >= len {
        return None;
    }

    let angle_wrapped = if bytes[p] == b'<' {
        p += 1;
        true
    } else {
        false
    };

    if !starts_with_http_scheme(&input[p..]) {
        return None;
    }

    let mut q = p;
    if angle_wrapped {
        while q < len {
            let b = bytes[q];
            if b == b'>' {
                q += 1;
                break;
            }
            if b.is_ascii_whitespace() {
                return None;
            }
            q += 1;
        }
    } else {
        let mut paren_depth = 0usize;
        while q < len {
            let ch = input[q..].chars().next().unwrap();
            if ch.is_whitespace() {
                break;
            }
            if ch == '(' {
                paren_depth += 1;
            } else if ch == ')' {
                if paren_depth == 0 {
                    break;
                }
                paren_depth -= 1;
            }
            q += ch.len_utf8();
        }
    }

    // Truncated right inside the URL at EOF (e.g., stored fallback snippet cut off at 180 chars).
    if q == len {
        return Some(len);
    }

    while q < len && matches!(bytes[q], b' ' | b'\t') {
        q += 1;
    }
    if q < len && bytes[q] == b')' {
        return Some(q + 1);
    }

    // Optional quoted link title: `[alt](https://example.com "Title")`
    if q < len && matches!(bytes[q], b'"' | b'\'') {
        let quote = bytes[q];
        q += 1;
        while q < len {
            let b = bytes[q];
            if b == b'\n' || b == b'\r' {
                return None;
            }
            if b == b'\\' && q + 1 < len {
                q += 2;
                continue;
            }
            if b == quote {
                q += 1;
                break;
            }
            q += 1;
        }
        while q < len && matches!(bytes[q], b' ' | b'\t') {
            q += 1;
        }
        if q < len && bytes[q] == b')' {
            return Some(q + 1);
        }
    }

    None
}

/// Removes `[url]`, `<url>`, `(url)`, and bare `http(s)://` URLs while preserving newlines
/// and surrounding readable text in order.
fn strip_urls(input: &str) -> String {
    if !input.contains("://") {
        return input.to_string();
    }

    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;

    while i < len {
        // 1. Wrapped URLs: `[url]`, `<url>`, `(url)` (including truncated at EOF).
        if matches!(bytes[i], b'[' | b'<' | b'(') {
            if let Some(after) = try_skip_wrapped_url(input, i) {
                let next_ch = input[after..].chars().next();
                push_space_between_tokens(&mut out, next_ch);
                i = after;
                continue;
            }
        }

        // 2. Bare `http://` or `https://` URLs.
        if (bytes[i] == b'h' || bytes[i] == b'H')
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
            && starts_with_http_scheme(&input[i..])
        {
            if let Some(after) = scan_bare_url_end(input, i) {
                let next_ch = input[after..].chars().next();
                push_space_between_tokens(&mut out, next_ch);
                i = after;
                continue;
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn try_skip_wrapped_url(input: &str, start: usize) -> Option<usize> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let close_byte = match bytes[start] {
        b'[' => b']',
        b'<' => b'>',
        b'(' => b')',
        _ => return None,
    };

    let mut p = start + 1;
    while p < len && matches!(bytes[p], b' ' | b'\t') {
        p += 1;
    }
    if p >= len || !starts_with_http_scheme(&input[p..]) {
        return None;
    }

    let mut q = p;
    let mut paren_depth = 0usize;
    while q < len {
        let ch = input[q..].chars().next().unwrap();
        if ch.is_whitespace() {
            break;
        }
        if close_byte == b')' {
            if ch == '(' {
                paren_depth += 1;
            } else if ch == ')' {
                if paren_depth == 0 {
                    break;
                }
                paren_depth -= 1;
            }
        } else if ch as u32 == u32::from(close_byte) {
            break;
        }
        q += ch.len_utf8();
    }

    let mut r = q;
    while r < len && matches!(bytes[r], b' ' | b'\t') {
        r += 1;
    }

    if r < len && bytes[r] == close_byte {
        return Some(r + 1);
    }
    // Truncated wrapped URL at EOF (e.g., `[https://cdn.example.com/very/long/trun...`).
    if r == len {
        return Some(len);
    }
    None
}

fn scan_bare_url_end(input: &str, start: usize) -> Option<usize> {
    let len = input.len();
    let scheme_len = if starts_with_ignore_ascii_case(&input[start..], "https://") {
        8
    } else if starts_with_ignore_ascii_case(&input[start..], "http://") {
        7
    } else {
        return None;
    };

    let mut q = start + scheme_len;
    let mut paren_depth = 0usize;
    while q < len {
        let ch = input[q..].chars().next().unwrap();
        if ch.is_whitespace() || matches!(ch, '<' | '>' | '[' | ']' | '"' | '\'' | '{' | '}') {
            break;
        }
        if ch == '(' {
            paren_depth += 1;
        } else if ch == ')' {
            if paren_depth == 0 {
                break;
            }
            paren_depth -= 1;
        }
        q += ch.len_utf8();
    }

    // Require at least one character after `://` unless truncated right at EOF.
    if q == start + scheme_len && q < len {
        return None;
    }
    Some(q)
}

/// Removes separator runs of 3 or more consecutive `-`, `=`, `_`, or `*` characters
/// while preserving newlines.
fn strip_separator_runs(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        if matches!(ch, '-' | '=' | '_' | '*') {
            let mut count = 1usize;
            while chars.peek() == Some(&ch) {
                chars.next();
                count += 1;
            }
            if count >= 3 {
                push_space_between_tokens(&mut out, chars.peek().copied());
            } else {
                for _ in 0..count {
                    out.push(ch);
                }
            }
        } else {
            out.push(ch);
        }
    }

    out
}

/// Strips leading Markdown markers (`#`, `*`, `>`) from the beginning of each line.
fn strip_leading_markdown_markers(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut first = true;
    for line in input.split('\n') {
        if !first {
            out.push('\n');
        }
        first = false;
        out.push_str(strip_leading_markdown_markers_from_line(line));
    }
    out
}

fn strip_leading_markdown_markers_from_line(mut line: &str) -> &str {
    loop {
        let trimmed = line.trim_start_matches([' ', '\t', '\r', '\u{00A0}']);
        if let Some(rest) = trimmed.strip_prefix('>') {
            line = rest;
            continue;
        }
        if trimmed.starts_with('#') {
            let after_hashes = trimmed.trim_start_matches('#');
            if after_hashes.is_empty() || after_hashes.starts_with([' ', '\t', '\r', '\u{00A0}']) {
                line = after_hashes;
                continue;
            }
        }
        if let Some(rest) = trimmed.strip_prefix('*') {
            if rest.is_empty() || rest.starts_with([' ', '\t', '\r', '\u{00A0}']) {
                line = rest;
                continue;
            }
        }
        return trimmed;
    }
}

/// Strips HTML tags, comments, MSO conditionals, and non-visible container elements
/// (`<head>`, `<style>`, `<script>`, etc.), inserting spaces at block boundaries while
/// leaving non-HTML angle brackets like `<user@example.com>` or `3 < 5` intact.
fn strip_html_to_text(html: &str) -> String {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len.min(4096));
    let mut i = 0usize;

    while i < len {
        if bytes[i] == b'<' {
            let rest = &html[i..];

            // 1. HTML comments and MSO conditional blocks (`<!-- ... -->`).
            if rest.starts_with("<!--") {
                if let Some(after) = skip_html_comment_or_mso(html, i) {
                    push_space_if_needed(&mut out);
                    i = after;
                } else {
                    break;
                }
                continue;
            }

            // 2. CDATA blocks (`<![CDATA[ ... ]]>`).
            if starts_with_ignore_ascii_case(rest, "<![cdata[") {
                if let Some(rel) = find_ascii_case_insensitive(&html[i + 9..], "]]>") {
                    push_space_if_needed(&mut out);
                    i = i + 9 + rel + 3;
                } else {
                    break;
                }
                continue;
            }

            // 3. Downlevel-revealed MSO directives (`<![if mso]> ... <![endif]>` / `<![if !mso]>`).
            if starts_with_ignore_ascii_case(rest, "<![if")
                && rest
                    .as_bytes()
                    .get(5)
                    .is_some_and(|b| b.is_ascii_whitespace() || *b == b'(')
            {
                let cond_tail = rest[5..].trim_start();
                let negated = cond_tail.starts_with('!') || cond_tail.starts_with("(!");
                if !negated {
                    if let Some(rel) = find_ascii_case_insensitive(&html[i + 5..], "<![endif]>") {
                        push_space_if_needed(&mut out);
                        i = i + 5 + rel + "<![endif]>".len();
                        continue;
                    }
                }
                if let Some(tag_end) = find_tag_end(bytes, i) {
                    push_space_if_needed(&mut out);
                    i = tag_end + 1;
                    continue;
                }
                break;
            }

            if starts_with_ignore_ascii_case(rest, "<![endif") {
                if let Some(tag_end) = find_tag_end(bytes, i) {
                    push_space_if_needed(&mut out);
                    i = tag_end + 1;
                    continue;
                }
                break;
            }

            // 4. Declarations (`<!DOCTYPE ...>`) and XML processing instructions (`<?xml ...?>`).
            if starts_with_ignore_ascii_case(rest, "<!doctype") || rest.starts_with("<?") {
                if let Some(tag_end) = find_tag_end(bytes, i) {
                    push_space_if_needed(&mut out);
                    i = tag_end + 1;
                    continue;
                }
                break;
            }

            // 5. Regular opening/closing HTML tags.
            if let Some(parsed) = parse_html_tag_header(bytes, i) {
                let tag_name = html[parsed.name_start..parsed.name_end].to_ascii_lowercase();

                if !parsed.is_closing && IGNORED_HTML_ELEMENTS.contains(&tag_name.as_str()) {
                    push_space_if_needed(&mut out);
                    let Some(open_end) = find_tag_end(bytes, i) else {
                        break;
                    };
                    if is_self_closing_tag(bytes, i, open_end) {
                        i = open_end + 1;
                        continue;
                    }
                    if let Some(after_close) =
                        skip_ignored_element_body(html, open_end + 1, &tag_name)
                    {
                        i = after_close;
                    } else {
                        break;
                    }
                    continue;
                }

                if let Some(tag_end) = find_tag_end(bytes, i) {
                    if BLOCK_HTML_ELEMENTS.contains(&tag_name.as_str()) {
                        push_space_if_needed(&mut out);
                    }
                    i = tag_end + 1;
                    continue;
                }

                // Truncated opening/closing tag at EOF (e.g., `<div class="card`).
                break;
            }
        }

        let ch = html[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn push_space_if_needed(out: &mut String) {
    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
        out.push(' ');
    }
}

/// Skips an HTML comment or MSO conditional block starting at `start` (pointing at `<!--`).
/// Returns the byte offset right after the comment/block, or `None` if unclosed.
fn skip_html_comment_or_mso(html: &str, start: usize) -> Option<usize> {
    let after_open = start + 4;
    let tail = html.get(after_open..)?;
    let trimmed_tail = tail.trim_start_matches(|c: char| c.is_ascii_whitespace());

    // Check for MSO conditional comment (`<!--[if ...`).
    if starts_with_ignore_ascii_case(trimmed_tail, "[if")
        && trimmed_tail
            .as_bytes()
            .get(3)
            .is_some_and(|b| b.is_ascii_whitespace() || *b == b'(')
    {
        if let Some(first_close) = tail.find("-->") {
            let inner_trimmed = tail[..first_close].trim_end();
            // Downlevel-revealed opener such as `<!--[if !mso]><!-->` (where `<!-->` shares `--`)
            // or `<!--[if !mso]><!-- -->`: only strip the opener comment itself so the revealed
            // HTML following it is preserved.
            if inner_trimmed.ends_with("<!") || inner_trimmed.ends_with("<!--") {
                return Some(after_open + first_close + 3);
            }
        }

        // Downlevel-hidden MSO block: skip all the way through `<![endif]-->` if present
        // (even if there are nested comments inside the MSO block).
        if let Some(endif_pos) = find_ascii_case_insensitive(tail, "<![endif]-->") {
            return Some(after_open + endif_pos + "<![endif]-->".len());
        }
        if let Some(endif_pos) = find_ascii_case_insensitive(tail, "<![endif]--") {
            if let Some(gt) = tail[endif_pos..].find('>') {
                return Some(after_open + endif_pos + gt + 1);
            }
        }
    }

    tail.find("-->").map(|pos| after_open + pos + 3)
}

struct ParsedTagHeader {
    is_closing: bool,
    name_start: usize,
    name_end: usize,
}

/// Parses an HTML tag header at `start` (where `bytes[start] == b'<'`).
/// Rejects non-tags like `3 < 5`, `<alex@example.com>`, and `<https://example.com>`.
fn parse_html_tag_header(bytes: &[u8], start: usize) -> Option<ParsedTagHeader> {
    let len = bytes.len();
    let mut p = start + 1;
    if p >= len {
        return None;
    }

    let is_closing = if bytes[p] == b'/' {
        p += 1;
        true
    } else {
        false
    };

    if p >= len || !bytes[p].is_ascii_alphabetic() {
        return None;
    }

    let name_start = p;
    while p < len
        && (bytes[p].is_ascii_alphanumeric() || bytes[p] == b'-' || bytes[p] == b':')
    {
        // Reject URLs like `<https://example.com>` as HTML tags.
        if bytes[p] == b':' && p + 2 < len && bytes[p + 1] == b'/' && bytes[p + 2] == b'/' {
            return None;
        }
        p += 1;
    }
    let name_end = p;

    // A valid HTML tag name must be followed by whitespace, `>`, `/`, or EOF (truncated tag).
    if p < len && !bytes[p].is_ascii_whitespace() && bytes[p] != b'>' && bytes[p] != b'/' {
        return None;
    }

    Some(ParsedTagHeader {
        is_closing,
        name_start,
        name_end,
    })
}

/// Finds the byte index of the closing `>` of an HTML tag starting at `start`,
/// respecting quoted attribute values (`title="a > b"`).
fn find_tag_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + 1;
    let mut quote: Option<u8> = None;
    let mut first_unquoted_gt: Option<usize> = None;

    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                } else if b == b'>' && first_unquoted_gt.is_none() {
                    first_unquoted_gt = Some(i);
                }
            }
            None => match b {
                b'>' => return Some(i),
                b'"' | b'\'' => quote = Some(b),
                _ => {}
            },
        }
        i += 1;
    }

    // If a quote inside a malformed tag was never closed, fall back to the first `>` seen.
    first_unquoted_gt
}

fn is_self_closing_tag(bytes: &[u8], tag_start: usize, tag_end: usize) -> bool {
    if tag_end <= tag_start + 1 {
        return false;
    }
    let mut p = tag_end - 1;
    while p > tag_start && bytes[p].is_ascii_whitespace() {
        p -= 1;
    }
    bytes[p] == b'/'
}

/// Skips from `body_start` (immediately after `<tag ...>`) through the matching `</tag>`.
///
/// For `<head>`, if `</head>` is missing but a `<body` tag appears later, stops right
/// before `<body` so malformed HTML without `</head>` still preserves visible body text.
fn skip_ignored_element_body(html: &str, body_start: usize, tag_name: &str) -> Option<usize> {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut i = body_start;
    let mut depth = 1usize;
    let can_nest = matches!(tag_name, "svg" | "template" | "object");

    while i < len {
        if bytes[i] == b'<' {
            // If `<head>` is unclosed before `<body>`, stop right before `<body>`.
            if tag_name == "head" {
                if let Some(parsed) = parse_html_tag_header(bytes, i) {
                    if !parsed.is_closing
                        && html[parsed.name_start..parsed.name_end].eq_ignore_ascii_case("body")
                    {
                        return Some(i);
                    }
                }
            }

            if let Some(parsed) = parse_html_tag_header(bytes, i) {
                if html[parsed.name_start..parsed.name_end].eq_ignore_ascii_case(tag_name) {
                    if parsed.is_closing {
                        depth -= 1;
                        if depth == 0 {
                            let end = find_tag_end(bytes, i)?;
                            return Some(end + 1);
                        }
                    } else if can_nest {
                        if let Some(end) = find_tag_end(bytes, i) {
                            if !is_self_closing_tag(bytes, i, end) {
                                depth += 1;
                            }
                            i = end + 1;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    None
}

/// Decodes common HTML named and numeric (`&#NNN;`, `&#xHHH;`) character entities into plain text.
pub fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }

    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;

    while i < len {
        if bytes[i] == b'&' {
            if let Some(rel_semi) = input[i + 1..].find(';') {
                // Entity names/numbers are short (longest standard named entity is <= 32 chars).
                if rel_semi > 0 && rel_semi <= 32 {
                    let entity = &input[i + 1..i + 1 + rel_semi];
                    if let Some(decoded) = decode_single_entity(entity) {
                        out.push_str(&decoded);
                        i = i + 1 + rel_semi + 1;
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
        if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let code = u32::from_str_radix(hex, 16).ok()?;
        return decode_numeric_codepoint(code);
    }

    if let Some(dec) = entity.strip_prefix('#') {
        if dec.is_empty() || !dec.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let code = dec.parse::<u32>().ok()?;
        return decode_numeric_codepoint(code);
    }

    let mapped = match entity.to_ascii_lowercase().as_str() {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" | "ensp" | "emsp" | "thinsp" => " ",
        "ndash" => "–",
        "mdash" => "—",
        "hellip" => "…",
        "lsquo" => "‘",
        "rsquo" => "’",
        "sbquo" => "‚",
        "ldquo" => "“",
        "rdquo" => "”",
        "bdquo" => "„",
        "bull" => "•",
        "middot" => "·",
        "copy" => "©",
        "reg" => "®",
        "trade" => "™",
        "euro" => "€",
        "pound" => "£",
        "yen" => "¥",
        "cent" => "¢",
        "sect" => "§",
        "deg" => "°",
        "plusmn" => "±",
        "times" => "×",
        "divide" => "÷",
        "larr" => "←",
        "rarr" => "→",
        "uarr" => "↑",
        "darr" => "↓",
        "laquo" => "«",
        "raquo" => "»",
        "lsaquo" => "‹",
        "rsaquo" => "›",
        "zwnj" | "zwj" | "shy" | "lrm" | "rlm" => "",
        _ => return None,
    };
    Some(mapped.to_string())
}

fn decode_numeric_codepoint(code: u32) -> Option<String> {
    if code == 0 {
        return None;
    }
    if code == 0xA0 {
        return Some(" ".to_string());
    }
    // Map common Windows-1252 C1 numeric references often used in HTML emails.
    let cp = match code {
        0x80 => 0x20AC, // €
        0x82 => 0x201A, // ‚
        0x84 => 0x201E, // „
        0x85 => 0x2026, // …
        0x91 => 0x2018, // ‘
        0x92 => 0x2019, // ’
        0x93 => 0x201C, // “
        0x94 => 0x201D, // ”
        0x95 => 0x2022, // •
        0x96 => 0x2013, // –
        0x97 => 0x2014, // —
        0x99 => 0x2122, // ™
        other => other,
    };
    let ch = char::from_u32(cp)?;
    if is_invisible_spacer(ch) {
        Some(String::new())
    } else {
        Some(ch.to_string())
    }
}

/// Removes leftover CSS at-rules (`@media`, `@import`, `@font-face`, etc.) and CSS
/// selector/declaration blocks (including truncated trailing CSS rules) while leaving
/// ordinary plain text with braces (such as `{first_name}` or JSON) intact.
pub fn strip_css_blocks(input: &str) -> String {
    if !input.contains('{') && !input.contains('@') {
        return input.to_string();
    }

    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    let mut last_css_end_out_len: Option<usize> = None;

    while i < len {
        // 1. CSS at-rules (`@import`, `@media`, `@font-face`, ...).
        if bytes[i] == b'@' && is_at_rule_boundary(bytes, i) {
            if let Some(after) = try_skip_css_at_rule(input, i) {
                trim_trailing_css_comment(&mut out);
                push_space_if_needed(&mut out);
                last_css_end_out_len = Some(out.len());
                i = after;
                continue;
            }
        }

        // 2. CSS declaration blocks (`selector { prop: val; ... }`).
        if bytes[i] == b'{' {
            let (block_end, is_truncated) = find_matching_brace(bytes, i);
            let inner = &input[i + 1..block_end];
            let sel_start = find_css_selector_start(&out);
            let selector = out[sel_start..].trim();
            let preceded_by_css = last_css_end_out_len
                .is_some_and(|pos| pos <= sel_start && out[pos..sel_start].trim().is_empty());

            if should_strip_css_rule(selector, inner, is_truncated, preceded_by_css) {
                out.truncate(sel_start);
                trim_trailing_css_comment(&mut out);
                push_space_if_needed(&mut out);
                last_css_end_out_len = Some(out.len());
                i = if is_truncated { len } else { block_end + 1 };
                continue;
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn is_at_rule_boundary(bytes: &[u8], pos: usize) -> bool {
    if pos == 0 {
        return true;
    }
    let prev = bytes[pos - 1];
    !(prev.is_ascii_alphanumeric() || matches!(prev, b'.' | b'_' | b'-' | b'+'))
}

fn try_skip_css_at_rule(input: &str, start: usize) -> Option<usize> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut p = start + 1;
    let kw_start = p;
    while p < len && (bytes[p].is_ascii_alphabetic() || bytes[p] == b'-') {
        p += 1;
    }
    if p == kw_start {
        return None;
    }
    let kw = input[kw_start..p].to_ascii_lowercase();

    // Statement at-rules: `@import ...;`, `@charset "...";`, `@namespace ...;`
    if STATEMENT_AT_RULES.contains(&kw.as_str()) {
        // Require whitespace, quote, or `(` right after keyword (rejects `@import.com`).
        let next = *bytes.get(p)?;
        if !(next.is_ascii_whitespace() || matches!(next, b'"' | b'\'' | b'(')) {
            return None;
        }
        let after_ws = input[p..].trim_start();
        if kw == "import"
            && !(after_ws.starts_with('"')
                || after_ws.starts_with('\'')
                || starts_with_ignore_ascii_case(after_ws, "url("))
        {
            return None;
        }
        if kw == "charset" && !(after_ws.starts_with('"') || after_ws.starts_with('\'')) {
            return None;
        }
        let mut q = p;
        let mut quote: Option<u8> = None;
        while q < len {
            let b = bytes[q];
            match quote {
                Some(qc) => {
                    if b == qc {
                        quote = None;
                    }
                }
                None => match b {
                    b'"' | b'\'' => quote = Some(b),
                    b';' => return Some(q + 1),
                    b'\n' | b'\r' => return Some(q),
                    _ => {}
                },
            }
            q += 1;
        }
        return Some(len);
    }

    // Block at-rules: `@media ... { ... }`, `@font-face { ... }`, etc.
    if BLOCK_AT_RULES.contains(&kw.as_str()) {
        let next = *bytes.get(p)?;
        if !(next.is_ascii_whitespace() || matches!(next, b'{' | b'(' | b':')) {
            return None;
        }
        let mut q = p;
        let mut quote: Option<u8> = None;
        let limit = (p + 300).min(len);
        while q < limit {
            let b = bytes[q];
            match quote {
                Some(qc) => {
                    if b == qc {
                        quote = None;
                    }
                }
                None => match b {
                    b'"' | b'\'' => quote = Some(b),
                    b'{' => {
                        let (block_end, is_truncated) = find_matching_brace(bytes, q);
                        return Some(if is_truncated { len } else { block_end + 1 });
                    }
                    b';' => return Some(q + 1),
                    _ => {}
                },
            }
            q += 1;
        }
        // Truncated `@media ...` / `@supports ...` right at EOF (e.g. truncated legacy snippet).
        if limit == len {
            return Some(len);
        }
    }

    None
}

/// Finds the matching `}` for a `{` at `open_pos`, tracking nested braces.
/// Returns `(end_pos, is_truncated)` where `end_pos` is the index of `}` or `bytes.len()`.
fn find_matching_brace(bytes: &[u8], open_pos: usize) -> (usize, bool) {
    let mut depth = 1usize;
    let mut i = open_pos + 1;
    let mut quote: Option<u8> = None;

    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) => {
                if b == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if b == q {
                    quote = None;
                }
            }
            None => match b {
                b'"' | b'\'' => quote = Some(b),
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return (i, false);
                    }
                }
                _ => {}
            },
        }
        i += 1;
    }

    (bytes.len(), true)
}

/// Walks backwards from the end of `out` to find where a CSS selector immediately
/// preceding `{` begins, without swallowing ordinary preceding prose words.
fn find_css_selector_start(out: &str) -> usize {
    let bytes = out.as_bytes();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    let mut pos = end;
    let mut best_start = end;

    while pos > 0 {
        let tok_end = pos;
        let mut paren_depth = 0usize;
        let mut bracket_depth = 0usize;
        let mut quote: Option<u8> = None;

        while pos > 0 {
            let b = bytes[pos - 1];
            if let Some(q) = quote {
                if b == q {
                    quote = None;
                }
                pos -= 1;
                continue;
            }
            match b {
                b'"' | b'\'' => {
                    quote = Some(b);
                    pos -= 1;
                }
                b')' => {
                    paren_depth += 1;
                    pos -= 1;
                }
                b'(' if paren_depth > 0 => {
                    paren_depth -= 1;
                    pos -= 1;
                }
                b']' => {
                    bracket_depth += 1;
                    pos -= 1;
                }
                b'[' if bracket_depth > 0 => {
                    bracket_depth -= 1;
                    pos -= 1;
                }
                _ if paren_depth > 0 || bracket_depth > 0 => {
                    pos -= 1;
                }
                _ if b.is_ascii_whitespace() => break,
                _ if is_selector_byte(b) => pos -= 1,
                _ => break,
            }
        }

        if pos == tok_end {
            break;
        }

        let token = &out[pos..tok_end];
        if !is_css_selector_token(token) {
            break;
        }

        best_start = pos;

        // Skip whitespace before the next selector token (stop on double newline / prose boundary).
        let mut ws_pos = pos;
        while ws_pos > 0 && bytes[ws_pos - 1].is_ascii_whitespace() {
            ws_pos -= 1;
        }
        if ws_pos == 0 || matches!(bytes[ws_pos - 1], b'}' | b';') {
            break;
        }
        pos = ws_pos;
    }

    best_start
}

fn is_selector_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'-' | b'_'
                | b'.'
                | b'#'
                | b':'
                | b','
                | b'*'
                | b'>'
                | b'+'
                | b'~'
                | b'['
                | b']'
                | b'='
                | b'"'
                | b'\''
                | b'('
                | b')'
                | b'^'
                | b'$'
                | b'|'
        )
}

fn is_css_selector_token(token: &str) -> bool {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Combinators & universal selector.
    if matches!(trimmed, ">" | "+" | "~" | "*" | ",") {
        return true;
    }
    // Reject trailing colons like `"Summary:"` (prose label, not a pseudo-class).
    if trimmed.ends_with(':') {
        return false;
    }
    // A comma-joined token like `html,body,td` or `body,`.
    if trimmed.contains(',') {
        let parts: Vec<&str> = trimmed.split(',').filter(|p| !p.is_empty()).collect();
        return !parts.is_empty() && parts.iter().all(|p| is_single_selector_atom(p));
    }
    is_single_selector_atom(trimmed)
}

fn is_single_selector_atom(atom: &str) -> bool {
    if atom.is_empty() {
        return false;
    }
    if matches!(atom, "*" | ">" | "+" | "~") {
        return true;
    }
    // Strong CSS selector punctuation: class `.foo`, id `#bar`, attr `[x]`, pseudo `:hover`,
    // combinator `div>p`, or namespace `o\:*`.
    if atom.starts_with('.') || atom.starts_with('#') || atom.starts_with('[') || atom.starts_with(':') {
        return atom.len() >= 2;
    }
    if atom.contains('.')
        || atom.contains('#')
        || atom.contains('[')
        || atom.contains('>')
        || atom.contains('+')
        || atom.contains('~')
    {
        // Reject decimal numbers / versions / domains with no selector shape? Actually `.` in
        // `div.card` or `p.intro` has alphabetic tag before `.` and identifier after `.`.
        if let Some((left, right)) = atom.split_once('.') {
            let left_ok = left.is_empty()
                || HTML_SELECTOR_TAGS.contains(&left.to_ascii_lowercase().as_str())
                || left == "*";
            let right_ok = right
                .as_bytes()
                .first()
                .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_' || *b == b'-');
            return left_ok && right_ok;
        }
        return true;
    }
    if let Some((left, right)) = atom.split_once(':') {
        let left_ok = left.is_empty()
            || HTML_SELECTOR_TAGS.contains(&left.to_ascii_lowercase().as_str())
            || left == "*";
        let right_clean = right.trim_start_matches(':');
        let right_ok = !right_clean.is_empty()
            && right_clean
                .as_bytes()
                .first()
                .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'-');
        return left_ok && right_ok;
    }

    HTML_SELECTOR_TAGS.contains(&atom.to_ascii_lowercase().as_str())
}

fn trim_trailing_css_comment(out: &mut String) {
    let trimmed_len = out.trim_end().len();
    if trimmed_len >= 4 && out[..trimmed_len].ends_with("*/") {
        if let Some(open) = out[..trimmed_len - 2].rfind("/*") {
            out.truncate(open);
        }
    }
}

fn should_strip_css_rule(
    selector: &str,
    inner: &str,
    is_truncated: bool,
    preceded_by_css: bool,
) -> bool {
    if selector.is_empty() {
        return false;
    }
    let clean_inner = strip_css_inline_comments(inner);
    if !is_truncated {
        is_css_declaration_block(&clean_inner)
    } else {
        is_truncated_css_declaration_block(&clean_inner, preceded_by_css)
    }
}

fn strip_css_inline_comments(input: &str) -> String {
    if !input.contains("/*") {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 2..].find("*/") {
            rest = &rest[start + 2 + end + 2..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn is_css_declaration_block(inner: &str) -> bool {
    let trimmed = inner.trim();
    if trimmed.is_empty() {
        return false;
    }

    let mut count = 0usize;
    let mut has_strong = false;

    for raw_decl in trimmed.split(';') {
        let decl = raw_decl.trim();
        if decl.is_empty() {
            continue;
        }
        let Some((prop, val)) = parse_css_declaration(decl) else {
            return false;
        };
        count += 1;
        if is_strong_css_declaration(prop, val) {
            has_strong = true;
        }
    }

    count > 0 && has_strong
}

fn is_truncated_css_declaration_block(inner: &str, preceded_by_css: bool) -> bool {
    let trimmed = inner.trim();
    if trimmed.is_empty() {
        return preceded_by_css;
    }

    let parts: Vec<&str> = trimmed.split(';').collect();
    let (complete_parts, tail) = parts.split_at(parts.len().saturating_sub(1));

    let mut has_strong = false;
    for raw_decl in complete_parts {
        let decl = raw_decl.trim();
        if decl.is_empty() {
            continue;
        }
        let Some((prop, val)) = parse_css_declaration(decl) else {
            return false;
        };
        if is_strong_css_declaration(prop, val) {
            has_strong = true;
        }
    }

    let last = tail.first().copied().unwrap_or("").trim();
    if last.is_empty() {
        return has_strong || preceded_by_css;
    }

    // Complete or partial `prop: val` in the truncated tail (e.g., `border-collapse: col...`).
    if let Some((prop, val)) = last.split_once(':') {
        let prop = prop.trim();
        let val = val.trim();
        return is_css_property_ident(prop)
            && (is_known_css_property(&prop.to_ascii_lowercase())
                || (!val.is_empty() && is_strong_css_declaration(prop, val))
                || has_strong
                || preceded_by_css);
    }

    // Truncated right inside the property name (e.g. `table {border-...` or `body { p...`).
    let clean_tail = last.trim_end_matches("...").trim_end_matches('…').trim();
    if !is_css_property_ident(clean_tail) {
        return false;
    }
    let tail_lower = clean_tail.to_ascii_lowercase();
    has_strong
        || preceded_by_css
        || is_known_css_property(&tail_lower)
        || (tail_lower.len() >= 4
            && KNOWN_CSS_PROPERTY_PREFIXES
                .iter()
                .any(|p| p.starts_with(tail_lower.as_str()) || tail_lower.starts_with(p)))
}

fn parse_css_declaration(decl: &str) -> Option<(&str, &str)> {
    let (prop, val) = decl.split_once(':')?;
    let prop = prop.trim();
    let val = val.trim();
    if !is_css_property_ident(prop) || val.is_empty() || val.contains('{') || val.contains('}') {
        return None;
    }
    Some((prop, val))
}

fn is_css_property_ident(prop: &str) -> bool {
    if prop.is_empty() || prop.len() > 64 {
        return false;
    }
    let bytes = prop.as_bytes();
    if !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'-' || bytes[0] == b'_') {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
}

fn is_strong_css_declaration(prop: &str, val: &str) -> bool {
    let prop_lower = prop.to_ascii_lowercase();
    if is_known_css_property(&prop_lower) {
        return true;
    }
    let val_lower = val.to_ascii_lowercase();
    if val_lower.contains("!important")
        || val_lower.contains("rgb(")
        || val_lower.contains("rgba(")
        || val_lower.contains("hsl(")
        || val_lower.contains("url(")
        || val_lower.contains("calc(")
        || val_lower.contains("var(")
    {
        return true;
    }
    value_has_css_unit_or_hex(&val_lower)
}

fn is_known_css_property(prop_lower: &str) -> bool {
    KNOWN_CSS_PROPERTIES.contains(&prop_lower)
        || KNOWN_CSS_PROPERTY_PREFIXES
            .iter()
            .any(|prefix| prop_lower.starts_with(prefix))
}

fn value_has_css_unit_or_hex(val_lower: &str) -> bool {
    for token in val_lower.split_whitespace() {
        let tok = token.trim_matches(|c: char| matches!(c, ',' | '(' | ')'));
        if let Some(hex) = tok.strip_prefix('#') {
            if matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return true;
            }
        }
        for unit in ["px", "pt", "em", "rem", "%", "vh", "vw", "cm", "mm", "pc"] {
            if let Some(num) = tok.strip_suffix(unit) {
                if !num.is_empty()
                    && num.bytes().any(|b| b.is_ascii_digit())
                    && num
                        .bytes()
                        .all(|b| b.is_ascii_digit() || b == b'.' || b == b'-' || b == b'+')
                {
                    return true;
                }
            }
        }
    }
    false
}

fn starts_with_ignore_ascii_case(haystack: &str, prefix: &str) -> bool {
    haystack
        .get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn find_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    h.windows(n.len())
        .position(|w| w.eq_ignore_ascii_case(n))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_html_over_text_plain_when_present() {
        let plain = "[https://cdn.example.com/banner.png]\nPlain fallback text.";
        let html = "<html><head><style>body { width: 600px; }</style></head><body><p>HTML version</p></body></html>";
        let snippet = build_snippet(Some(plain), Some(html), Some("Provider fallback"));
        assert_eq!(snippet, "HTML version");
    }

    #[test]
    fn strips_head_style_script_and_decodes_entities_for_html_only_message() {
        let html = concat!(
            "<!DOCTYPE html><html><head>",
            "<meta charset=\"utf-8\">",
            "<title>Ignored Document Title</title>",
            "<style type=\"text/css\">body {width: 600px;margin: 0 auto;} table {border-collapse: collapse;}</style>",
            "</head><body>",
            "<script>var tracker = 1;</script>",
            "<p>View this post on the web</p>",
            "<div>Hello &amp; welcome to Issue #42&rsquo;s recap&nbsp;&mdash; shipping &ldquo;v1&rdquo;!</div>",
            "</body></html>"
        );
        let snippet = build_snippet(None, Some(html), None);
        assert_eq!(
            snippet,
            "View this post on the web Hello & welcome to Issue #42’s recap — shipping “v1”!"
        );
        assert!(!snippet.contains("width:"));
        assert!(!snippet.contains("border-collapse"));
        assert!(!snippet.contains("Ignored Document Title"));
        assert!(!snippet.contains("tracker"));
    }

    #[test]
    fn strips_inline_style_block_inside_body() {
        let html = concat!(
            "<body>",
            "<style>.card { padding: 16px; background-color: #ffffff; } sup { font-size: 100% !important; }</style>",
            "<h1>Release Notes</h1>",
            "<p>Faster sync and cleaner previews.</p>",
            "</body>"
        );
        let snippet = build_snippet(None, Some(html), None);
        assert_eq!(snippet, "Release Notes Faster sync and cleaner previews.");
    }

    #[test]
    fn strips_html_comments_and_mso_conditional_blocks() {
        let html = concat!(
            "<html><body>",
            "<!-- Regular comment that must not appear -->",
            "<!--[if mso]>",
            "<style>table { mso-table-lspace: 0pt; } body { padding: 0; }</style>",
            "<table><tr><td>Outlook only fallback text</td></tr></table>",
            "<![endif]-->",
            "<!--[if gte mso 9]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->",
            "<!--[if !mso]><!-->",
            "<div>Visible newsletter body for everyone else.</div>",
            "<!--<![endif]-->",
            "</body></html>"
        );
        let snippet = build_snippet(None, Some(html), None);
        assert_eq!(snippet, "Visible newsletter body for everyone else.");
    }

    #[test]
    fn strips_leftover_css_rules_and_at_rules() {
        let leaked = concat!(
            "@import url('https://fonts.example.test/inter.css'); ",
            "@font-face { font-family: 'Inter'; src: url('https://fonts.example.test/inter.woff2'); } ",
            "@media only screen and (max-width: 600px) { .container { width: 100% !important; } } ",
            "body {width: 600px;margin: 0 auto;} ",
            "table {border-collapse: collapse;} ",
            "Weekly digest: three stories worth reading."
        );
        let snippet = sanitize_snippet_text(leaked);
        assert_eq!(snippet, "Weekly digest: three stories worth reading.");
    }

    #[test]
    fn css_only_text_and_truncated_legacy_css_snippets_produce_empty_string() {
        assert_eq!(
            sanitize_snippet_text("body {width: 600px;margin: 0 auto;} table {border-..."),
            ""
        );
        assert_eq!(
            sanitize_snippet_text("sup { font-size: 100% !important; } body { p..."),
            ""
        );
        assert_eq!(
            build_snippet(
                None,
                Some("<style>body { width: 600px; margin: 0 auto; }</style>"),
                None
            ),
            ""
        );
    }

    #[test]
    fn preserves_ordinary_plain_text_with_braces_and_angle_brackets() {
        let plain = "Hey {first_name}, use {\"env\": \"prod\"} and reach out to <ops@example.test> if 3 < 5.";
        let snippet = build_snippet(Some(plain), None, None);
        assert_eq!(snippet, plain);

        let template_note = "Config note: {timeout: 30, retries: 3} and set {a, b}.";
        assert_eq!(build_snippet(Some(template_note), None, None), template_note);
    }

    #[test]
    fn preserves_header_tag_content_while_stripping_head_tag() {
        let html = "<head><title>Hidden</title></head><body><header><h1>Morning Brief</h1></header><p>Main update.</p></body>";
        assert_eq!(build_snippet(None, Some(html), None), "Morning Brief Main update.");
    }

    #[test]
    fn handles_unclosed_head_tag_before_body_and_invisible_preheader_spacers() {
        let html = "<html><head><style>body { margin: 0; }</style><body><div>Summary&zwnj;&nbsp;&#847;&nbsp;&zwnj;continues here.</div></body></html>";
        assert_eq!(
            build_snippet(None, Some(html), None),
            "Summary continues here."
        );
    }

    #[test]
    fn falls_back_to_html_when_text_plain_is_css_only() {
        let plain = "body { width: 600px; margin: 0 auto; }";
        let html = "<html><body><p>Actual newsletter text.</p></body></html>";
        assert_eq!(
            build_snippet(Some(plain), Some(html), None),
            "Actual newsletter text."
        );
    }

    #[test]
    fn multipart_marketing_email_uses_html_preheader_instead_of_bracketed_plain_url() {
        let plain = concat!(
            "[https://cdn.example.com/images/hero-banner.jpg]\n",
            "Shop the spring collection: https://click.example.com/t/12345\n"
        );
        let html = concat!(
            "<!DOCTYPE html><html><head><style>body { margin: 0; }</style></head><body>",
            "<div style=\"display:none;max-height:0;overflow:hidden;\">",
            "Early access: save 25% on spring essentials&zwnj;&nbsp;&#847;&nbsp;&zwnj;",
            "</div>",
            "<a href=\"https://click.example.com/t/12345\">",
            "<img src=\"https://cdn.example.com/images/hero-banner.jpg\" alt=\"Spring Banner\">",
            "</a>",
            "<p>Limited-time offer ends Sunday.</p>",
            "</body></html>"
        );
        let snippet = build_snippet(
            Some(plain),
            Some(html),
            Some("[https://cdn.example.com/images/hero-banner.jpg]"),
        );
        assert!(
            snippet.starts_with("Early access: save 25% on spring essentials"),
            "expected preheader first, got: {snippet}"
        );
        assert_eq!(
            snippet,
            "Early access: save 25% on spring essentials Limited-time offer ends Sunday."
        );
        assert!(!snippet.contains("http://"));
        assert!(!snippet.contains("https://"));
        assert!(!snippet.contains("cdn.example.com"));
    }

    #[test]
    fn plain_text_removes_bracketed_angle_markdown_and_bare_urls_preserving_order() {
        let plain = concat!(
            "[https://cdn.example.com/logo.png]\n",
            "First sentence. ",
            "Check [Spring Sale](https://click.example.com/sale?ref=1) ",
            "or <https://example.com/catalog> ",
            "and visit https://example.com/help for details. ",
            "[![Hero Deal](https://cdn.example.com/hero.png)](https://click.example.com/hero) ",
            "Final note (https://example.com/terms) [Urgent] stays intact."
        );
        let snippet = build_snippet(Some(plain), None, None);
        assert_eq!(
            snippet,
            "First sentence. Check Spring Sale or and visit for details. Hero Deal Final note [Urgent] stays intact."
        );
        assert!(!snippet.contains("http://"));
        assert!(!snippet.contains("https://"));
    }

    #[test]
    fn cleans_leading_label_with_bare_tracking_url_in_plain_text_and_multipart() {
        // 1. Plain-text-only: leading label + bare tracking URL + body text.
        let plain_with_copy = concat!(
            "Sender: https://click.e.example.com/u/?qs=abc123\n",
            "Your monthly account summary is ready."
        );
        let plain_snippet = build_snippet(Some(plain_with_copy), None, None);
        assert_eq!(plain_snippet, "Sender: Your monthly account summary is ready.");
        assert!(!plain_snippet.contains("https://"));
        assert!(!plain_snippet.contains("click.e.example.com"));

        // 2. Plain-text-only: leading label + bare tracking URL only (including truncated ellipsis).
        let label_only = "Sender: https://click.e.example.com/u/?qs=abc123";
        let label_snippet = build_snippet(Some(label_only), None, None);
        assert_eq!(label_snippet, "Sender:");
        assert!(!label_snippet.contains("https://"));

        let truncated_url = "Sender: https://click.e.example.com/u/?qs=…";
        assert_eq!(build_snippet(Some(truncated_url), None, None), "Sender:");

        // 3. Multipart with HTML: prefers HTML preheader/copy over leading-label bare tracking URL,
        //    and strips any leftover bare tracking URL inside HTML text as well.
        let html = concat!(
            "<html><head><style>body { margin: 0; }</style></head><body>",
            "<div style=\"display:none\">Your monthly credit alert is ready&zwnj;&nbsp;&#847;</div>",
            "<p>Review recent activity at https://click.e.example.com/u/?qs=def456 today.</p>",
            "</body></html>"
        );
        let multipart_snippet = build_snippet(
            Some(label_only),
            Some(html),
            Some(label_only),
        );
        assert_eq!(
            multipart_snippet,
            "Your monthly credit alert is ready Review recent activity at today."
        );
        assert!(!multipart_snippet.contains("https://"));
        assert!(!multipart_snippet.contains("click.e.example.com"));
    }

    #[test]
    fn plain_text_removes_leading_markdown_markers_and_separator_runs() {
        let plain = concat!(
            "========================================\n",
            "## Weekly Engineering Digest\n",
            "----------------------------------------\n",
            "* First highlight\n",
            "  * Nested bullet\n",
            "> Quoted status update\n",
            ">> Deeply quoted follow-up\n",
            "> # Quoted heading\n",
            "****************************************\n",
            "________________________________________\n",
            "#42 is ready; 2 * 3 = 6; keep a--b and __init__ and 5 > 3.\n"
        );
        let snippet = build_snippet(Some(plain), None, None);
        assert_eq!(
            snippet,
            "Weekly Engineering Digest First highlight Nested bullet Quoted status update Deeply quoted follow-up Quoted heading #42 is ready; 2 * 3 = 6; keep a--b and __init__ and 5 > 3."
        );
    }

    #[test]
    fn falls_through_when_cleaning_empties_html_or_plain_text() {
        // 1. Image-only HTML falls through to plain text.
        let image_only_html =
            "<html><body><a href=\"https://example.com/c\"><img src=\"https://cdn.example.com/i.png\"></a></body></html>";
        let plain = "Quarterly engineering sync moved to Thursday at 2pm.\nSee agenda attached.";
        assert_eq!(
            build_snippet(Some(plain), Some(image_only_html), Some("Fallback")),
            "Quarterly engineering sync moved to Thursday at 2pm. See agenda attached."
        );

        // 2. Empty/CSS-only HTML and URL/separator-only plain text fall through to fallback.
        let css_only_html = "<style>body { margin: 0; }</style>";
        let noise_only_plain = concat!(
            "[https://cdn.example.com/banner.png]\n",
            "-----\n",
            "<https://example.com/track>\n",
            "=====\n",
            "> ***\n",
            "[https://cdn.example.com/img.png](https://click.example.com/go)\n"
        );
        assert_eq!(
            build_snippet(
                Some(noise_only_plain),
                Some(css_only_html),
                Some("Provider readable preview")
            ),
            "Provider readable preview"
        );

        // 3. URL-only HTML falls through to plain text.
        let url_only_html = "<html><body><p><a href=\"https://example.com/go\">https://example.com/go</a></p></body></html>";
        assert_eq!(
            build_snippet(Some("Readable plain copy"), Some(url_only_html), None),
            "Readable plain copy"
        );
    }

    #[test]
    fn fallback_sanitizer_cleans_urls_markdown_and_separators() {
        let raw = concat!(
            "[https://cdn.example.com/hero.png] ----- ",
            "## Weekend Offer: [Save 20%](https://example.com/offer) ",
            "&lt;https://example.com/track&gt; ",
            "https://example.com/bare"
        );
        assert_eq!(sanitize_snippet_text(raw), "Weekend Offer: Save 20%");

        // Truncated bracketed URL at EOF empties cleanly.
        assert_eq!(
            sanitize_snippet_text("[https://cdn.example.com/very/long/tracking/url/truncated..."),
            ""
        );
    }

    #[test]
    fn snippet_is_capped_at_180_chars_with_invisibles_and_whitespace_cleaned() {
        let long_body = format!(
            "## Title\n{}\u{200B}\u{FEFF}   {}",
            "word ".repeat(50),
            "tail"
        );
        let snippet = build_snippet(Some(&long_body), None, None);
        assert_eq!(snippet.chars().count(), MAX_SNIPPET_CHARS);
        assert!(!snippet.contains('\u{200B}'));
        assert!(!snippet.contains('\u{FEFF}'));
        assert!(!snippet.contains("  "));
        assert!(!snippet.starts_with('#'));
    }
}
