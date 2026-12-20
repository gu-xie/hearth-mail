import Foundation

/// Supported video-conferencing providers for one-click Calendar Join actions.
public enum MeetingProvider: String, CaseIterable, Codable, Hashable, Sendable {
    case googleMeet
    case zoom
    case teams

    public var displayName: String {
        switch self {
        case .googleMeet: return "Google Meet"
        case .zoom: return "Zoom"
        case .teams: return "Teams"
        }
    }

    public var joinButtonTitle: String {
        switch self {
        case .googleMeet: return "Join Meet"
        case .zoom: return "Join Zoom"
        case .teams: return "Join Teams"
        }
    }

    public var compactJoinTitle: String {
        switch self {
        case .googleMeet: return "Meet"
        case .zoom: return "Zoom"
        case .teams: return "Teams"
        }
    }

    public var accessibilityJoinLabel: String {
        switch self {
        case .googleMeet: return "Join Google Meet"
        case .zoom: return "Join Zoom"
        case .teams: return "Join Microsoft Teams"
        }
    }

    public var systemImage: String {
        "video.fill"
    }
}

/// Validated `https://` video-conference link associated with a calendar event.
/// Always opens via iOS Universal Links / Safari without custom URL scheme execution
/// and never logs meeting URLs or passcodes.
public struct MeetingLink: Equatable, Hashable, Codable, Sendable {
    public let url: URL
    public let provider: MeetingProvider

    public init(url: URL, provider: MeetingProvider) {
        self.url = url
        self.provider = provider
    }

    /// Validates a `URL` against strict HTTPS and allowlisted provider join patterns.
    public static func from(url: URL) -> MeetingLink? {
        from(string: url.absoluteString)
    }

