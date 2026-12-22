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
    var threadID: String?
    var accountID: String?

    init(_ label: Label, add: Bool, ids: [String], threadID: String? = nil, accountID: String? = nil) {
        id = UUID()
        self.ids = ids
        self.label = label
        self.add = add
        self.threadID = threadID
        self.accountID = accountID
    }
}

struct QuarantinedGmailChange: Codable, Equatable, Sendable, Identifiable {
    let change: GmailChange
    let reason: String
    let recordedAt: Date
    var id: UUID { change.id }
}

struct ThreadTriageRecord: Codable, Equatable, Sendable {
    var category: MailCategory
    var classificationReason: String
    var aiConfidence: Double
    var isUncertain: Bool
    var manuallySorted: Bool
    var replyOverride: Bool?
    var snoozedUntil: String?
    var wakeAt: Date?
    var classifiedBy: UUID?
    var permittedModel: UUID?
    var permittedMessageIDs: Set<String>
    var failedModelRevision: UUID?
    var lastTargetMessageID: String?
    var updatedAt: Date

    init(
        category: MailCategory,
        classificationReason: String,
        aiConfidence: Double,
        isUncertain: Bool,
        manuallySorted: Bool,
        replyOverride: Bool? = nil,
        snoozedUntil: String? = nil,
        wakeAt: Date? = nil,
        classifiedBy: UUID? = nil,
        permittedModel: UUID? = nil,
        permittedMessageIDs: Set<String> = [],
        failedModelRevision: UUID? = nil,
        lastTargetMessageID: String? = nil,
        updatedAt: Date = Date()
    ) {
        self.category = category
        self.classificationReason = classificationReason
        self.aiConfidence = aiConfidence
        self.isUncertain = isUncertain
        self.manuallySorted = manuallySorted
        self.replyOverride = replyOverride
        self.snoozedUntil = snoozedUntil
        self.wakeAt = wakeAt
        self.classifiedBy = classifiedBy
        self.permittedModel = permittedModel
        self.permittedMessageIDs = permittedMessageIDs
        self.failedModelRevision = failedModelRevision
        self.lastTargetMessageID = lastTargetMessageID
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case category, classificationReason, aiConfidence, isUncertain, manuallySorted
        case replyOverride, snoozedUntil, wakeAt, classifiedBy, permittedModel
        case permittedMessageIDs, failedModelRevision, lastTargetMessageID, updatedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        category = try c.decode(MailCategory.self, forKey: .category)
        classificationReason = try c.decode(String.self, forKey: .classificationReason)
        aiConfidence = try c.decode(Double.self, forKey: .aiConfidence)
        isUncertain = try c.decode(Bool.self, forKey: .isUncertain)
        manuallySorted = try c.decodeIfPresent(Bool.self, forKey: .manuallySorted) ?? false
        replyOverride = try c.decodeIfPresent(Bool.self, forKey: .replyOverride)
        snoozedUntil = try c.decodeIfPresent(String.self, forKey: .snoozedUntil)
        wakeAt = try c.decodeIfPresent(Date.self, forKey: .wakeAt)
        classifiedBy = try c.decodeIfPresent(UUID.self, forKey: .classifiedBy)
        permittedModel = try c.decodeIfPresent(UUID.self, forKey: .permittedModel)
        permittedMessageIDs = try c.decodeIfPresent(Set<String>.self, forKey: .permittedMessageIDs) ?? []
        failedModelRevision = try c.decodeIfPresent(UUID.self, forKey: .failedModelRevision)
        lastTargetMessageID = try c.decodeIfPresent(String.self, forKey: .lastTargetMessageID)
        updatedAt = try c.decodeIfPresent(Date.self, forKey: .updatedAt) ?? .distantPast
    }
}

struct GmailThreadState: Codable, Equatable, Sendable {
    /// Incremented whenever the cached thread schema or HTML extraction improves
    /// (v2: initial HTML & inline CID images; v3: inline-named & multipart/mixed HTML parts)
    /// so pre-upgrade caches transparently re-fetch threads on the next sync or open.
    static let currentContentVersion = 3

    var historyID: String?
    let received: Date
    var inboxIDs: [String]
    var unreadIDs: [String]
    var starredIDs: [String]
    var allMessageIDs: Set<String> = []
    var restorableIDs: [String] = []
    var manuallySorted = false
    var replyOverride: Bool?
    var classifiedBy: UUID?
    // Bind permission to a particular provider revision, never just a
    // Boolean. A restored cache must not authorize a replacement endpoint.
    var permittedModel: UUID?
    var permittedMessageIDs: Set<String> = []
    var failedModelRevision: UUID?
    var wakeAt: Date?
    var reply: GmailReply?
    var remoteThreadID: String?
    var contentVersion: Int?

