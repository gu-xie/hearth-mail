import Foundation

/// Preserve the parent the user read, even if another reply arrives while
/// composing. Never copy arbitrary incoming headers into outgoing MIME.
struct GmailReply: Codable, Equatable, Sendable {
    let subject: String
    let address: String?
    let parent: String?
    let references: [String]

    init(subject: String, replyTo: String, messageID: String, references: String) {
        self.subject = subject
        var address = replyTo.trimmingCharacters(in: .whitespaces)
        if let open = address.firstIndex(of: "<"), address.hasSuffix(">"), !address[..<open].contains("@") {
            address = String(address[address.index(after: open)..<address.index(before: address.endIndex)])
                .trimmingCharacters(in: .whitespaces)
        }
        self.address = GmailOutbound.isAddress(address) ? address : nil
        // Trim surrounding spaces/tabs (common on folded MIME headers) while still
        // rejecting embedded CR/LF/control chars inside validID.
        let trimmedID = messageID.trimmingCharacters(in: CharacterSet(charactersIn: " \t"))
        parent = Self.validID(trimmedID) ? trimmedID : nil
        self.references = Array(references.split(whereSeparator: { $0 == " " || $0 == "\t" || $0 == "\r" || $0 == "\n" })
            .map { String($0).trimmingCharacters(in: CharacterSet(charactersIn: " \t")) }
            .filter { Self.validID($0) && $0 != trimmedID }.suffix(20))
    }

    var replySubject: String { subject.lowercased().hasPrefix("re:") ? subject : "Re: \(subject)" }
    var safeIDs: Bool { parent.map(Self.validID) == true && references.allSatisfy(Self.validID) }

    private static func validID(_ value: String) -> Bool {
        value.hasPrefix("<") && value.hasSuffix(">") && value.utf8.count <= 253 &&
            value.range(of: #"^<[^<>\s@]+@[^<>\s@]+>$"#, options: .regularExpression) != nil &&
            value.utf8.allSatisfy { (33...126).contains($0) }
    }
}

/// Sending never enters the retryable label queue or a background worker.
struct GmailOutbound: Encodable, Sendable {
    let raw: String
    let threadId: String?
    let messageID: String

    enum CodingKeys: String, CodingKey {
        case raw, threadId
    }

    static func isAddress(_ value: String) -> Bool {
        guard value.utf8.count <= 254, value.utf8.allSatisfy({ (33...126).contains($0) }) else { return false }
        let pieces = value.split(separator: "@", omittingEmptySubsequences: false)
        guard pieces.count == 2 else { return false }
        let local = pieces[0]
        let labels = pieces[1].split(separator: ".", omittingEmptySubsequences: false)
        return !local.isEmpty && local.count <= 64 && !local.hasPrefix(".") && !local.hasSuffix(".") &&
            !local.contains("..") && local.allSatisfy {
                $0.isLetter || $0.isNumber || ".!#$%&'*+-/=?^_\u{60}{|}~".contains($0)
            } && labels.count >= 2 && labels.allSatisfy { label in
                !label.isEmpty && label.count <= 63 && !label.hasPrefix("-") && !label.hasSuffix("-") &&
                    label.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
            }
    }

    static func splitAddressList(_ value: String) -> [String]? {
        var result: [String] = []
        var current = ""
        var inQuotes = false
        var escaped = false
        var angleDepth = 0
        for ch in value {
            if escaped {
                current.append(ch)
                escaped = false
                continue
            }
            if ch == "\\" && inQuotes {
                current.append(ch)
                escaped = true
                continue
            }
            if ch == "\"" {
                inQuotes.toggle()
                current.append(ch)
                continue
            }
            if !inQuotes {
                if ch == "<" { angleDepth += 1 }
                else if ch == ">" {
                    angleDepth -= 1
                    if angleDepth < 0 { return nil }
                } else if ch == "," && angleDepth == 0 {
                    result.append(current.trimmingCharacters(in: .whitespaces))
                    current = ""
                    continue
                }
            }
            current.append(ch)
        }
        if inQuotes || escaped || angleDepth != 0 { return nil }
        result.append(current.trimmingCharacters(in: .whitespaces))
        return result
    }

    static func parseMailbox(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, trimmed.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        if isAddress(trimmed) { return trimmed }
        guard let open = trimmed.lastIndex(of: "<"), trimmed.hasSuffix(">") else { return nil }
        let displayPart = trimmed[..<open].trimmingCharacters(in: .whitespaces)
        guard !displayPart.contains("<"), !displayPart.contains(">") else { return nil }
        let addrPart = String(trimmed[trimmed.index(after: open)..<trimmed.index(before: trimmed.endIndex)])
            .trimmingCharacters(in: .whitespaces)
        guard isAddress(addrPart) else { return nil }
        return addrPart
    }