    /// Validates a raw URL string against strict HTTPS and allowlisted provider join patterns.
    public static func from(string raw: String) -> MeetingLink? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) }),
              let components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "https",
              components.user == nil,
              components.password == nil,
              components.port == nil,
              let rawHost = components.host,
              !rawHost.isEmpty,
              let url = components.url else {
            return nil
        }

        let host = rawHost.lowercased()
        guard isValidHostname(host) else { return nil }

        let path = components.percentEncodedPath
        guard let provider = classify(host: host, path: path) else { return nil }
        return MeetingLink(url: url, provider: provider)
    }

    /// Extracts the first valid Zoom, Google Meet, or Microsoft Teams join link from
    /// plain text or HTML (such as Google Calendar `location` or `description` fields).
    public static func extract(from text: String) -> MeetingLink? {
        for candidate in extractCandidateRanges(in: text) {
            if let link = from(string: candidate.cleanedURL) {
                return link
            }
        }
        return nil
    }

    /// Resolves the primary video-conference link for an event using deterministic precedence:
    /// 1. Structured `conferenceData.entryPoints` (`entryPointType == "video"`)
    /// 2. Google `hangoutLink`
    /// 3. Event `location`
    /// 4. Event `description` / notes
    public static func resolve(
        conferenceEntryPoints: [(type: String?, uri: String?)] = [],
        hangoutLink: String? = nil,
        location: String? = nil,
        description: String? = nil
    ) -> MeetingLink? {
        for entry in conferenceEntryPoints {
            if entry.type?.lowercased() == "video",
               let uri = entry.uri,
               let link = from(string: uri) {
                return link
            }
        }
        if let hangoutLink, let link = from(string: hangoutLink) {
            return link
        }
        if let location, let link = extract(from: location) {
            return link
        }
        if let description, let link = extract(from: description) {
            return link
        }
        return nil
    }

    /// Returns a clean human-readable physical location by removing redundant raw video-meeting
    /// URLs (and redundant provider-only placeholders) when a one-click Join CTA is already shown.
    /// Does not modify stored raw location data.
    public static func cleanedLocation(from rawLocation: String?, matching provider: MeetingProvider? = nil) -> String? {
        guard let rawLocation else { return nil }
        let trimmed = rawLocation.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let candidates = extractCandidateRanges(in: trimmed).filter { from(string: $0.cleanedURL) != nil }
        var result = trimmed
        if !candidates.isEmpty {
            // Strip matched meeting URLs in reverse index order to preserve earlier ranges.
            for candidate in candidates.reversed() {
                result.replaceSubrange(candidate.range, with: " ")
            }
            // Remove empty wrappers left behind like "()", "[]", "<>".
            let emptyWrappers = ["()", "[]", "<>", "{}"]
            var changed = true
            while changed {
                changed = false
                for wrapper in emptyWrappers {
                    let next = result.replacingOccurrences(of: wrapper, with: " ")
                    if next != result {
                        result = next
                        changed = true
                    }
                }
                let spacedParens = result.replacingOccurrences(
                    of: #"\(\s*\)|\[\s*\]|<\s*>|\{\s*\}"#,
                    with: " ",
                    options: .regularExpression
                )
                if spacedParens != result {
                    result = spacedParens
                    changed = true
                }
            }
            result = result.replacingOccurrences(of: #"\s{2,}"#, with: " ", options: .regularExpression)
            let edgeSeparators = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "·•-–—|,;:"))
            result = result.trimmingCharacters(in: edgeSeparators)
        }

        guard !result.isEmpty else { return nil }

        if let provider, isRedundantProviderPlaceholder(result, provider: provider) {
            return nil
        }
        return result
    }

    // MARK: - Provider Classification

    private static func isValidHostname(_ host: String) -> Bool {
        guard !host.hasPrefix("."), !host.hasSuffix("."), !host.contains("..") else { return false }
        return host.utf8.allSatisfy { byte in
            (byte >= 97 && byte <= 122) || // a-z
            (byte >= 48 && byte <= 57) ||  // 0-9
            byte == 45 ||                  // -
            byte == 46                     // .
        }
    }

    private static func classify(host: String, path: String) -> MeetingProvider? {
        let lowerPath = path.lowercased()

        // Google Meet: https://meet.google.com/<meeting-code>
        if host == "meet.google.com" {
            let trimmedPath = lowerPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            guard !trimmedPath.isEmpty else { return nil }
            let excludedRoots: Set<String> = ["landing", "about", "calling", "download", "get"]
            let firstSegment = trimmedPath.split(separator: "/").first.map(String.init) ?? ""
            guard !firstSegment.isEmpty, !excludedRoots.contains(firstSegment) else { return nil }
            return .googleMeet
        }

        // Zoom: https://[subdomain.]zoom.us|zoom.com|zoomgov.com/(j|my|w|s|wc/join)/<id>
        if isZoomHost(host) {
            let validPrefixes = ["/j/", "/my/", "/w/", "/s/", "/wc/join/"]
            for prefix in validPrefixes where lowerPath.hasPrefix(prefix) {
                let remainder = lowerPath.dropFirst(prefix.count).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                if !remainder.isEmpty {
                    return .zoom
                }
            }
            return nil
        }

        // Microsoft Teams: https://teams.microsoft.com|teams.live.com|gov.teams.microsoft.us/(l/meetup-join|meet)/...
        if host == "teams.microsoft.com" || host == "teams.live.com" || host == "gov.teams.microsoft.us" {
            let validPrefixes = ["/l/meetup-join/", "/meet/"]
            for prefix in validPrefixes where lowerPath.hasPrefix(prefix) {
                let remainder = lowerPath.dropFirst(prefix.count).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                if !remainder.isEmpty {
                    return .teams
                }
            }
            return nil
        }

        return nil
    }

    private static func isZoomHost(_ host: String) -> Bool {
        let roots = ["zoom.us", "zoom.com", "zoomgov.com"]
        for root in roots {
            if host == root { return true }
            if host.hasSuffix(".\(root)") {
                let prefix = host.dropLast(root.count + 1)
                if !prefix.isEmpty && !prefix.hasPrefix("-") && !prefix.hasSuffix("-") {
                    return true
                }
            }
        }
        return false
    }

    private static func isRedundantProviderPlaceholder(_ text: String, provider: MeetingProvider) -> Bool {
        let normalized = text
            .lowercased()
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)

        let placeholders: Set<String>
        switch provider {
        case .googleMeet:
            placeholders = ["google meet", "meet", "google meet meeting", "google hangout", "hangouts meet"]
        case .zoom:
            placeholders = ["zoom", "zoom meeting", "zoom call", "zoom video"]
        case .teams:
            placeholders = ["teams", "microsoft teams", "microsoft teams meeting", "ms teams", "teams meeting"]
        }
        return placeholders.contains(normalized)
    }

    // MARK: - Candidate Scanning

    private struct Candidate {
        let range: Range<String.Index>
        let cleanedURL: String
    }

    private static func extractCandidateRanges(in text: String) -> [Candidate] {
        var results: [Candidate] = []
        var searchStart = text.startIndex
        let delimiters = CharacterSet.whitespacesAndNewlines
            .union(.controlCharacters)
            .union(CharacterSet(charactersIn: "\"'<>()[]{}"))
        let trailingPunctuation = CharacterSet(charactersIn: ".,;:!?")

        while searchStart < text.endIndex,
              let schemeRange = text.range(of: "https://", options: .caseInsensitive, range: searchStart..<text.endIndex) {
            var end = schemeRange.upperBound
            while end < text.endIndex {
                let scalar = text[end].unicodeScalars.first!
                if delimiters.contains(scalar) { break }
                end = text.index(after: end)
            }

            // Trim trailing sentence punctuation (e.g. "Join at https://meet.google.com/abc-defg-hij.")
            var trimmedEnd = end
            while trimmedEnd > schemeRange.upperBound {
                let prev = text.index(before: trimmedEnd)
                let scalar = text[prev].unicodeScalars.first!
                if trailingPunctuation.contains(scalar) {
                    trimmedEnd = prev
                } else {
                    break
                }
            }

            let rawSlice = String(text[schemeRange.lowerBound..<trimmedEnd])
            let decoded = decodeCommonHTMLEntities(rawSlice)
            results.append(Candidate(range: schemeRange.lowerBound..<trimmedEnd, cleanedURL: decoded))
            searchStart = max(end, text.index(after: schemeRange.lowerBound))
        }

        return results
    }

    private static func decodeCommonHTMLEntities(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&amp;", with: "&", options: .caseInsensitive)
            .replacingOccurrences(of: "&#38;", with: "&")
            .replacingOccurrences(of: "&#x26;", with: "&", options: .caseInsensitive)
    }
}
