import Foundation
import Security

/// Per-account sync state persisted inside `MailboxSnapshot` so multiple Gmail
/// accounts commit atomically with their pending queues, calendars, and contacts.
struct AccountSnapshot: Codable {
    let account: GoogleAccount
    var pending: [GmailChange] = []
    var lastSync: Date?
    var hasMore = false
    var limit = GmailClient.pageSize
    var calendarLink: CalendarLink?
    var calendarDisabledByUser = false
    var seenMessageIDs: Set<String> = []
    var quarantined: [QuarantinedGmailChange]?
    var triage: [String: ThreadTriageRecord]?
    var nextPageToken: String?
    var retryAfterDeadline: Date?
    var disconnectPending = false
    var contacts: [SyncedContact]?

    init(
        account: GoogleAccount,
        pending: [GmailChange] = [],
        lastSync: Date? = nil,
        hasMore: Bool = false,
        limit: Int = GmailClient.pageSize,
        calendarLink: CalendarLink? = nil,
        calendarDisabledByUser: Bool = false,
        seenMessageIDs: Set<String> = [],
        quarantined: [QuarantinedGmailChange]? = nil,
        triage: [String: ThreadTriageRecord]? = nil,
        nextPageToken: String? = nil,
        retryAfterDeadline: Date? = nil,
        disconnectPending: Bool = false,
        contacts: [SyncedContact]? = nil
    ) {
        self.account = account
        self.pending = pending
        self.lastSync = lastSync
        self.hasMore = hasMore
        self.limit = limit
        self.calendarLink = calendarLink
        self.calendarDisabledByUser = calendarDisabledByUser
        self.seenMessageIDs = seenMessageIDs
        self.quarantined = quarantined
        self.triage = triage
        self.nextPageToken = nextPageToken
        self.retryAfterDeadline = retryAfterDeadline
        self.disconnectPending = disconnectPending
        self.contacts = contacts
    }
}

/// All connected Google accounts and their queues are committed together. An interrupted write
/// cannot leave operations from a previous identity in another mailbox.
struct MailboxSnapshot: Codable {
    let account: GoogleAccount
    var additionalAccounts: [AccountSnapshot]?
    var threads: [MailThread] = []
    var pending: [GmailChange] = []
    var drafts: [DraftMessage] = []
    var history: [HistoryRecord] = []
    var calendar: [CalendarEvent] = []
    var contacts: [SyncedContact]?
    var rules = SampleData.defaultSweepRules
    var requiresSetup = true
    var lastSync: Date?
    var hasMore = false
    var limit = GmailClient.pageSize
    var sent: [DraftMessage]?
    var calendarLink: CalendarLink?
    var calendarDisabledByUser = false
    var seenMessageIDs: Set<String> = []
    var quarantined: [QuarantinedGmailChange]?
    var triage: [String: ThreadTriageRecord]?
    var nextPageToken: String?
    var retryAfterDeadline: Date?
    var disconnectPending: Bool = false
    var sampleAutomaticSorting: Bool?

    init(
        account: GoogleAccount,
        additionalAccounts: [AccountSnapshot]? = nil,
        threads: [MailThread] = [],
        pending: [GmailChange] = [],
        drafts: [DraftMessage] = [],
        history: [HistoryRecord] = [],
        calendar: [CalendarEvent] = [],
        contacts: [SyncedContact]? = nil,
        rules: [SweepRule] = SampleData.defaultSweepRules,
        requiresSetup: Bool = true,
        lastSync: Date? = nil,
        hasMore: Bool = false,
        limit: Int = GmailClient.pageSize,
        sent: [DraftMessage]? = nil,
        calendarLink: CalendarLink? = nil,
        calendarDisabledByUser: Bool = false,
        seenMessageIDs: Set<String> = [],
        quarantined: [QuarantinedGmailChange]? = nil,
        triage: [String: ThreadTriageRecord]? = nil,
        nextPageToken: String? = nil,
        retryAfterDeadline: Date? = nil,
        disconnectPending: Bool = false,
        sampleAutomaticSorting: Bool? = nil
    ) {
        self.account = account
        self.additionalAccounts = additionalAccounts
        self.threads = threads
        self.pending = pending
        self.drafts = drafts
        self.history = history
        self.calendar = calendar
        self.contacts = contacts
        self.rules = rules
        self.requiresSetup = requiresSetup
        self.lastSync = lastSync
        self.hasMore = hasMore
        self.limit = limit
        self.sent = sent
        self.calendarLink = calendarLink
        self.calendarDisabledByUser = calendarDisabledByUser
        self.seenMessageIDs = seenMessageIDs
        self.quarantined = quarantined
        self.triage = triage
        self.nextPageToken = nextPageToken
        self.retryAfterDeadline = retryAfterDeadline
        self.disconnectPending = disconnectPending
        self.sampleAutomaticSorting = sampleAutomaticSorting
    }

    var allAccountSnapshots: [AccountSnapshot] {
        let primary = AccountSnapshot(
            account: account,
            pending: pending,
            lastSync: lastSync,
            hasMore: hasMore,
            limit: limit,
            calendarLink: calendarLink,
            calendarDisabledByUser: calendarDisabledByUser,
            seenMessageIDs: seenMessageIDs,
            quarantined: quarantined,
            triage: triage,
            nextPageToken: nextPageToken,
            retryAfterDeadline: retryAfterDeadline,
            disconnectPending: disconnectPending,
            contacts: contacts
        )
        return [primary] + (additionalAccounts ?? [])
    }