    /// Parses comma-separated recipients accepting both `addr@example.com` and
    /// `"Display Name <addr@example.com>"`, returning normalized safe email addresses.
    static func addresses(_ value: String) -> [String]? {
        guard value.utf8.count <= 64_000, !value.contains(where: \.isNewline),
              value.rangeOfCharacter(from: .controlCharacters) == nil,
              let items = splitAddressList(value), !items.isEmpty else { return nil }
        var parsed: [String] = []
        parsed.reserveCapacity(items.count)
        for item in items {
            guard let email = parseMailbox(item) else { return nil }
            parsed.append(email)
        }
        return parsed
    }

    /// Best-effort extractor for Reply All / incoming headers that may contain
    /// multiple named or plain addresses.
    static func extractEmails(_ value: String) -> [String] {
        guard !value.isEmpty, let items = splitAddressList(value) else { return [] }
        return items.compactMap { parseMailbox($0) }
    }

    static func validate(_ draft: DraftMessage) -> String? {
        guard GoogleAccount.isGoogleMailboxID(draft.accountId), draft.scheduledFor == nil, draft.attachments.isEmpty else {
            return "Only immediate messages without attachments can be sent from Gmail here."
        }
        guard !draft.subject.contains(where: \.isNewline),
              draft.subject.rangeOfCharacter(from: .controlCharacters) == nil,
              draft.subject.utf8.count <= 4_096 else { return "Shorten the subject and keep it on one line." }
        guard !draft.plainBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return "Write a message before sending."
        }
        guard draft.plainBody.utf8.count + (draft.htmlBody?.utf8.count ?? 0) <= 2_000_000 else {
            return "Shorten this message before sending."
        }
        var total = 0
        for (name, value) in [("To", draft.to), ("Cc", draft.cc), ("Bcc", draft.bcc)] {
            if name != "To" && value.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            guard let list = addresses(value) else { return "Enter valid email addresses separated by commas in \(name)." }
            total += list.count
        }
        return total <= 500 ? nil : "Reduce the number of recipients."
    }

    init(_ intent: UserInitiatedSend, account: GoogleAccount, attempt: UUID, now: Date = Date()) throws {
        let draft = intent.draft
        guard intent.userConfirmedSend, Self.validate(draft) == nil, Self.isAddress(account.email),
              draft.googleOwnerID == account.id else { throw ConnectionError.wrongAccount }
        let date = DateFormatter()
        date.locale = Locale(identifier: "en_US_POSIX")
        date.timeZone = TimeZone(secondsFromGMT: 0)
        date.dateFormat = "EEE, dd MMM yyyy HH:mm:ss Z"
        let id = attempt.uuidString.lowercased()
        let senderDomain = account.email.split(separator: "@").last!
        let generatedMessageID = "<\(id)@\(senderDomain)>"
        self.messageID = generatedMessageID
        var lines = ["From: \(account.email)", "Date: \(date.string(from: now))", "Message-ID: \(generatedMessageID)"]
        for (key, value) in [("To", draft.to), ("Cc", draft.cc), ("Bcc", draft.bcc)] {
            if let addresses = Self.addresses(value) { lines.append("\(key): " + addresses.joined(separator: ",\r\n ")) }
        }
        lines.append("Subject: " + Self.subject(draft.subject))
        if let context = draft.gmailReply, let parent = context.parent, let thread = draft.replyToThreadId,
           context.replySubject == draft.subject, !thread.isEmpty, context.safeIDs {
            lines.append("In-Reply-To: \(parent)")
            lines.append("References: " + (context.references + [parent]).joined(separator: "\r\n "))
            threadId = thread
        } else {
            threadId = nil
        }
        lines.append("MIME-Version: 1.0")
        let plain = Self.part("plain", draft.plainBody)
        if let html = draft.htmlBody, !html.isEmpty {
            let boundary = "hearth_\(id)"
            lines += ["Content-Type: multipart/alternative; boundary=\"\(boundary)\"", "",
                      "--\(boundary)", plain, "--\(boundary)", Self.part("html", html), "--\(boundary)--"]
        } else { lines.append(plain) }
        let mime = lines.joined(separator: "\r\n") + "\r\n"
        raw = Data(mime.utf8).base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static func part(_ subtype: String, _ text: String) -> String {
        let canonical = text.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n").replacingOccurrences(of: "\n", with: "\r\n")
        let body = Data(canonical.utf8).base64EncodedString(options: [.lineLength76Characters, .endLineWithCarriageReturn, .endLineWithLineFeed])
        return "Content-Type: text/\(subtype); charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n\(body)"
    }

    // Fold UTF-8 without splitting a scalar or exceeding the RFC 2047 word limit.
    private static func subject(_ value: String) -> String {
        if value.utf8.count <= 68 && value.utf8.allSatisfy({ (32...126).contains($0) }) && !value.contains("=?") {
            return value
        }
        var words: [String] = []
        var chunk = Data()
        for scalar in value.unicodeScalars {
            let bytes = String(scalar).utf8
            if chunk.count + bytes.count > 42 {
                words.append("=?UTF-8?B?\(chunk.base64EncodedString())?=")
                chunk = Data()
            }
            chunk.append(contentsOf: bytes)
        }
        if !chunk.isEmpty { words.append("=?UTF-8?B?\(chunk.base64EncodedString())?=") }
        return words.joined(separator: "\r\n ")
    }
}
