import Foundation

/// Deterministic on-device AI writing assistant mirroring `DraftProvider` in `CONTRACTS.md`.
/// - Review-before-apply only; never mutates drafts silently and has ZERO send capability.
/// - Selection-aware: if a non-empty `selectedRange` is provided, rewrites ONLY that slice.
public struct AISuggester: DraftAssistantProtocol, Sendable {
    public let leavesDevice: Bool = false

    public init() {}

    public func suggest(
        action: RewriteAction,
        fullText: String,
        selectedRange: NSRange?,
        subject: String
    ) -> RewriteProposal? {
        let nsFull = fullText as NSString
        let validSelection: NSRange? = {
            guard let r = selectedRange,
                  r.length > 0,
                  r.location != NSNotFound,
                  r.location >= 0,
                  Range(r, in: fullText) != nil else {
                return nil
            }
            return r
        }()

        if let selectedRange, selectedRange.length > 0, validSelection == nil { return nil }
        let targetText: String
        let scopeLabel: String
        if let range = validSelection {
            targetText = nsFull.substring(with: range)
            scopeLabel = "Selected text"
        } else {
            targetText = fullText.trimmingCharacters(in: .whitespacesAndNewlines)
            scopeLabel = "Full draft"
        }

        let resolvedAction = resolveCustomAction(action)
        let requiresExistingText: Bool
        switch resolvedAction {
        case .followUp, .declinePolitely:
            requiresExistingText = false
        default:
            requiresExistingText = true
        }

        if requiresExistingText && targetText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return nil
        }

        let rewritten = transform(text: targetText, action: resolvedAction, subject: subject)
        guard rewritten != targetText else { return nil }

        return RewriteProposal(
            actionTitle: action.title,
            scopeLabel: scopeLabel,
            selectionRange: validSelection,
            originalText: targetText,
            proposedText: rewritten
        )
    }

    public func apply(proposal: RewriteProposal, to fullText: String) -> String {
        if let range = proposal.selectionRange {
            guard let slice = Range(range, in: fullText),
                  fullText[slice] == proposal.originalText else { return fullText }
            return fullText.replacingCharacters(in: slice, with: proposal.proposedText)
        }
        guard fullText.trimmingCharacters(in: .whitespacesAndNewlines) == proposal.originalText else {
            return fullText
        }
        return proposal.proposedText
    }

    // MARK: - Deterministic Local Rewrite Rules

    private func resolveCustomAction(_ action: RewriteAction) -> RewriteAction {
        guard case .custom(let prompt) = action else { return action }
        let q = prompt.lowercased()
        if q.contains("short") || q.contains("concise") || q.contains("brief") {
            return .shorten
        }
        if q.contains("friend") || q.contains("warm") || q.contains("kind") {
            return .friendlier
        }
        if q.contains("grammar") || q.contains("spell") || q.contains("fix") || q.contains("clean") {
            return .fixGrammar
        }
        if q.contains("bullet") || q.contains("list") {
            return .bulletPoints
        }
        if q.contains("follow") {
            return .followUp
        }
        if q.contains("decline") || q.contains("polite") || q.contains("pass") {
            return .declinePolitely
        }
        return .shorten
    }

    private func transform(text: String, action: RewriteAction, subject: String) -> String {
        switch action {
        case .shorten:
            var out = text
            out = replacing(out, pattern: #"\b(just|really|very|basically|actually)\s+"#, with: "", caseInsensitive: true)
            out = replacing(out, pattern: #"I wanted to (?:ask|see) if you could"#, with: "Could you", caseInsensitive: true)
            out = replacing(out, pattern: #"at this point in time"#, with: "now", caseInsensitive: true)
            out = replacing(out, pattern: #"in order to"#, with: "to", caseInsensitive: true)
            out = replacing(out, pattern: #" {2,}"#, with: " ")
            out = out.trimmingCharacters(in: .whitespacesAndNewlines)
            if out == text, let firstSentence = firstSentence(of: text), firstSentence.count < text.count {
                return firstSentence
            }
            return out

        case .friendlier:
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.lowercased().hasPrefix("thanks for") || trimmed.lowercased().hasPrefix("hi ") {
                return "\(trimmed)\n\nLooking forward to it!"
            }
            return "Thanks for checking in! \(trimmed)\n\nLooking forward to it."

        case .fixGrammar:
            var out = text
            out = replacing(out, pattern: #"\bi\b"#, with: "I")
            out = replacing(out, pattern: #"\bteh\b"#, with: "the", caseInsensitive: true)
            out = replacing(out, pattern: #"\bim\b"#, with: "I’m", caseInsensitive: true)
            out = replacing(out, pattern: #"\bdont\b"#, with: "don’t", caseInsensitive: true)
            out = replacing(out, pattern: #"\s+([.,?!])"#, with: "$1")
            out = capitalizeSentences(out)
            if let last = out.last, ![".", "!", "?"].contains(last) {
                out.append(".")
            }
            return out

        case .bulletPoints:
            let segments = splitIntoClauses(text)
            guard !segments.isEmpty else { return text }
            return segments.map { "• \($0)" }.joined(separator: "\n")

        case .followUp:
            let cleanSubject = subject
                .replacingOccurrences(of: "Re: ", with: "")
                .replacingOccurrences(of: "Fwd: ", with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let topic = cleanSubject.isEmpty ? "my last message" : cleanSubject
            return "Just following up on \(topic). Would you have time to discuss this week?"

        case .declinePolitely:
            return "Thank you for the invitation. I won’t be able to make it this time, but I appreciate you thinking of me."

        case .custom:
            return transform(text: text, action: .shorten, subject: subject)
        }
    }

    private func replacing(
        _ text: String,
        pattern: String,
        with template: String,
        caseInsensitive: Bool = false
    ) -> String {
        let options: NSRegularExpression.Options = caseInsensitive ? [.caseInsensitive] : []
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else {
            return text
        }
        let range = NSRange(text.startIndex..., in: text)
        return regex.stringByReplacingMatches(in: text, options: [], range: range, withTemplate: template)
    }

    private func firstSentence(of text: String) -> String? {
        guard let range = text.range(of: #"[.!?]\s+"#, options: .regularExpression) else {
            return nil
        }
        return String(text[..<range.lowerBound]) + String(text[range.lowerBound])
    }

    private func splitIntoClauses(_ text: String) -> [String] {
        let lines = text
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if lines.count > 1 {
            return lines.map { $0.hasPrefix("• ") ? String($0.dropFirst(2)) : $0 }
        }
        let pattern = #"(?<=[.!?])\s+"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else {
            return lines
        }
        let nsText = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
        var result: [String] = []
        var lastIndex = 0
        for match in matches {
            let chunk = nsText.substring(with: NSRange(location: lastIndex, length: match.range.location - lastIndex))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !chunk.isEmpty { result.append(chunk) }
            lastIndex = match.range.location + match.range.length
        }
        let tail = nsText.substring(from: lastIndex).trimmingCharacters(in: .whitespacesAndNewlines)
        if !tail.isEmpty { result.append(tail) }
        return result
    }

    private func capitalizeSentences(_ text: String) -> String {
        var result = ""
        var shouldCapitalize = true
        for ch in text {
            if shouldCapitalize && ch.isLetter {
                result.append(contentsOf: String(ch).uppercased())
                shouldCapitalize = false
            } else {
                result.append(ch)
                if ch == "." || ch == "!" || ch == "?" || ch == "\n" {
                    shouldCapitalize = true
                }
            }
        }
        return result
    }
}