    init(
        historyID: String? = nil,
        received: Date,
        inboxIDs: [String],
        unreadIDs: [String],
        starredIDs: [String],
        allMessageIDs: Set<String> = [],
        restorableIDs: [String] = [],
        manuallySorted: Bool = false,
        replyOverride: Bool? = nil,
        classifiedBy: UUID? = nil,
        permittedModel: UUID? = nil,
        permittedMessageIDs: Set<String> = [],
        failedModelRevision: UUID? = nil,
        wakeAt: Date? = nil,
        reply: GmailReply? = nil,
        remoteThreadID: String? = nil,
        contentVersion: Int? = nil
    ) {
        self.historyID = historyID
        self.received = received
        self.inboxIDs = inboxIDs
        self.unreadIDs = unreadIDs
        self.starredIDs = starredIDs
        self.allMessageIDs = allMessageIDs
        self.restorableIDs = restorableIDs
        self.manuallySorted = manuallySorted
        self.replyOverride = replyOverride
        self.classifiedBy = classifiedBy
        self.permittedModel = permittedModel
        self.permittedMessageIDs = permittedMessageIDs
        self.failedModelRevision = failedModelRevision
        self.wakeAt = wakeAt
        self.reply = reply
        self.remoteThreadID = remoteThreadID
        self.contentVersion = contentVersion
    }

    enum CodingKeys: String, CodingKey {
        case historyID, received, inboxIDs, unreadIDs, starredIDs, allMessageIDs, restorableIDs, manuallySorted
        case replyOverride, classifiedBy, permittedModel, permittedMessageIDs
        case failedModelRevision, wakeAt, reply, remoteThreadID, contentVersion
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        historyID = try c.decodeIfPresent(String.self, forKey: .historyID)
        received = try c.decode(Date.self, forKey: .received)
        inboxIDs = try c.decode([String].self, forKey: .inboxIDs)
        unreadIDs = try c.decode([String].self, forKey: .unreadIDs)
        starredIDs = try c.decode([String].self, forKey: .starredIDs)
        allMessageIDs = try c.decodeIfPresent(Set<String>.self, forKey: .allMessageIDs) ?? []
        restorableIDs = try c.decodeIfPresent([String].self, forKey: .restorableIDs) ?? []
        manuallySorted = try c.decodeIfPresent(Bool.self, forKey: .manuallySorted) ?? false
        replyOverride = try c.decodeIfPresent(Bool.self, forKey: .replyOverride)
        classifiedBy = try c.decodeIfPresent(UUID.self, forKey: .classifiedBy)
        permittedModel = try c.decodeIfPresent(UUID.self, forKey: .permittedModel)
        permittedMessageIDs = try c.decodeIfPresent(Set<String>.self, forKey: .permittedMessageIDs) ?? []
        failedModelRevision = try c.decodeIfPresent(UUID.self, forKey: .failedModelRevision)
        wakeAt = try c.decodeIfPresent(Date.self, forKey: .wakeAt)
        reply = try c.decodeIfPresent(GmailReply.self, forKey: .reply)
        remoteThreadID = try c.decodeIfPresent(String.self, forKey: .remoteThreadID)
        contentVersion = try c.decodeIfPresent(Int.self, forKey: .contentVersion)
    }
}

struct GmailPage: Sendable {
    let threads: [MailThread]
    let hasMore: Bool
    let nextPageToken: String?

    init(threads: [MailThread], hasMore: Bool, nextPageToken: String? = nil) {
        self.threads = threads
        self.hasMore = hasMore
        self.nextPageToken = nextPageToken
    }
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

    private func postBatchModify(ids: [String], label: String, add: Bool, token: String) async throws {
        let body = ChangeBody(ids: ids,
                              addLabelIds: add ? [label] : [],
                              removeLabelIds: add ? [] : [label])
        var req = request("messages/batchModify", token: token)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(body)
        _ = try await transport.data(for: req)
    }

    /// Returns any individual message IDs that Gmail permanently rejected (404/410 or 400)
    /// across any chunk (including a single-ID final chunk), allowing valid siblings and
    /// earlier succeeded chunks to complete without quarantining the whole operation.
    @discardableResult
    func apply(_ change: GmailChange, token: String) async throws -> [String] {
        guard !change.ids.isEmpty else { return [] }
        var rejected: [String] = []
        let label = change.label.rawValue
        for offset in stride(from: 0, to: change.ids.count, by: 1000) {
            try Task.checkCancellation()
            let chunk = Array(change.ids.dropFirst(offset).prefix(1000))
            do {
                try await postBatchModify(ids: chunk, label: label, add: change.add, token: token)
            } catch let error as ConnectionError where error == .missing || error == .rejectedMessage {
                if chunk.count == 1 {
                    rejected.append(chunk[0])
                } else {
                    for id in chunk {
                        try Task.checkCancellation()
                        do {
                            try await postBatchModify(ids: [id], label: label, add: change.add, token: token)
                        } catch let singleError as ConnectionError
                            where singleError == .missing || singleError == .rejectedMessage {
                            rejected.append(id)
                        }
                    }
                }
            }
        }
        return rejected
    }