    enum CodingKeys: String, CodingKey {
        case account, additionalAccounts, threads, pending, drafts, history, calendar, contacts, rules
        case requiresSetup, lastSync, hasMore, limit, sent, calendarLink, calendarDisabledByUser
        case seenMessageIDs, quarantined, triage, nextPageToken, retryAfterDeadline
        case disconnectPending, sampleAutomaticSorting
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        account = try c.decode(GoogleAccount.self, forKey: .account)
        additionalAccounts = try c.decodeIfPresent([AccountSnapshot].self, forKey: .additionalAccounts)
        threads = try c.decodeIfPresent([MailThread].self, forKey: .threads) ?? []
        pending = try c.decodeIfPresent([GmailChange].self, forKey: .pending) ?? []
        drafts = try c.decodeIfPresent([DraftMessage].self, forKey: .drafts) ?? []
        history = try c.decodeIfPresent([HistoryRecord].self, forKey: .history) ?? []
        calendar = try c.decodeIfPresent([CalendarEvent].self, forKey: .calendar) ?? []
        contacts = try c.decodeIfPresent([SyncedContact].self, forKey: .contacts)
        rules = try c.decodeIfPresent([SweepRule].self, forKey: .rules) ?? SampleData.defaultSweepRules
        requiresSetup = try c.decodeIfPresent(Bool.self, forKey: .requiresSetup) ?? true
        lastSync = try c.decodeIfPresent(Date.self, forKey: .lastSync)
        hasMore = try c.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
        limit = try c.decodeIfPresent(Int.self, forKey: .limit) ?? GmailClient.pageSize
        sent = try c.decodeIfPresent([DraftMessage].self, forKey: .sent)
        calendarLink = try c.decodeIfPresent(CalendarLink.self, forKey: .calendarLink)
        calendarDisabledByUser = try c.decodeIfPresent(Bool.self, forKey: .calendarDisabledByUser) ?? false
        seenMessageIDs = try c.decodeIfPresent(Set<String>.self, forKey: .seenMessageIDs) ?? []
        quarantined = try c.decodeIfPresent([QuarantinedGmailChange].self, forKey: .quarantined)
        triage = try c.decodeIfPresent([String: ThreadTriageRecord].self, forKey: .triage)
        nextPageToken = try c.decodeIfPresent(String.self, forKey: .nextPageToken)
        retryAfterDeadline = try c.decodeIfPresent(Date.self, forKey: .retryAfterDeadline)
        disconnectPending = try c.decodeIfPresent(Bool.self, forKey: .disconnectPending) ?? false
        sampleAutomaticSorting = try c.decodeIfPresent(Bool.self, forKey: .sampleAutomaticSorting)
    }
}

protocol MailboxStorage {
    func read() throws -> MailboxSnapshot?
    func save(_ mailbox: MailboxSnapshot) throws
    func remove() throws
}

struct ProtectedMailbox: MailboxStorage {
    static let writeOptions: Data.WritingOptions = [.atomic, .completeFileProtection]
    private let directory: URL
    private var file: URL { directory.appending(path: "mailbox.json") }

    init(directory: URL = URL.applicationSupportDirectory.appending(path: "ConnectedMailbox", directoryHint: .isDirectory)) {
        self.directory = directory
    }

    func read() throws -> MailboxSnapshot? {
        do { return try JSONDecoder().decode(MailboxSnapshot.self, from: Data(contentsOf: file)) }
        catch CocoaError.fileReadNoSuchFile { return nil }
        catch { throw ConnectionError.storage }
    }

    func save(_ mailbox: MailboxSnapshot) throws {
        do {
            var location = directory
            try FileManager.default.createDirectory(at: location, withIntermediateDirectories: true,
                                                    attributes: [.protectionKey: FileProtectionType.complete])
            var flags = URLResourceValues()
            flags.isExcludedFromBackup = true
            try location.setResourceValues(flags)
            let data = try JSONEncoder().encode(mailbox)
            try data.write(to: file, options: Self.writeOptions)
        } catch { throw ConnectionError.storage }
    }

    func remove() throws {
        do { try FileManager.default.removeItem(at: directory) }
        catch CocoaError.fileNoSuchFile { return }
        catch { throw ConnectionError.storage }
    }
}

/// Model consent, endpoint and key share one Keychain item. It is impossible
/// to change just the endpoint and accidentally retain the old API key.
struct ModelCredential: Codable {
    let owner: String
    let profile: ModelProfile
    let key: String
}

protocol ModelVault {
    func load(_ role: ModelRole) throws -> ModelCredential?
    func store(_ credential: ModelCredential?, for role: ModelRole) throws
}

struct KeychainModels: ModelVault {
    var service = "com.hearthmail.ios.models"

    private func query(_ role: ModelRole) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
         kSecAttrAccount as String: role.rawValue, kSecAttrSynchronizable as String: false]
    }

    func load(_ role: ModelRole) throws -> ModelCredential? {
        var q = query(role)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var value: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &value)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = value as? Data,
              let record = try? JSONDecoder().decode(ModelCredential.self, from: data) else { throw ConnectionError.storage }
        return record
    }

    func store(_ credential: ModelCredential?, for role: ModelRole) throws {
        let q = query(role)
        guard let credential else {
            let status = SecItemDelete(q as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw ConnectionError.storage }
            return
        }
        let updates: [String: Any] = [
            kSecValueData as String: try JSONEncoder().encode(credential),
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        var status = SecItemUpdate(q as CFDictionary, updates as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(q.merging(updates) { _, new in new } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw ConnectionError.storage }
    }
}
