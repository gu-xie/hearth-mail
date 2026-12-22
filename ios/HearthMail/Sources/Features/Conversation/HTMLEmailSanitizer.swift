import Foundation
import SwiftUI
import UIKit

/// Result of sanitizing and wrapping an HTML email body for sandboxed `WKWebView` display.
public struct PreparedHTMLEmail: Equatable, Sendable {
    public let documentHTML: String
    public let blockedRemoteImages: Int
    public let usesLightPaperInDarkMode: Bool

    public init(documentHTML: String, blockedRemoteImages: Int, usesLightPaperInDarkMode: Bool) {
        self.documentHTML = documentHTML
        self.blockedRemoteImages = blockedRemoteImages
        self.usesLightPaperInDarkMode = usesLightPaperInDarkMode
    }
}

/// Pure-Swift HTML email sanitizer and document builder.
///
/// Defense-in-depth layers:
/// 1. Strips active/dangerous elements (`<script>`, `<iframe>`, `<form>`, `<object>`, `<embed>`,
///    `<meta>`, `<link>`, `<base>`, `<noscript>`, media elements, etc.) and all `on*` handlers.
/// 2. Enforces strict URL allowlists (`http`, `https`, `mailto`, `tel`, `#fragment` for links;
///    resolved `cid:` / safe raster `data:image/*` / optionally allowed `http(s):` for images).
/// 3. Rewrites viewport-height CSS units (`100vh`/`100dvh`) and `position: fixed/sticky` so
///    auto-sizing `WKWebView` frames can never enter an infinite height growth loop.
/// 4. Wraps the sanitized markup with a strict Content-Security-Policy (`default-src 'none';
///    script-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src ...`), `no-referrer`,
///    and DNS prefetch disabled.
public enum HTMLEmailSanitizer {
    /// True when the string contains HTML markup worth rendering in a web view.
    public static func hasRenderableHTML(_ raw: String?) -> Bool {
        guard let raw, !raw.isEmpty else { return false }
        let bytes = Array(raw.utf8)
        let n = bytes.count
        var i = 0
        while i + 2 < n {
            if bytes[i] == 60 { // '<'
                let next = bytes[i + 1]
                let isAlpha = (next >= 65 && next <= 90) || (next >= 97 && next <= 122)
                if isAlpha || next == 33 { // '!'
                    var j = i + 2
                    while j < n && j - i < 2048 {
                        if bytes[j] == 62 { return true } // '>'
                        j += 1
                    }
                }
            }
            i += 1
        }
        return false
    }

    /// Normalizes a `cid:` URL or MIME `Content-ID` header value for lookup.
    public static func normalizeCID(_ raw: String) -> String {
        var cleaned = String(raw.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F })
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.lowercased().hasPrefix("cid:") {
            cleaned = String(cleaned.dropFirst(4)).trimmingCharacters(in: .whitespacesAndNewlines)
            if let decoded = cleaned.removingPercentEncoding {
                cleaned = decoded
            }
        }
        cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("<"), cleaned.hasSuffix(">"), cleaned.count >= 2 {
            cleaned = String(cleaned.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return cleaned
    }

    /// External URL schemes that may be handed off when a user taps a link inside an email.
    public static func isSafeExternalURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        switch scheme {
        case "http", "https":
            return url.host != nil && !(url.host?.isEmpty ?? true)
        case "mailto", "tel":
            return true
        default:
            return false
        }
    }

