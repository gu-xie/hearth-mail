import Foundation

/// Parses Gmail's MIME tree into clean plain text (for previews, search, and AI)
/// alongside raw HTML and inline `cid:` image metadata for sandboxed rendering.
struct GmailThread: Decodable {
    let id: String
    let historyId: String?
    private let messages: [Message]

    private struct Header: Decodable { let name: String; let value: String }
    private struct Body: Decodable { let data: String?; let attachmentId: String?; let size: Int? }
    private struct Part: Decodable {
        let partId: String?
        let filename: String?
        let mimeType: String?
        let headers: [Header]?
        let body: Body?
        let parts: [Part]?

        func header(_ name: String) -> String {
            String((headers?.first { $0.name.caseInsensitiveCompare(name) == .orderedSame }?.value ?? "")
                .prefix(2048)).components(separatedBy: .newlines).joined(separator: " ")
        }

        private static let safeInlineImageMIMEs: Set<String> = [
            "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/bmp"
        ]

        private var normalizedMIMEType: String {
            (mimeType ?? "text/plain")
                .lowercased()
                .split(separator: ";")
                .first
                .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) } ?? "text/plain"
        }

        private var isExplicitAttachmentDisposition: Bool {
            header("Content-Disposition")
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
                .hasPrefix("attachment")
        }

        private var isAttachmentPart: Bool {
            let hasName = !(filename ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            return hasName || body?.attachmentId != nil || isExplicitAttachmentDisposition
        }

        private var normalizedContentID: String? {
            let raw = header("Content-ID").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !raw.isEmpty else { return nil }
            let cid = HTMLEmailSanitizer.normalizeCID(raw)
            return cid.isEmpty ? nil : cid
        }

        private var isInlineCIDImagePart: Bool {
            let mime = (mimeType ?? "").lowercased().split(separator: ";").first.map(String.init) ?? ""
            guard Self.safeInlineImageMIMEs.contains(mime), normalizedContentID != nil else { return false }
            let disposition = header("Content-Disposition").lowercased()
            return !disposition.hasPrefix("attachment")
        }

        private var decodedEncoding: String.Encoding {
            let contentType = header("Content-Type").lowercased()
            if contentType.contains("windows-1252") || contentType.contains("cp1252") {
                return .windowsCP1252
            }
            if contentType.contains("iso-8859-1") || contentType.contains("latin1") || contentType.contains("latin-1") {
                return .isoLatin1
            }
            if contentType.contains("us-ascii") || contentType.contains("charset=ascii") {
                return .ascii
            }
            return .utf8
        }

        private func decodeBase64URL(_ encoded: String) -> Data? {
            let compact = encoded.filter { !$0.isWhitespace && !$0.isNewline }
            var normalized = compact
                .replacingOccurrences(of: "-", with: "+")
                .replacingOccurrences(of: "_", with: "/")
            normalized += String(repeating: "=", count: (4 - normalized.utf8.count % 4) % 4)
            return Data(base64Encoded: normalized, options: .ignoreUnknownCharacters)
        }

        func rawHTML(maxBytes: Int = 512_000, depth: Int = 0) -> String? {
            var remaining = maxBytes
            var fragments: [String] = []
            collectHTMLFragments(remainingBytes: &remaining, depth: depth, into: &fragments)
            guard !fragments.isEmpty else { return nil }
            return fragments.joined(separator: "\n")
        }

        private func collectHTMLFragments(remainingBytes: inout Int, depth: Int, into out: inout [String]) {
            guard depth < 16, remainingBytes > 0, !isExplicitAttachmentDisposition else { return }
            let mime = normalizedMIMEType
            if mime.hasPrefix("multipart/") || parts != nil {
                let isAlternative = mime == "multipart/alternative"
                for part in parts ?? [] {
                    let countBefore = out.count
                    part.collectHTMLFragments(remainingBytes: &remainingBytes, depth: depth + 1, into: &out)
                    if isAlternative && out.count > countBefore { return }
                    if remainingBytes <= 0 { return }
                }
                return
            }
            guard mime == "text/html", body?.attachmentId == nil,
                  let encoded = body?.data, !encoded.isEmpty,
                  let bytes = decodeBase64URL(encoded) else { return }
            let preferred = decodedEncoding
            let bounded = GmailThread.clipUTF8Safe(bytes, maxBytes: remainingBytes, isUTF8: preferred == .utf8)
            let raw: String
            if preferred == .utf8 {
                raw = String(decoding: bounded, as: UTF8.self)
            } else {
                raw = String(data: bounded, encoding: preferred)
                    ?? String(decoding: bounded, as: UTF8.self)
            }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            remainingBytes = max(0, remainingBytes - bounded.count)
            out.append(trimmed)
        }

        func text(html: Bool, depth: Int = 0) -> String? {
            guard depth < 16 else { return nil }
            let mime = normalizedMIMEType
            if mime.hasPrefix("multipart/") || parts != nil {
                guard !isExplicitAttachmentDisposition else { return nil }
                for part in parts ?? [] {
                    if let result = part.text(html: html, depth: depth + 1) { return result }
                }
                return nil
            }
            if html {
                guard !isExplicitAttachmentDisposition, body?.attachmentId == nil else { return nil }
            } else {
                guard !isAttachmentPart else { return nil }
            }
            guard mime == (html ? "text/html" : "text/plain"), let encoded = body?.data, !encoded.isEmpty else { return nil }
            guard let bytes = decodeBase64URL(encoded) else { return nil }
            let preferred = decodedEncoding
            let bounded = GmailThread.clipUTF8Safe(bytes, maxBytes: 192_000, isUTF8: preferred == .utf8)
            let raw: String
            if preferred == .utf8 {
                raw = String(decoding: bounded, as: UTF8.self)
            } else {
                raw = String(data: bounded, encoding: preferred)
                    ?? String(decoding: bounded, as: UTF8.self)
            }
            let text = (html ? GmailThread.plainHTML(raw) : raw).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            let clipped = bytes.count > bounded.count || text.count > 32_000
            return String(text.prefix(32_000)) + (clipped ? "\n\n[Message clipped]" : "")
        }

        func collectInlineImages(
            depth: Int = 0,
            dataBudget: inout Int,
            inlineImages: inout [String: String],
            inlineAttachments: inout [InlineImageAttachment]
        ) {
            guard depth < 16 else { return }
            if let children = parts, !children.isEmpty {
                for child in children {
                    child.collectInlineImages(
                        depth: depth + 1,
                        dataBudget: &dataBudget,
                        inlineImages: &inlineImages,
                        inlineAttachments: &inlineAttachments
                    )
                }
                return
            }
            let rawMime = (mimeType ?? "").lowercased().split(separator: ";").first.map(String.init) ?? ""
            guard Self.safeInlineImageMIMEs.contains(rawMime), let cid = normalizedContentID else { return }
            let normalizedMime = rawMime == "image/jpg" ? "image/jpeg" : rawMime
            let key = cid.lowercased()
            guard inlineImages[key] == nil, !inlineAttachments.contains(where: { $0.cid.lowercased() == key }) else {
                return
            }
            if let encoded = body?.data, !encoded.isEmpty, let bytes = decodeBase64URL(encoded),
               !bytes.isEmpty, bytes.count <= 256_000, bytes.count <= dataBudget {
                dataBudget -= bytes.count
                inlineImages[key] = "data:\(normalizedMime);base64,\(bytes.base64EncodedString())"
            } else if let attachmentId = body?.attachmentId, !attachmentId.isEmpty, inlineAttachments.count < 20 {
                inlineAttachments.append(InlineImageAttachment(
                    cid: key,
                    attachmentId: attachmentId,
                    mimeType: normalizedMime,
                    sizeBytes: body?.size
                ))
            }
        }

        func collectAttachments(messageID: String, depth: Int = 0, into out: inout [MailAttachment]) {
            guard depth < 16, out.count < 50 else { return }
            let mime = (mimeType ?? "application/octet-stream").lowercased()
            if let children = parts, !children.isEmpty {
                for child in children { child.collectAttachments(messageID: messageID, depth: depth + 1, into: &out) }
                return
            }
            if isInlineCIDImagePart { return }
            let rawName = (filename ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let disposition = header("Content-Disposition").lowercased()
            guard !rawName.isEmpty || body?.attachmentId != nil || disposition.hasPrefix("attachment") else { return }
            let displayName = rawName.isEmpty ? "Attachment" : String(rawName.prefix(240))
            let bytes = body?.size
            let idSource = body?.attachmentId ?? "\(messageID)-\(partId ?? String(out.count))"
            let sizeText: String
            if let bytes, bytes > 0 {
                sizeText = ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
            } else {
                sizeText = "Attachment"
            }
            out.append(MailAttachment(
                id: idSource,
                filename: displayName,
                mimeType: mime,
                sizeDescription: sizeText,
                previewSummary: "Available in Gmail",
                sizeBytes: bytes,
                isRemote: true
            ))
        }
    }

    private struct Message: Decodable {
        let id: String
        let labelIds: [String]?
        let internalDate: String?
        let snippet: String?
        let payload: Part?

        func has(_ label: String) -> Bool { labelIds?.contains(label) == true }
        var internalTimestamp: Int64 { Int64(internalDate ?? "") ?? 0 }
        var date: Date { Date(timeIntervalSince1970: Double(internalTimestamp) / 1000) }
        var sender: (name: String, email: String) {
            let raw = payload?.header("From") ?? ""
            guard let bracket = raw.lastIndex(of: "<"), let end = raw.lastIndex(of: ">"), bracket < end else {
                return (raw.isEmpty ? "Unknown sender" : raw, raw.contains("@") ? raw : "")
            }
            let address = String(raw[raw.index(after: bracket)..<end]).trimmingCharacters(in: .whitespaces)
            let name = raw[..<bracket].trimmingCharacters(in: CharacterSet(charactersIn: " \t\""))
            return (name.isEmpty ? address : name, address)
        }
        var ccList: [String] {
            let raw = payload?.header("Cc") ?? ""
            return GmailOutbound.extractEmails(raw)
        }
        private static func isStubPlainText(_ text: String) -> Bool {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed.count < 160 else { return false }
            let lower = trimmed.lowercased()
            return lower.contains("view this email in your browser")
                || lower.contains("view in browser")
                || lower.contains("enable html")
                || lower.contains("html email")
                || lower.contains("email client does not support")
        }
        func asMessage(now: Date, calendar: Calendar, remaining: inout Int, htmlRemaining: inout Int) -> ThreadMessage {
            let plain = remaining > 0 ? payload?.text(html: false) : nil
            let rawHTMLCandidate: String?
            if htmlRemaining > 0, let raw = payload?.rawHTML(maxBytes: min(512_000, htmlRemaining)),
               HTMLEmailSanitizer.hasRenderableHTML(raw) {
                rawHTMLCandidate = raw
                htmlRemaining = max(0, htmlRemaining - raw.utf8.count)
            } else {
                rawHTMLCandidate = nil
            }
            let text: String?
            if let plain, !Self.isStubPlainText(plain) {
                text = plain
            } else if remaining > 0, let htmlPlain = payload?.text(html: true) {
                if let plain, plain.count > htmlPlain.count { text = plain }
                else { text = htmlPlain }
            } else {
                text = plain
            }
            let summary = GmailThread.unescape(String((snippet ?? "").prefix(300)))
            let fullText = text ?? (summary.isEmpty ? "[No text preview]" : summary + "\n\n[Preview only]")
            let clipped = remaining > 0 && fullText.count > remaining
            let display = clipped ? String(fullText.prefix(remaining)) + "\n\n[Message clipped]" : fullText
            remaining = max(0, remaining - display.count)
            var attachments: [MailAttachment] = []
            payload?.collectAttachments(messageID: id, into: &attachments)
            var inlineImages: [String: String] = [:]
            var inlineAttachments: [InlineImageAttachment] = []
            var inlineBudget = 512_000
            payload?.collectInlineImages(
                dataBudget: &inlineBudget,
                inlineImages: &inlineImages,
                inlineAttachments: &inlineAttachments
            )
            let toHeader = payload?.header("To") ?? ""
            let ccHeader = payload?.header("Cc") ?? ""
            let replyToHeader = payload?.header("Reply-To") ?? ""
            let messageID = payload?.header("Message-ID")
            let references = payload?.header("References")
            return ThreadMessage(
                id: id,
                senderName: sender.name,
                senderEmail: sender.email,
                replyTo: replyToHeader,
                recipientSummary: toHeader,
                toRecipients: GmailOutbound.extractEmails(toHeader),
                ccRecipients: GmailOutbound.extractEmails(ccHeader),
                messageIDHeader: (messageID?.isEmpty == false) ? messageID : nil,
                referencesHeader: (references?.isEmpty == false) ? references : nil,
                timestampLabel: GmailThread.label(date, now, calendar: calendar),
                body: display,
                htmlBody: rawHTMLCandidate,
                inlineImages: inlineImages,
                inlineAttachments: inlineAttachments,
                isFromMe: has("SENT"),
                attachments: attachments
            )
        }
    }

    static func age(_ date: Date, _ now: Date, calendar: Calendar = .autoupdatingCurrent) -> Int {
        max(0, calendar.dateComponents([.day], from: calendar.startOfDay(for: date),
                                       to: calendar.startOfDay(for: now)).day ?? 0)
    }

    static func label(_ date: Date, _ now: Date, calendar: Calendar = .autoupdatingCurrent) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return date.formatted(date: .omitted, time: .shortened) }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }

    private static let namedEntities: [String: String] = [
        "nbsp": " ", "lt": "<", "gt": ">", "quot": "\"", "apos": "'",
        "mdash": "\u{2014}", "ndash": "\u{2013}", "hellip": "\u{2026}",
        "rsquo": "\u{2019}", "lsquo": "\u{2018}", "rdquo": "\u{201D}", "ldquo": "\u{201C}",
        "bull": "\u{2022}", "copy": "\u{00A9}", "reg": "\u{00AE}", "trade": "\u{2122}",
        "middot": "\u{00B7}", "laquo": "\u{00AB}", "raquo": "\u{00BB}",
        "times": "\u{00D7}", "divide": "\u{00F7}", "euro": "\u{20AC}",
        "pound": "\u{00A3}", "yen": "\u{00A5}", "cent": "\u{00A2}",
        "sect": "\u{00A7}", "para": "\u{00B6}", "deg": "\u{00B0}",
        "plusmn": "\u{00B1}", "amp": "&"
    ]

    static func unescape(_ raw: String) -> String {
        guard raw.contains("&") else { return raw }
        var out = ""
        out.reserveCapacity(raw.count)
        var i = raw.startIndex
        while i < raw.endIndex {
            let ch = raw[i]
            if ch == "&", let semi = raw[i...].prefix(16).firstIndex(of: ";") {
                let entity = String(raw[raw.index(after: i)..<semi])
                if entity.hasPrefix("#x") || entity.hasPrefix("#X"),
                   let code = UInt32(entity.dropFirst(2), radix: 16),
                   let scalar = Unicode.Scalar(code) {
                    out.append(Character(scalar))
                    i = raw.index(after: semi)
                    continue
                }
                if entity.hasPrefix("#"),
                   let code = UInt32(entity.dropFirst(1), radix: 10),
                   let scalar = Unicode.Scalar(code) {
                    out.append(Character(scalar))
                    i = raw.index(after: semi)
                    continue
                }
                if let literal = namedEntities[entity.lowercased()] {
                    out.append(literal)
                    i = raw.index(after: semi)
                    continue
                }
            }
            out.append(ch)
            i = raw.index(after: i)
        }
        return out
    }

    /// Clips raw bytes without splitting a trailing multibyte UTF-8 scalar.
    static func clipUTF8Safe(_ bytes: Data, maxBytes: Int, isUTF8: Bool = true) -> Data {
        guard bytes.count > maxBytes else { return bytes }
        let slice = bytes.prefix(maxBytes)
        guard isUTF8, let last = slice.last else { return slice }
        // Single-byte ASCII ends cleanly.
        if (last & 0x80) == 0 { return slice }
        // Walk back up to 3 continuation bytes to inspect the lead byte.
        var idx = slice.endIndex
        var back = 0
        while idx > slice.startIndex && back < 4 {
            idx = slice.index(before: idx)
            let b = slice[idx]
            if (b & 0xC0) != 0x80 {
                let expectedLength: Int
                if (b & 0xE0) == 0xC0 { expectedLength = 2 }
                else if (b & 0xF0) == 0xE0 { expectedLength = 3 }
                else if (b & 0xF8) == 0xF0 { expectedLength = 4 }
                else { return slice }
                let actualLength = slice.distance(from: idx, to: slice.endIndex)
                if actualLength < expectedLength {
                    return slice[slice.startIndex..<idx]
                }
                return slice
            }
            back += 1
        }
        return slice
    }

    private static let suppressedTags: Set<String> = ["head", "script", "style", "noscript", "svg", "title"]
    private static let blockBreakTags: Set<String> = ["br", "p", "tr", "li", "div", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "hr"]

    /// Single-pass O(N) streaming HTML-to-text scanner:
    /// - handles comments (`<!-- ... -->`), suppressed blocks, quoted attributes, and unclosed tags in linear time
    /// - preserves literal `<` when not starting a valid tag (e.g., `x < 5 and y > 2`)
    /// - decodes HTML entities and collapses Unicode whitespace (` `, `\t`, `\u{00A0}`) without regex backtracking
    static func plainHTML(_ raw: String) -> String {
        let bytes = Array(raw.utf8)
        let n = bytes.count
        var outBytes: [UInt8] = []
        outBytes.reserveCapacity(min(n, 64_000))

        func isASCIIAlpha(_ b: UInt8) -> Bool {
            (b >= 65 && b <= 90) || (b >= 97 && b <= 122)
        }
        func isTagNameChar(_ b: UInt8) -> Bool {
            isASCIIAlpha(b) || (b >= 48 && b <= 57) || b == 45 || b == 58 // - or :
        }
        func lower(_ b: UInt8) -> UInt8 {
            (b >= 65 && b <= 90) ? b + 32 : b
        }
        func matchASCII(_ start: Int, _ target: [UInt8]) -> Bool {
            guard start + target.count <= n else { return false }
            for k in 0..<target.count {
                if bytes[start + k] != target[k] { return false }
            }
            return true
        }
        func skipUntilClosingTag(_ nameBytes: [UInt8], from start: Int) -> Int {
            var j = start
            let targetLen = nameBytes.count
            while j < n {
                if bytes[j] == 60 && j + 1 < n && bytes[j + 1] == 47 { // "</"
                    let nameStart = j + 2
                    if nameStart + targetLen <= n {
                        var matched = true
                        for k in 0..<targetLen {
                            if lower(bytes[nameStart + k]) != nameBytes[k] { matched = false; break }
                        }
                        if matched {
                            let after = nameStart + targetLen
                            if after < n && (bytes[after] == 62 || bytes[after] == 32 || bytes[after] == 9 || bytes[after] == 10 || bytes[after] == 13) {
                                var end = after
                                while end < n && bytes[end] != 62 { end += 1 }
                                return end < n ? end + 1 : n
                            }
                        }
                    }
                }
                j += 1
            }
            return n // Unclosed suppressed block runs cleanly to EOF in O(N).
        }

        let commentOpen: [UInt8] = [60, 33, 45, 45] // "<!--"
        let commentClose: [UInt8] = [45, 45, 62]    // "-->"
        var i = 0
        while i < n {
            let b = bytes[i]
            if b == 60 { // '<'
                if matchASCII(i, commentOpen) {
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
                    if !found { break }
                    continue
                }
                if i + 1 < n {
                    let next = bytes[i + 1]
                    let isClosing = next == 47 // '/'
                    let isDecl = next == 33 || next == 63 // '!' or '?'
                    if isClosing || isASCIIAlpha(next) || isDecl {
                        if isDecl {
                            var j = i + 2
                            var quote: UInt8 = 0
                            while j < n {
                                let c = bytes[j]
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
                            continue
                        }
                        let nameStart = i + (isClosing ? 2 : 1)
                        guard nameStart < n && isASCIIAlpha(bytes[nameStart]) else {
                            outBytes.append(b)
                            i += 1
                            continue
                        }
                        var nameEnd = nameStart
                        var tagNameBytes: [UInt8] = []
                        while nameEnd < n && isTagNameChar(bytes[nameEnd]) {
                            tagNameBytes.append(lower(bytes[nameEnd]))
                            nameEnd += 1
                        }
                        let tagName = String(decoding: tagNameBytes, as: UTF8.self)
                        var j = nameEnd
                        var quote: UInt8 = 0
                        var selfClosing = false
                        while j < n {
                            let c = bytes[j]
                            if quote != 0 {
                                if c == quote { quote = 0 }
                            } else if c == 34 || c == 39 {
                                quote = c
                            } else if c == 47 && j + 1 < n && bytes[j + 1] == 62 {
                                selfClosing = true
                                j += 1
                                break
                            } else if c == 62 {
                                break
                            }
                            j += 1
                        }
                        let afterTag = j < n ? j + 1 : n
                        if !isClosing && !selfClosing && suppressedTags.contains(tagName) {
                            i = skipUntilClosingTag(tagNameBytes, from: afterTag)
                            continue
                        }
                        if (isClosing && blockBreakTags.contains(tagName)) ||
                           (!isClosing && (tagName == "br" || tagName == "hr")) {
                            outBytes.append(10) // '\n'
                        }
                        i = afterTag
                        continue
                    }
                }
                // Literal '<' not starting a tag (e.g. "x < 5").
                outBytes.append(b)
                i += 1
                continue
            }
            outBytes.append(b)
            i += 1
        }

        let decoded = unescape(String(decoding: outBytes, as: UTF8.self))
        // Collapse horizontal Unicode whitespace (including NBSP U+00A0) and >2 blank lines in O(N).
        var result = ""
        result.reserveCapacity(decoded.count)
        var pendingSpace = false
        var newlineCount = 0
        var hasContent = false
        for scalar in decoded.unicodeScalars {
            if scalar == "\r" { continue }
            if scalar == "\n" {
                pendingSpace = false
                if hasContent {
                    newlineCount += 1
                }
                continue
            }
            if scalar == " " || scalar == "\t" || scalar == "\u{00A0}" || scalar == "\u{2007}" || scalar == "\u{202F}" {
                if hasContent && newlineCount == 0 {
                    pendingSpace = true
                }
                continue
            }
            if newlineCount > 0 {
                let emit = min(newlineCount, 2)
                for _ in 0..<emit { result.append("\n") }
                newlineCount = 0
                pendingSpace = false
            } else if pendingSpace {
                result.append(" ")
                pendingSpace = false
            }
            result.unicodeScalars.append(scalar)
            hasContent = true
        }
        return result
    }

    func mail(accountID: String = "google", now: Date, calendar: Calendar = .autoupdatingCurrent, includeArchived: Bool = false) -> MailThread? {
        let ordered = messages.enumerated()
            .filter { !$0.element.has("DRAFT") && !$0.element.has("SPAM") && !$0.element.has("TRASH") }
            .sorted { lhs, rhs in
                if lhs.element.internalTimestamp == rhs.element.internalTimestamp {
                    return lhs.offset < rhs.offset
                }
                return lhs.element.internalTimestamp < rhs.element.internalTimestamp
            }
            .map(\.element)
        let inbox = ordered.filter { $0.has("INBOX") }
        guard let last = inbox.last ?? (includeArchived ? ordered.last : nil) else { return nil }
        let latestActivityDate = max(last.date, ordered.last?.date ?? last.date)
        let sender = last.sender
        let subject = last.payload?.header("Subject") ?? ""
        let preview = Self.unescape(last.snippet ?? "")
        let categories: [(String, MailCategory)] = [
            ("CATEGORY_PERSONAL", .primary), ("CATEGORY_SOCIAL", .social),
            ("CATEGORY_FORUMS", .forums), ("CATEGORY_PROMOTIONS", .promotions), ("CATEGORY_UPDATES", .notifications)
        ]
        let provider = categories.first { last.has($0.0) }?.1 ?? .primary
        let unreadIDs = ordered.filter { $0.has("UNREAD") }.map(\.id)
        let starredIDs = ordered.filter { $0.has("STARRED") }.map(\.id)
        // Capture ALL visible thread message IDs before truncating cached bodies to .suffix(40).
        let allIDs = Set(ordered.map(\.id))
        // Bound the protected cache and prioritize the latest replies in a long thread.
        var remaining = 48_000
        var htmlRemaining = 1_200_000
        let recent = ordered.suffix(40).reversed().map {
            $0.asMessage(now: now, calendar: calendar, remaining: &remaining, htmlRemaining: &htmlRemaining)
        }
        var mail = MailThread(
            id: id, accountId: accountID, senderName: sender.name, senderEmail: sender.email,
            subject: subject.isEmpty ? "(No subject)" : subject, preview: String(preview.prefix(300)),
            timestampLabel: Self.label(latestActivityDate, now, calendar: calendar),
            ageDays: Self.age(latestActivityDate, now, calendar: calendar),
            category: provider, classificationReason: "Gmail category", aiConfidence: 0,
            isUnread: !unreadIDs.isEmpty, isStarred: !starredIDs.isEmpty, isUncertain: true,
            isArchived: inbox.isEmpty,
            messages: recent.reversed()
        )
        mail.gmail = GmailThreadState(historyID: historyId, received: latestActivityDate,
                                      inboxIDs: inbox.map(\.id), unreadIDs: unreadIDs,
                                      starredIDs: starredIDs, allMessageIDs: allIDs,
                                      remoteThreadID: id,
                                      contentVersion: GmailThreadState.currentContentVersion)
        mail.gmail?.reply = GmailReply(subject: subject, replyTo: last.payload?.header("Reply-To") ?? "",
                                       messageID: last.payload?.header("Message-ID") ?? "",
                                       references: last.payload?.header("References") ?? "")
        return mail
    }
}
