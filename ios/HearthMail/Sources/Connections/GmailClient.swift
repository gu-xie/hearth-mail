import Foundation

/// An operation names exact messages. In particular, Undo must never put an
/// older archived message or a newer reply into the inbox by accident.
struct GmailChange: Codable, Equatable, Sendable, Identifiable {
    enum Label: String, Codable, Sendable {
        case inbox = "INBOX", unread = "UNREAD", starred = "STARRED"
    }
    let id: UUID
    let ids: [String]
    let label: Label
    let add: Bool

    init(_ label: Label, add: Bool, ids: [String]) {
        id = UUID()
        self.ids = ids
        self.label = label
        self.add = add
    }
}

struct GmailThreadState: Codable, Equatable, Sendable {
    var historyID: String?
    let received: Date
    let inboxIDs: [String]
    var unreadIDs: [String]
    var starredIDs: [String]
    var manuallySorted = false
    var replyOverride: Bool?
    var classifiedBy: UUID?
    // Bind permission to a particular provider revision, never just a
    // Boolean. A restored cache must not authorize a replacement endpoint.
    var permittedModel: UUID?
    var wakeAt: Date?
    var reply: GmailReply?
}

struct GmailPage: Sendable {
    let threads: [MailThread]
    let hasMore: Bool
}

/// Mailbox mutations are retryable labels. Sending has a separate, single-use path.
struct GmailClient: Sendable {
    private let transport: any HTTPTransport
    private let root = URL(string: "https://gmail.googleapis.com/gmail/v1/users/me/")!
    static let pageSize = 25
    static let maximum = 200

    init(transport: any HTTPTransport) { self.transport = transport }

    private func request(_ path: String, token: String, query: [URLQueryItem] = []) -> URLRequest {
        let url = root.appending(path: path)
        var request = URLRequest(url: query.isEmpty ? url : url.appending(queryItems: query))
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }

    struct Receipt: Decodable, Sendable {
        let id: String
        let threadId: String?
    }

    func send(_ message: GmailOutbound, token: String) async throws -> Receipt {
        var req = request("messages/send", token: token, query: [URLQueryItem(name: "fields", value: "id,threadId")])
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(message)
        try Task.checkCancellation()
        let data = try await transport.data(for: req)
        guard let receipt = try? JSONDecoder().decode(Receipt.self, from: data), !receipt.id.isEmpty
        else { throw ConnectionError.invalidResponse }
        return receipt
    }

    private struct ChangeBody: Encodable {
        let ids: [String]
        let addLabelIds: [String]
        let removeLabelIds: [String]
    }

    func apply(_ change: GmailChange, token: String) async throws {
        guard !change.ids.isEmpty else { return }
        for offset in stride(from: 0, to: change.ids.count, by: 1000) {
            try Task.checkCancellation()
            let label = change.label.rawValue
            let body = ChangeBody(ids: Array(change.ids.dropFirst(offset).prefix(1000)),
                                  addLabelIds: change.add ? [label] : [],
                                  removeLabelIds: change.add ? [] : [label])
            var req = request("messages/batchModify", token: token)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
            _ = try await transport.data(for: req)
        }
    }

    private struct Reference: Decodable, Sendable {
        let id: String
        let historyId: String?
    }
    private struct Inbox: Decodable {
        let threads: [Reference]?
        let nextPageToken: String?
        let resultSizeEstimate: Int?
    }

    func fetch(token: String, limit: Int, cached: [MailThread], now: Date = Date()) async throws -> GmailPage {
        let query = [URLQueryItem(name: "labelIds", value: "INBOX"),
                     URLQueryItem(name: "maxResults", value: String(min(max(1, limit), Self.maximum))),
                     URLQueryItem(name: "fields", value: "threads(id,historyId),nextPageToken,resultSizeEstimate")]
        let data = try await transport.data(for: request("threads", token: token, query: query))
        guard let listing = try? JSONDecoder().decode(Inbox.self, from: data),
              listing.threads != nil || listing.resultSizeEstimate == 0 else { throw ConnectionError.invalidResponse }
        let cache = Dictionary(cached.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var seen = Set<String>()
        let refs = (listing.threads ?? []).filter { seen.insert($0.id).inserted }
        var results: [MailThread] = []
        // Bounded concurrency keeps first sync quick while respecting per-mailbox limits.
        for start in stride(from: 0, to: refs.count, by: 4) {
            try Task.checkCancellation()
            let group = try await withThrowingTaskGroup(of: MailThread?.self) { tasks in
                for ref in refs.dropFirst(start).prefix(4) {
                    tasks.addTask {
                        if var previous = cache[ref.id], !previous.isArchived, let history = ref.historyId,
                           previous.gmail?.reply != nil, previous.gmail?.historyID == history, let received = previous.gmail?.received {
                            previous.ageDays = GmailThread.age(received, now)
                            previous.timestampLabel = GmailThread.label(received, now)
                            return previous
                        }
                        return try await conversation(ref.id, token: token, now: now)
                    }
                }
                var page: [MailThread] = []
                for try await thread in tasks { if let thread { page.append(thread) } }
                return page
            }
            results.append(contentsOf: group)
        }
        let order = Dictionary(uniqueKeysWithValues: refs.enumerated().map { ($1.id, $0) })
        results.sort { order[$0.id, default: 0] < order[$1.id, default: 0] }
        return GmailPage(threads: results, hasMore: listing.nextPageToken != nil)
    }

    private func conversation(_ id: String, token: String, now: Date) async throws -> MailThread? {
        guard !id.isEmpty, id.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) })
        else { throw ConnectionError.invalidResponse }
        let req = request("threads/\(id)", token: token, query: [URLQueryItem(name: "format", value: "full")])
        let data: Data
        do { data = try await transport.data(for: req) }
        catch ConnectionError.missing { return nil } // Removed between list and get.
        guard let thread = try? JSONDecoder().decode(GmailThread.self, from: data), thread.id == id
        else { throw ConnectionError.invalidResponse }
        return thread.mail(now: now)
    }
}