    func retryAfterSeconds() -> TimeInterval? {
        guard let host = root.host else { return nil }
        return transport.retryAfterSeconds(forHost: host)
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

    func fetch(token: String, accountID: String = "google", limit: Int, cached: [MailThread], pageToken: String? = nil,
               now: Date = Date(), calendar: Calendar = .autoupdatingCurrent) async throws -> GmailPage {
        var query = [URLQueryItem(name: "labelIds", value: "INBOX"),
                     URLQueryItem(name: "maxResults", value: String(min(max(1, limit), Self.maximum))),
                     URLQueryItem(name: "fields", value: "threads(id,historyId),nextPageToken,resultSizeEstimate")]
        if let pageToken, !pageToken.isEmpty {
            query.append(URLQueryItem(name: "pageToken", value: pageToken))
        }
        let data = try await transport.data(for: request("threads", token: token, query: query))
        guard let listing = try? JSONDecoder().decode(Inbox.self, from: data),
              listing.threads != nil || listing.resultSizeEstimate == 0 else { throw ConnectionError.invalidResponse }
        let cache = Dictionary(cached.map { ($0.gmail?.remoteThreadID ?? $0.id, $0) }, uniquingKeysWith: { a, _ in a })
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
                           previous.gmail?.reply != nil,
                           previous.gmail?.historyID == history,
                           previous.gmail?.contentVersion == GmailThreadState.currentContentVersion,
                           let received = previous.gmail?.received {
                            previous.ageDays = GmailThread.age(received, now, calendar: calendar)
                            previous.timestampLabel = GmailThread.label(received, now, calendar: calendar)
                            return previous
                        }
                        return try await conversation(ref.id, accountID: accountID, token: token, now: now, calendar: calendar)
                    }
                }
                var page: [MailThread] = []
                for try await thread in tasks { if let thread { page.append(thread) } }
                return page
            }
            results.append(contentsOf: group)
        }
        let order = Dictionary(uniqueKeysWithValues: refs.enumerated().map { ($1.id, $0) })
        results.sort { order[$0.gmail?.remoteThreadID ?? $0.id, default: 0] < order[$1.gmail?.remoteThreadID ?? $1.id, default: 0] }
        let next = listing.nextPageToken?.isEmpty == false ? listing.nextPageToken : nil
        return GmailPage(threads: results, hasMore: next != nil, nextPageToken: next)
    }

    private struct AttachmentPayload: Decodable {
        let data: String?
        let size: Int?
    }

    func fetchAttachmentData(messageID: String, attachmentID: String, token: String, maxBytes: Int = 1_500_000) async throws -> Data {
        guard !messageID.isEmpty,
              messageID.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) }),
              !attachmentID.isEmpty,
              attachmentID.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 })
        else { throw ConnectionError.invalidResponse }
        let req = request("messages/\(messageID)/attachments/\(attachmentID)", token: token)
        let rawData = try await transport.data(for: req)
        guard let payload = try? JSONDecoder().decode(AttachmentPayload.self, from: rawData),
              let encoded = payload.data, !encoded.isEmpty else {
            throw ConnectionError.invalidResponse
        }
        var normalized = encoded
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        normalized += String(repeating: "=", count: (4 - normalized.utf8.count % 4) % 4)
        guard let bytes = Data(base64Encoded: normalized), !bytes.isEmpty, bytes.count <= maxBytes else {
            throw ConnectionError.invalidResponse
        }
        return bytes
    }

    func fetchThread(
        _ id: String,
        accountID: String = "google",
        token: String,
        now: Date = Date(),
        calendar: Calendar = .autoupdatingCurrent,
        includeArchived: Bool = false
    ) async throws -> MailThread? {
        try await conversation(id, accountID: accountID, token: token, now: now, calendar: calendar, includeArchived: includeArchived)
    }

    private func conversation(
        _ id: String,
        accountID: String,
        token: String,
        now: Date,
        calendar: Calendar,
        includeArchived: Bool = false
    ) async throws -> MailThread? {
        guard !id.isEmpty, id.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) })
        else { throw ConnectionError.invalidResponse }
        let req = request("threads/\(id)", token: token, query: [URLQueryItem(name: "format", value: "full")])
        let data: Data
        do { data = try await transport.data(for: req) }
        catch ConnectionError.missing { return nil } // Removed between list and get.
        guard let thread = try? JSONDecoder().decode(GmailThread.self, from: data), thread.id == id
        else { throw ConnectionError.invalidResponse }
        return thread.mail(accountID: accountID, now: now, calendar: calendar, includeArchived: includeArchived)
    }
}