    /// Validates an inline `data:image/...;base64,...` URI (strictly raster images; never SVG or HTML).
    public static func isSafeInlineImageDataURL(_ value: String) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        guard lower.hasPrefix("data:image/") else { return false }
        guard let semi = lower.firstIndex(of: ";") else { return false }
        let subtype = String(lower[lower.index(lower.startIndex, offsetBy: 11)..<semi])
        let allowedSubtypes: Set<String> = [
            "png", "jpeg", "jpg", "gif", "webp", "bmp", "x-icon", "vnd.microsoft.icon", "avif"
        ]
        guard allowedSubtypes.contains(subtype) else { return false }
        let rest = lower[lower.index(after: semi)...]
        guard rest.hasPrefix("base64,") else { return false }
        let payload = trimmed[trimmed.index(semi, offsetBy: 8)...]
        return !payload.isEmpty && payload.unicodeScalars.allSatisfy { scalar in
            let v = scalar.value
            return (v >= 65 && v <= 90) || (v >= 97 && v <= 122) || (v >= 48 && v <= 57)
                || v == 43 || v == 47 || v == 61 || v == 32 || v == 10 || v == 13 || v == 9
        }
    }

    private static let suppressedContentTags: Set<String> = [
        "script", "iframe", "frameset", "object", "applet",
        "audio", "video", "portal", "noscript",
        "textarea", "select", "option", "title"
    ]

    /// Strip these interactive tags while keeping their inner HTML/text (e.g. emails that wrap
    /// layout sections in `<form>` or CTA labels in `<button>`).
    private static let unwrappedContainerTags: Set<String> = [
        "form", "button"
    ]

    private static let droppedVoidTags: Set<String> = [
        "meta", "link", "base", "input", "embed", "source", "track", "param", "frame", "keygen"
    ]

    private static let voidElements: Set<String> = [
        "area", "br", "col", "hr", "img", "wbr"
    ]

    private static let blockedAttributes: Set<String> = [
        "srcdoc", "formaction", "action", "ping", "target", "autofocus", "autocomplete"
    ]

    /// Builds a sanitized, CSP-locked HTML5 document ready for `WKWebView.loadHTMLString`.
    public static func prepare(
        rawHTML: String,
        allowRemoteImages: Bool,
        inlineImages: [String: String] = [:],
        palette: HearthPalette = .light,
        largeText: Bool = false
    ) -> PreparedHTMLEmail {
        let darkAware = declaresDarkMode(rawHTML)
        let richLightStyled = hasExplicitStyling(rawHTML)
        let usesLightPaperInDarkMode = palette.isDark && !darkAware && richLightStyled

        // Normalize validated inline CID map once.
        var normalizedInline: [String: String] = [:]
        for (rawKey, rawValue) in inlineImages {
            guard isSafeInlineImageDataURL(rawValue) else { continue }
            let key = normalizeCID(rawKey).lowercased()
            if !key.isEmpty && normalizedInline[key] == nil {
                normalizedInline[key] = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }

        let scan = sanitizeMarkup(
            rawHTML,
            allowRemoteImages: allowRemoteImages,
            inlineImages: normalizedInline
        )

        let csp = contentSecurityPolicy(allowRemoteImages: allowRemoteImages)
        let baseCSS = buildBaseCSS(
            palette: palette,
            largeText: largeText,
            darkAware: darkAware,
            usesLightPaperInDarkMode: usesLightPaperInDarkMode
        )

        let styleBlocks = scan.styles
            .map { css in
                let safe = sanitizeCSS(css, allowRemoteImages: allowRemoteImages)
                return "<style>\(safe)</style>"
            }
            .joined(separator: "\n")

        let bodyAttrs = scan.bodyWrapperAttributes.isEmpty ? "" : " \(scan.bodyWrapperAttributes)"
        let document = """
        <!doctype html>
        <html data-hearth-frame="1">
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <meta http-equiv="Content-Security-Policy" content="\(escapeAttribute(csp))">
        <meta name="referrer" content="no-referrer">
        <meta http-equiv="x-dns-prefetch-control" content="off">
        <style data-hearth-base="1">
        \(baseCSS)
        </style>
        \(styleBlocks)
        </head>
        <body><div id="hearth-root"\(bodyAttrs)>\(scan.bodyHTML)</div></body>
        </html>
        """

        return PreparedHTMLEmail(
            documentHTML: document,
            blockedRemoteImages: scan.blockedRemoteImages,
            usesLightPaperInDarkMode: usesLightPaperInDarkMode
        )
    }

    // MARK: - Appearance Detection

    static func declaresDarkMode(_ rawHTML: String) -> Bool {
        let lower = rawHTML.lowercased()
        if lower.contains("prefers-color-scheme") && lower.contains("dark") {
            return true
        }
        if (lower.contains("color-scheme") || lower.contains("supported-color-schemes")),
           let regex = try? NSRegularExpression(
               pattern: #"<meta[^>]+(?:name|http-equiv)\s*=\s*["']?(?:supported-)?color-schemes?["']?[^>]*content\s*=\s*["'][^"']*dark"#,
               options: [.caseInsensitive]
           ) {
            let range = NSRange(rawHTML.startIndex..<rawHTML.endIndex, in: rawHTML)
            if regex.firstMatch(in: rawHTML, range: range) != nil {
                return true
            }
        }
        return false
    }

    static func hasExplicitStyling(_ rawHTML: String) -> Bool {
        let lower = rawHTML.lowercased()
        if lower.contains("<table") || lower.contains("<style") {
            return true
        }
        if lower.contains("bgcolor=") || lower.contains("background-color") || lower.contains("background:") {
            return true
        }
        if lower.contains("style=") && (lower.contains("color:") || lower.contains("width:")) {
            return true
        }
        return false
    }

    // MARK: - CSP & Base CSS

    static func contentSecurityPolicy(allowRemoteImages: Bool) -> String {
        let imgSrc = allowRemoteImages ? "img-src data: https: http:;" : "img-src data:;"
        return "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; font-src data:; \(imgSrc)"
    }

    private static func buildBaseCSS(
        palette: HearthPalette,
        largeText: Bool,
        darkAware: Bool,
        usesLightPaperInDarkMode: Bool
    ) -> String {
        let fontSize = largeText ? "17.5px" : "15px"
        let colorScheme: String
        let textColor: String
        let linkColor: String
        let bgColor: String
        let quoteBorder: String
        let quoteText: String

        if !palette.isDark || usesLightPaperInDarkMode {
            colorScheme = "light"
            textColor = palette.isHighContrast ? "#000000" : "#20232A"
            linkColor = "#1D5FD6"
            bgColor = usesLightPaperInDarkMode ? "#FFFFFF" : "transparent"
            quoteBorder = "#D0D7DE"
            quoteText = "#58606C"
        } else {
            colorScheme = darkAware ? "dark" : "dark"
            textColor = palette.isHighContrast ? "#FFFFFF" : "#F5F6F8"
            linkColor = "#8AB8FF"
            bgColor = "transparent"
            quoteBorder = "#5A606B"
            quoteText = "#C8CCD4"
        }

        let padding = usesLightPaperInDarkMode ? "12px" : "0"

        return """
        html {
          background: \(bgColor);
          color-scheme: \(colorScheme);
          -webkit-text-size-adjust: 100%;
        }
        html[data-hearth-frame],
        html[data-hearth-frame] > body {
          margin: 0;
          padding: 0;
          background: \(bgColor);
          color: \(textColor);
          font: \(fontSize)/1.55 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif;
          height: auto !important;
          min-height: 0 !important;
          max-height: none !important;
          overflow-x: visible;
          overflow-y: hidden !important;
          position: relative !important;
          overflow-wrap: break-word;
          word-break: normal;
        }
        #hearth-root {
          box-sizing: border-box;
          padding: \(padding);
          width: 100%;
          height: auto !important;
          min-height: 0 !important;
          max-height: none !important;
          overflow: visible !important;
        }
        img { max-width: 100%; height: auto; }
        img[hidden] { display: none !important; }
        table { border-collapse: collapse; }
        pre, code { white-space: pre-wrap; word-break: break-word; }
        a { color: \(linkColor); }
        blockquote {
          margin: 0.4em 0 0.4em 0.6em;
          padding-left: 0.8em;
          border-left: 2px solid \(quoteBorder);
          color: \(quoteText);
        }
        """
    }

    // MARK: - Single-Pass HTML Tokenizer & Sanitizer

    private struct SanitizeScanResult {
        var bodyHTML: String
        var styles: [String]
        var blockedRemoteImages: Int
        var bodyWrapperAttributes: String
    }

    private struct ParsedAttribute {
        let name: String
        let lowerName: String
        let value: String?
    }

    private static func sanitizeMarkup(
        _ rawHTML: String,
        allowRemoteImages: Bool,
        inlineImages: [String: String]
    ) -> SanitizeScanResult {
        let chars = Array(rawHTML.utf16)
        let n = chars.count
        var out = ""
        out.reserveCapacity(min(n, 64_000))
        var styles: [String] = []
        var blockedRemoteImages = 0
        var bodyWrapperAttrs = ""

        func isASCIIAlpha(_ c: UInt16) -> Bool {
            (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
        }
        func isTagNameChar(_ c: UInt16) -> Bool {
            isASCIIAlpha(c) || (c >= 48 && c <= 57) || c == 45 || c == 58 // - or :
        }
        func isSpace(_ c: UInt16) -> Bool {
            c == 32 || c == 9 || c == 10 || c == 13 || c == 12
        }
        func sliceString(_ start: Int, _ end: Int) -> String {
            guard start < end else { return "" }
            return String(decoding: chars[start..<end], as: UTF16.self)
        }
        func matchASCII(_ start: Int, _ literal: [UInt16]) -> Bool {
            guard start + literal.count <= n else { return false }
            for k in 0..<literal.count {
                if chars[start + k] != literal[k] { return false }
            }
            return true
        }
        func findClosingTag(_ lowerTagName: String, from start: Int) -> (contentEnd: Int, afterTag: Int) {
            let target = Array(lowerTagName.utf16)
            let targetLen = target.count
            var j = start
            while j + 2 + targetLen <= n {
                if chars[j] == 60 && chars[j + 1] == 47 { // "</"
                    let nameStart = j + 2
                    var matched = true
                    for k in 0..<targetLen {
                        var ch = chars[nameStart + k]
                        if ch >= 65 && ch <= 90 { ch += 32 }
                        if ch != target[k] { matched = false; break }
                    }
                    if matched {
                        let afterName = nameStart + targetLen
                        if afterName == n || chars[afterName] == 62 || isSpace(chars[afterName]) {
                            var end = afterName
                            while end < n && chars[end] != 62 { end += 1 }
                            return (j, end < n ? end + 1 : n)
                        }
                    }
                }
                j += 1
            }
            return (n, n)
        }

        let commentOpen: [UInt16] = [60, 33, 45, 45] // "<!--"
        let commentClose: [UInt16] = [45, 45, 62]    // "-->"

        var i = 0
        var textStart = 0

        func flushText(upTo end: Int) {
            if end > textStart {
                out.append(sliceString(textStart, end))
            }
        }

        while i < n {
            if chars[i] != 60 { // '<'
                i += 1
                continue
            }

            // Comment <!-- ... -->
            if matchASCII(i, commentOpen) {
                flushText(upTo: i)
                var j = i + 4
                var found = false
                while j + 2 < n {
                    if matchASCII(j, commentClose) {
                        i = j + 3
                        found = true
                        break
                    }
                    j += 1
                }
                if !found { i = n }
                textStart = i
                continue
            }

            guard i + 1 < n else {
                i += 1
                continue
            }

            let next = chars[i + 1]
            let isClosing = next == 47 // '/'
            let isDecl = next == 33 || next == 63 // '!' or '?'

            if isDecl {
                flushText(upTo: i)
                var j = i + 2
                var quote: UInt16 = 0
                while j < n {
                    let c = chars[j]
                    if quote != 0 {
                        if c == quote { quote = 0 }
                    } else if c == 34 || c == 39 {
                        quote = c
                    } else if c == 62 {
                        break
                    }
                    j += 1
                }
                i = j < n ? j + 1 : n
                textStart = i
                continue
            }

            let nameStart = i + (isClosing ? 2 : 1)
            guard nameStart < n && isASCIIAlpha(chars[nameStart]) else {
                // Literal '<' not starting a tag (e.g. "x < 5").
                i += 1
                continue
            }

            flushText(upTo: i)

            var nameEnd = nameStart
            while nameEnd < n && isTagNameChar(chars[nameEnd]) {
                nameEnd += 1
            }
            let tagName = sliceString(nameStart, nameEnd).lowercased()

            // Parse attributes up to closing '>'
            var j = nameEnd
            var attributes: [ParsedAttribute] = []
            var selfClosing = false

            while j < n {
                while j < n && isSpace(chars[j]) { j += 1 }
                guard j < n else { break }
                if chars[j] == 62 { // '>'
                    j += 1
                    break
                }
                if chars[j] == 47 { // '/'
                    if j + 1 < n && chars[j + 1] == 62 {
                        selfClosing = true
                        j += 2
                        break
                    }
                    j += 1
                    continue
                }
                // Attribute name
                let attrNameStart = j
                while j < n && !isSpace(chars[j]) && chars[j] != 61 && chars[j] != 62 && chars[j] != 47 {
                    j += 1
                }
                let attrName = sliceString(attrNameStart, j)
                while j < n && isSpace(chars[j]) { j += 1 }
                var attrValue: String? = nil
                if j < n && chars[j] == 61 { // '='
                    j += 1
                    while j < n && isSpace(chars[j]) { j += 1 }
                    if j < n && (chars[j] == 34 || chars[j] == 39) {
                        let quote = chars[j]
                        j += 1
                        let valStart = j
                        while j < n && chars[j] != quote { j += 1 }
                        attrValue = sliceString(valStart, j)
                        if j < n { j += 1 }
                    } else {
                        let valStart = j
                        while j < n && !isSpace(chars[j]) && chars[j] != 62 { j += 1 }
                        attrValue = sliceString(valStart, j)
                    }
                }
                if !attrName.isEmpty {
                    attributes.append(ParsedAttribute(name: attrName, lowerName: attrName.lowercased(), value: attrValue))
                }
            }

            let afterTag = j

            // 1. Style block: extract CSS and preserve in head.
            if tagName == "style" {
                if !isClosing && !selfClosing {
                    let close = findClosingTag("style", from: afterTag)
                    let css = sliceString(afterTag, close.contentEnd)
                    if !css.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        styles.append(css)
                    }
                    i = close.afterTag
                } else {
                    i = afterTag
                }
                textStart = i
                continue
            }

            // 2. Suppressed elements (strip element AND inner content).
            if suppressedContentTags.contains(tagName) {
                if !isClosing && !selfClosing && !voidElements.contains(tagName) {
                    let close = findClosingTag(tagName, from: afterTag)
                    i = close.afterTag
                } else {
                    i = afterTag
                }
                textStart = i
                continue
            }

            // 3. Dropped void/head elements and unwrapped non-navigational containers.
            if droppedVoidTags.contains(tagName) || unwrappedContainerTags.contains(tagName) {
                i = afterTag
                textStart = i
                continue
            }

            // 4. Document shell tags (html, head, body): unwrap cleanly and transfer safe body styling.
            if tagName == "html" || tagName == "head" {
                i = afterTag
                textStart = i
                continue
            }
            if tagName == "body" {
                if !isClosing && bodyWrapperAttrs.isEmpty {
                    let sanitizedBody = sanitizeAttributes(
                        attributes,
                        tagName: "body",
                        allowRemoteImages: allowRemoteImages,
                        inlineImages: inlineImages,
                        blockedRemoteImages: &blockedRemoteImages
                    )
                    bodyWrapperAttrs = sanitizedBody.rendered
                }
                i = afterTag
                textStart = i
                continue
            }

            // 5. Emit sanitized closing or opening tag.
            if isClosing {
                out.append("</\(tagName)>")
            } else {
                let sanitized = sanitizeAttributes(
                    attributes,
                    tagName: tagName,
                    allowRemoteImages: allowRemoteImages,
                    inlineImages: inlineImages,
                    blockedRemoteImages: &blockedRemoteImages
                )
                out.append("<\(tagName)")
                if !sanitized.rendered.isEmpty {
                    out.append(" ")
                    out.append(sanitized.rendered)
                }
                if selfClosing && !voidElements.contains(tagName) {
                    out.append(" />")
                } else {
                    out.append(">")
                }
            }

            i = afterTag
            textStart = i
        }

        flushText(upTo: n)
        return SanitizeScanResult(
            bodyHTML: out,
            styles: styles,
            blockedRemoteImages: blockedRemoteImages,
            bodyWrapperAttributes: bodyWrapperAttrs
        )
    }

    private struct SanitizedAttributes {
        var rendered: String
    }

    private static func sanitizeAttributes(
        _ attributes: [ParsedAttribute],
        tagName: String,
        allowRemoteImages: Bool,
        inlineImages: [String: String],
        blockedRemoteImages: inout Int
    ) -> SanitizedAttributes {
        var kept: [(String, String?)] = []
        var hideElement = false
        var addImagePrivacyAttrs = false
        var hasDecodingAttr = false
        var hasReferrerPolicyAttr = false
        var sawBlockedImageAttr = false

        for attr in attributes {
            let name = attr.lowerName
            guard !name.isEmpty else { continue }
            // Strip all event handlers (onclick, onerror, onload, ...) and dangerous attrs.
            if name.hasPrefix("on") || blockedAttributes.contains(name) {
                continue
            }
            // Only allow safe attribute name characters.
            guard name.unicodeScalars.allSatisfy({
                let v = $0.value
                return (v >= 97 && v <= 122) || (v >= 48 && v <= 57) || v == 45 || v == 95 || v == 58
            }) else { continue }

            let decodedVal = attr.value.map(decodeBasicEntities)

            switch name {
            case "href", "xlink:href":
                guard let rawVal = decodedVal else { continue }
                if tagName == "image" {
                    let result = resolveImageSource(
                        rawVal,
                        allowRemoteImages: allowRemoteImages,
                        inlineImages: inlineImages
                    )
                    switch result {
                    case .allow(let resolved, _):
                        kept.append((name, resolved))
                    case .blockRemote:
                        blockedRemoteImages += 1
                    case .drop:
                        break
                    }
                } else if tagName == "a" || tagName == "area" {
                    if let safeHref = sanitizeLinkHref(rawVal) {
                        kept.append((name, safeHref))
                    }
                }
                // Drop href/xlink:href on all other elements.

            case "src":
                guard let rawVal = decodedVal else { continue }
                if tagName == "img" {
                    let result = resolveImageSource(
                        rawVal,
                        allowRemoteImages: allowRemoteImages,
                        inlineImages: inlineImages
                    )
                    switch result {
                    case .allow(let resolved, let isRemote):
                        kept.append(("src", resolved))
                        if isRemote { addImagePrivacyAttrs = true }
                    case .blockRemote:
                        blockedRemoteImages += 1
                        sawBlockedImageAttr = true
                        hideElement = true
                    case .drop:
                        hideElement = true
                    }
                }

            case "srcset":
                guard let rawVal = decodedVal, tagName == "img" else { continue }
                if allowRemoteImages {
                    if let safeSrcset = sanitizeSrcset(rawVal) {
                        kept.append(("srcset", safeSrcset))
                        addImagePrivacyAttrs = true
                    }
                } else {
                    if !sawBlockedImageAttr && srcsetHasRemoteURL(rawVal) {
                        blockedRemoteImages += 1
                        sawBlockedImageAttr = true
                    }
                    hideElement = true
                }

            case "background":
                guard let rawVal = decodedVal else { continue }
                let result = resolveImageSource(
                    rawVal,
                    allowRemoteImages: allowRemoteImages,
                    inlineImages: inlineImages
                )
                switch result {
                case .allow(let resolved, _):
                    kept.append(("background", resolved))
                case .blockRemote:
                    blockedRemoteImages += 1
                case .drop:
                    break
                }

            case "style":
                guard let rawVal = decodedVal else { continue }
                let sanitized = sanitizeInlineStyle(
                    rawVal,
                    isBodyWrapper: tagName == "body",
                    allowRemoteImages: allowRemoteImages,
                    blockedRemoteImages: &blockedRemoteImages
                )
                if !sanitized.isEmpty {
                    kept.append(("style", sanitized))
                }

            case "decoding":
                hasDecodingAttr = true
                kept.append((name, decodedVal))

            case "referrerpolicy":
                hasReferrerPolicyAttr = true
                kept.append(("referrerpolicy", "no-referrer"))

            default:
                kept.append((name, decodedVal))
            }
        }

        if hideElement && tagName == "img" {
            // Remove sender style/hidden so blocked images never show broken boxes.
            kept.removeAll { $0.0 == "style" || $0.0 == "hidden" }
            kept.append(("hidden", ""))
            kept.append(("style", "display: none !important;"))
        } else if tagName == "img" && addImagePrivacyAttrs {
            if !hasDecodingAttr { kept.append(("decoding", "async")) }
            if !hasReferrerPolicyAttr { kept.append(("referrerpolicy", "no-referrer")) }
        }

        let rendered = kept.map { key, value in
            if let value {
                return "\(key)=\"\(escapeAttribute(value))\""
            }
            return key
        }.joined(separator: " ")

        return SanitizedAttributes(rendered: rendered)
    }

    // MARK: - URL & CSS Sanitization Helpers

    private enum ImageSourceDecision {
        case allow(url: String, isRemote: Bool)
        case blockRemote
        case drop
    }

    private static func stripURLControlChars(_ raw: String) -> String {
        String(raw.unicodeScalars.filter { $0.value > 0x20 && $0.value != 0x7F })
    }

    private static func sanitizeLinkHref(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasPrefix("#") { return trimmed }
        let normalized = stripURLControlChars(trimmed)
        let lower = normalized.lowercased()
        if lower.hasPrefix("https://") || lower.hasPrefix("http://")
            || lower.hasPrefix("mailto:") || lower.hasPrefix("tel:") {
            return trimmed
        }
        return nil
    }

    private static func resolveImageSource(
        _ raw: String,
        allowRemoteImages: Bool,
        inlineImages: [String: String]
    ) -> ImageSourceDecision {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .drop }
        let compact = stripURLControlChars(trimmed)
        let lower = compact.lowercased()

        if lower.hasPrefix("cid:") {
            let cid = normalizeCID(trimmed).lowercased()
            if let resolved = inlineImages[cid] {
                return .allow(url: resolved, isRemote: false)
            }
            return .drop
        }

        if lower.hasPrefix("data:") {
            return isSafeInlineImageDataURL(trimmed) ? .allow(url: trimmed, isRemote: false) : .drop
        }

        if lower.hasPrefix("https://") || lower.hasPrefix("http://") || lower.hasPrefix("//") {
            if allowRemoteImages {
                let resolved = lower.hasPrefix("//") ? "https:\(trimmed)" : trimmed
                return .allow(url: resolved, isRemote: true)
            }
            return .blockRemote
        }

        return .drop
    }

    private static func srcsetHasRemoteURL(_ srcset: String) -> Bool {
        let lower = srcset.lowercased()
        return lower.contains("http://") || lower.contains("https://") || lower.contains("//")
    }

    private static func sanitizeSrcset(_ srcset: String) -> String? {
        let entries = srcset.split(separator: ",").compactMap { entry -> String? in
            let parts = entry.trimmingCharacters(in: .whitespacesAndNewlines)
                .split(maxSplits: 1, whereSeparator: { $0.isWhitespace })
            guard let urlPart = parts.first else { return nil }
            let urlStr = String(urlPart)
            let compact = stripURLControlChars(urlStr).lowercased()
            guard compact.hasPrefix("https://") || compact.hasPrefix("http://") || isSafeInlineImageDataURL(urlStr) else {
                return nil
            }
            if parts.count == 2 {
                return "\(urlStr) \(parts[1])"
            }
            return urlStr
        }
        return entries.isEmpty ? nil : entries.joined(separator: ", ")
    }

    /// Rewrites dangerous/runaway CSS inside `<style>` blocks (escapes `</style`, strips `@import`,
    /// replaces viewport-height units and `position: fixed/sticky`).
    static func sanitizeCSS(_ css: String, allowRemoteImages: Bool) -> String {
        var out = css
        // Prevent prematurely closing our `<style>` tag.
        out = out.replacingOccurrences(of: "</style", with: "<\\/style", options: .caseInsensitive)
        // Strip @import rules.
        if let importRegex = try? NSRegularExpression(pattern: #"@import\b[^;]*;?"#, options: [.caseInsensitive]) {
            let range = NSRange(out.startIndex..<out.endIndex, in: out)
            out = importRegex.stringByReplacingMatches(in: out, range: range, withTemplate: "")
        }
        // Neutralize position: fixed / sticky so elements never float out of the card or loop height.
        if let posRegex = try? NSRegularExpression(
            pattern: #"position\s*:\s*(?:fixed|sticky)\b"#,
            options: [.caseInsensitive]
        ) {
            let range = NSRange(out.startIndex..<out.endIndex, in: out)
            out = posRegex.stringByReplacingMatches(in: out, range: range, withTemplate: "position: static")
        }
        // Neutralize viewport-height units (100vh, 100dvh, etc.) that trigger infinite height growth.
        if let vhRegex = try? NSRegularExpression(
            pattern: #"(height|min-height|max-height|block-size|min-block-size|max-block-size)\s*:\s*[^;{}]*\b\d+(?:\.\d+)?[dsl]?v(?:h|b|min|max)\b[^;{}]*"#,
            options: [.caseInsensitive]
        ) {
            let ns = out as NSString
            let matches = vhRegex.matches(in: out, range: NSRange(location: 0, length: ns.length))
            if !matches.isEmpty {
                let mutable = NSMutableString(string: out)
                for match in matches.reversed() {
                    let prop = ns.substring(with: match.range(at: 1)).lowercased()
                    let fallback: String
                    if prop.hasPrefix("min-") { fallback = "\(prop): 0" }
                    else if prop.hasPrefix("max-") { fallback = "\(prop): none" }
                    else { fallback = "\(prop): auto" }
                    mutable.replaceCharacters(in: match.range, with: fallback)
                }
                out = mutable as String
            }
        }
        if !allowRemoteImages {
            if let remoteURLRegex = try? NSRegularExpression(
                pattern: #"url\(\s*["']?\s*(?:https?:|//)[^)]*\)"#,
                options: [.caseInsensitive]
            ) {
                let range = NSRange(out.startIndex..<out.endIndex, in: out)
                out = remoteURLRegex.stringByReplacingMatches(in: out, range: range, withTemplate: "none")
            }
        }
        return out
    }

    private static func sanitizeInlineStyle(
        _ style: String,
        isBodyWrapper: Bool = false,
        allowRemoteImages: Bool,
        blockedRemoteImages: inout Int
    ) -> String {
        var out = style
        // Strip legacy IE expression() and javascript:/vbscript: inside inline CSS.
        if let dangerRegex = try? NSRegularExpression(
            pattern: #"(?:expression\s*\(|javascript\s*:|vbscript\s*:|@import\b)"#,
            options: [.caseInsensitive]
        ) {
            let range = NSRange(out.startIndex..<out.endIndex, in: out)
            if dangerRegex.firstMatch(in: out, range: range) != nil {
                out = dangerRegex.stringByReplacingMatches(in: out, range: range, withTemplate: "")
            }
        }
        if isBodyWrapper,
           let clipRegex = try? NSRegularExpression(
               pattern: #"(?:^|;)\s*(?:(?:min-|max-)?height|overflow(?:-y)?)\s*:[^;]*"#,
               options: [.caseInsensitive]
           ) {
            let range = NSRange(out.startIndex..<out.endIndex, in: out)
            out = clipRegex.stringByReplacingMatches(in: out, range: range, withTemplate: "")
            out = out.trimmingCharacters(in: CharacterSet(charactersIn: "; \t\r\n"))
        }
        if !allowRemoteImages,
           let remoteURLRegex = try? NSRegularExpression(
               pattern: #"url\(\s*["']?\s*(?:https?:|//)[^)]*\)"#,
               options: [.caseInsensitive]
           ) {
            let range = NSRange(out.startIndex..<out.endIndex, in: out)
            let count = remoteURLRegex.numberOfMatches(in: out, range: range)
            if count > 0 {
                blockedRemoteImages += count
                out = remoteURLRegex.stringByReplacingMatches(in: out, range: range, withTemplate: "none")
            }
        }
        out = sanitizeCSS(out, allowRemoteImages: allowRemoteImages)
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func decodeBasicEntities(_ value: String) -> String {
        guard value.contains("&") else { return value }
        return value
            .replacingOccurrences(of: "&amp;", with: "&")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&#34;", with: "\"")
            .replacingOccurrences(of: "&#39;", with: "'")
            .replacingOccurrences(of: "&apos;", with: "'")
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
    }

    static func escapeAttribute(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }
}
