import Darwin
import Foundation

enum ModelRole: String, CaseIterable, Identifiable, Codable, Sendable {
    case decision, drafting
    var id: String { rawValue }
    var title: String { self == .decision ? "Decision model" : "Drafting model" }
    var symbol: String { self == .decision ? "tag" : "text.cursor" }
    var providers: [ModelProvider] {
        self == .decision ? [.onDevice, .jev, .systemOne, .chat, .off] : [.off, .chat, .anthropic]
    }
    var defaultProfile: ModelProfile { ModelProfile(provider: self == .decision ? .onDevice : .off) }
    var sharing: String {
        switch self {
        case .decision: "New mail and earlier mail you load share the subject and up to 1,200 characters of text per conversation. The first sync includes up to 25 conversations."
        case .drafting: "Only your instruction and selected text or draft body are shared when you ask for a rewrite. You review every suggestion."
        }
    }
}

enum ModelProvider: String, Codable, Sendable {
    case off, onDevice, jev, systemOne, chat, anthropic
    var name: String {
        switch self {
        case .off: "Off"
        case .onDevice: "On-device rules"
        case .jev: "Jev"
        case .systemOne: "Jev compatible"
        case .chat: "OpenAI compatible"
        case .anthropic: "Anthropic"
        }
    }

    var network: Bool { self != .off && self != .onDevice }
    var customURL: Bool { self == .chat || self == .systemOne }
    var defaultURL: String {
        switch self {
        case .jev: "https://api.typesafe.ai/v1"
        case .anthropic: "https://api.anthropic.com/v1"
        default: ""
        }
    }
    var defaultModel: String {
        switch self {
        case .jev: "jev-latest"
        case .systemOne: "clef-flash"
        default: ""
        }
    }
}

struct ModelProfile: Codable, Equatable, Sendable {
    var revision = UUID()
    var provider: ModelProvider
    var baseURL: String
    var model: String
    var consent = false

    init(provider: ModelProvider) {
        self.provider = provider
        baseURL = provider.defaultURL
        model = provider.defaultModel
    }

    var host: String { URLComponents(string: baseURL)?.host ?? "" }
    var isHTTP: Bool { URLComponents(string: baseURL)?.scheme?.lowercased() == "http" }
    var summary: String { provider.network ? model : provider.name }

    private static func unwrapIPv6(_ host: String) -> String? {
        guard host.hasPrefix("[") && host.hasSuffix("]") else { return nil }
        let bare = String(host.dropFirst().dropLast())
        var addr6 = in6_addr()
        return inet_pton(AF_INET6, bare, &addr6) == 1 ? bare : nil
    }

    private static func matchesHost(_ urlHost: String, _ componentHost: String) -> Bool {
        if urlHost == componentHost { return true }
        // On Apple Foundation, URLComponents.host keeps brackets for IPv6 literals
        // ("[::1]") while URL.host strips them ("::1").
        if let bare = unwrapIPv6(componentHost) {
            return urlHost.caseInsensitiveCompare(bare) == .orderedSame
        }
        return false
    }

    private func isLAN(_ host: String) -> Bool {
        let lower = host.lowercased()
        let bare: String
        if lower.hasPrefix("[") || lower.hasSuffix("]") {
            guard let unwrapped = Self.unwrapIPv6(lower) else { return false }
            bare = unwrapped
        } else {
            bare = lower
        }
        if bare == "localhost" { return true }
        let octets = bare.split(separator: ".", omittingEmptySubsequences: false).compactMap { UInt8($0) }
        if octets.count == 4, octets.map(String.init).joined(separator: ".") == bare {
            return octets[0] == 10 || octets[0] == 127 || (octets[0] == 192 && octets[1] == 168)
                || (octets[0] == 172 && (16...31).contains(octets[1]))
        }
        var addr6 = in6_addr()
        if inet_pton(AF_INET6, bare, &addr6) == 1 {
            return withUnsafeBytes(of: &addr6) { raw in
                let isLoopback = raw.prefix(15).allSatisfy { $0 == 0 } && raw[15] == 1
                let isULA = (raw[0] & 0xFE) == 0xFC
                return isLoopback || isULA
            }
        }
        return false
    }

    private static func hasExplicitVersionSegment(_ path: String) -> Bool {
        let segments = path.split(separator: "/", omittingEmptySubsequences: true)
        return segments.contains { segment in
            segment.range(of: #"^v[0-9]+[a-z0-9]*$"#, options: [.regularExpression, .caseInsensitive]) != nil
        }
    }

    func endpoint(for role: ModelRole, key: String) throws -> URL {
        guard role.providers.contains(provider), provider.network,
              !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, model.count <= 200,
              !model.contains(where: \.isNewline) else { throw ConnectionError.invalidModel }
        guard provider.customURL || baseURL == provider.defaultURL,
              !baseURL.contains(where: \.isWhitespace), !baseURL.contains("\\"),
              !baseURL.contains("%"), !baseURL.contains(".."),
              var parts = URLComponents(string: baseURL),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil,
              (1...65535).contains(parts.port ?? 443) else { throw ConnectionError.invalidEndpoint }
        if (host.hasPrefix("[") || host.hasSuffix("]")), Self.unwrapIPv6(host) == nil {
            throw ConnectionError.invalidEndpoint
        }
        guard parts.scheme?.lowercased() == "https" || (isHTTP && isLAN(host) && key.isEmpty)
        else { throw ConnectionError.insecure }
        if (!provider.customURL || host.lowercased() == "api.openai.com") && key.isEmpty {
            throw ConnectionError.keyRequired
        }
        guard !key.contains(where: \.isWhitespace) else { throw ConnectionError.rejectedKey }

        let suffix: String
        switch provider {
        case .jev, .systemOne: suffix = "/systemone"
        case .anthropic: suffix = "/messages"
        case .chat: suffix = "/chat/completions"
        default: throw ConnectionError.invalidModel
        }
        var path = parts.path
        while path.hasSuffix("/") { path.removeLast() }
        if !path.hasSuffix(suffix) {
            if !Self.hasExplicitVersionSegment(path) { path += "/v1" }
            path += suffix
        }
        parts.path = path
        guard let url = parts.url, let urlHost = url.host, Self.matchesHost(urlHost, host) else {
            throw ConnectionError.invalidEndpoint
        }
        return url
    }
}
