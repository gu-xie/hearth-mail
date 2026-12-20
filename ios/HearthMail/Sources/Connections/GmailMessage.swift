import Foundation

/// Gmail's MIME tree is read as text. Never load an HTML document, remote
/// image, font, tracking pixel or file attachment to show a conversation.
struct GmailThread: Decodable {
    let id: String
    let historyId: String?
    private let messages: [Message]

    private struct Header: Decodable { let name: String; let value: String }
    private struct Body: Decodable { let data: String?; let attachmentId: String? }
    private struct Part: Decodable {
        let filename: String?
        let mimeType: String?
        let headers: [Header]?
        let body: Body?
        let parts: [Part]?

        func header(_ name: String) -> String {
            String((headers?.first { $0.name.caseInsensitiveCompare(name) == .orderedSame }?.value ?? "")
                .prefix(1024)).components(separatedBy: .newlines).joined(separator: " ")
        }

        func text(html: Bool, depth: Int = 0) -> String? {
            guard depth < 16, (filename ?? "").isEmpty, body?.attachmentId == nil,
                  !header("Content-Disposition").lowercased().hasPrefix("attachment") else { return nil }
            let mime = (mimeType ?? "text/plain").lowercased()
            if mime.hasPrefix("multipart/") || parts != nil {
                for part in parts ?? [] {
                    if let result = part.text(html: html, depth: depth + 1) { return result }
                }
                return nil
            }
            guard mime == (html ? "text/html" : "text/plain"), let encoded = body?.data, !encoded.isEmpty else { return nil }
            var normalized = encoded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
            normalized += String(repeating: "=", count: (4 - normalized.utf8.count % 4) % 4)
            guard let bytes = Data(base64Encoded: normalized) else { return nil }
            let bounded = bytes.prefix(192_000)
            let raw = String(data: bounded, encoding: .utf8) ?? String(data: bounded, encoding: .isoLatin1) ?? ""
            let text = (html ? GmailThread.plainHTML(raw) : raw).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            let clipped = bytes.count > bounded.count || text.count > 32_000
            return String(text.prefix(32_000)) + (clipped ? "\n\n[Message clipped]" : "")
        }
    }

    private struct Message: Decodable {
        let id: String
        let labelIds: [String]?
        let internalDate: String?
        let snippet: String?
        let payload: Part?

        func has(_ label: String) -> Bool { labelIds?.contains(label) == true }
        var date: Date { Date(timeIntervalSince1970: (Double(internalDate ?? "") ?? 0) / 1000) }
        var sender: (name: String, email: String) {
            let raw = payload?.header("From") ?? ""
            guard let bracket = raw.lastIndex(of: "<"), let end = raw.lastIndex(of: ">"), bracket < end else {
                return (raw.isEmpty ? "Unknown sender" : raw, raw.contains("@") ? raw : "")
            }
            let address = String(raw[raw.index(after: bracket)..<end])
            let name = raw[..<bracket].trimmingCharacters(in: CharacterSet(charactersIn: " \t\""))
            return (name.isEmpty ? address : name, address)
        }
        func asMessage(now: Date, remaining: inout Int) -> ThreadMessage {
            let text = remaining > 0 ? (payload?.text(html: false) ?? payload?.text(html: true)) : nil
            let summary = GmailThread.unescape(String((snippet ?? "").prefix(300)))
            let fullText = text ?? (summary.isEmpty ? "[No text preview]" : summary + "\n\n[Preview only]")
            let clipped = remaining > 0 && fullText.count > remaining
            let display = clipped ? String(fullText.prefix(remaining)) + "\n\n[Message clipped]" : fullText
            remaining = max(0, remaining - display.count)
            return ThreadMessage(
                id: id, senderName: sender.name, senderEmail: sender.email,
                recipientSummary: payload?.header("To") ?? "", timestampLabel: GmailThread.label(date, now),
                body: display,
                isFromMe: has("SENT")
            )
        }
    }

    static func age(_ date: Date, _ now: Date) -> Int {
        let calendar = Calendar.current
        return max(0, calendar.dateComponents([.day], from: calendar.startOfDay(for: date),
                                              to: calendar.startOfDay(for: now)).day ?? 0)
    }

    static func label(_ date: Date, _ now: Date) -> String {
        if Calendar.current.isDate(date, inSameDayAs: now) { return date.formatted(date: .omitted, time: .shortened) }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }

    static func unescape(_ raw: String) -> String {
        var value = raw
        for (encoded, literal) in [("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""),
                                   ("&#39;", "'"), ("&#x27;", "'"), ("&apos;", "'"), ("&amp;", "&")] {
            value = value.replacingOccurrences(of: encoded, with: literal)
        }
        return value
    }

    static func plainHTML(_ raw: String) -> String {
        let text = raw
            .replacingOccurrences(of: #"(?is)<(head|script|style)\b[^>]*>.*?</\1\s*>"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"(?i)<(?:br\b[^>]*|/p|/tr|/li|/div)\s*/?>"#, with: "\n", options: .regularExpression)
            .replacingOccurrences(of: #"<[^>]{0,4096}>"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"[ \t]+"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\s*\n\s*"#, with: "\n", options: .regularExpression)
        return unescape(text)
    }

    func mail(now: Date) -> MailThread? {
        let visible = messages.filter { !$0.has("DRAFT") && !$0.has("SPAM") && !$0.has("TRASH") }
        let inbox = visible.filter { $0.has("INBOX") }
        guard let last = inbox.last else { return nil }
        let sender = last.sender
        let subject = last.payload?.header("Subject") ?? ""
        let preview = Self.unescape(last.snippet ?? "")
        let categories: [(String, MailCategory)] = [
            ("CATEGORY_PERSONAL", .primary), ("CATEGORY_SOCIAL", .social),
            ("CATEGORY_FORUMS", .forums), ("CATEGORY_PROMOTIONS", .promotions), ("CATEGORY_UPDATES", .notifications)
        ]
        let provider = categories.first { last.has($0.0) }?.1 ?? .primary
        let unreadIDs = visible.filter { $0.has("UNREAD") }.map(\.id)
        let starredIDs = visible.filter { $0.has("STARRED") }.map(\.id)
        // Bound the protected cache and prioritize the latest replies in a long thread.
        var remaining = 48_000
        let recent = visible.suffix(40).reversed().map { $0.asMessage(now: now, remaining: &remaining) }
        var mail = MailThread(
            id: id, accountId: "google", senderName: sender.name, senderEmail: sender.email,
            subject: subject.isEmpty ? "(No subject)" : subject, preview: String(preview.prefix(300)),
            timestampLabel: Self.label(last.date, now), ageDays: Self.age(last.date, now),
            category: provider, classificationReason: "Gmail category", aiConfidence: 0,
            isUnread: !unreadIDs.isEmpty, isStarred: !starredIDs.isEmpty, isUncertain: true,
            messages: recent.reversed()
        )
        mail.gmail = GmailThreadState(historyID: historyId, received: last.date,
                                     inboxIDs: inbox.map(\.id), unreadIDs: unreadIDs, starredIDs: starredIDs)
        mail.gmail?.reply = GmailReply(subject: subject, replyTo: last.payload?.header("Reply-To") ?? "",
                                       messageID: last.payload?.header("Message-ID") ?? "",
                                       references: last.payload?.header("References") ?? "")
        return mail
    }
}
