import Foundation
import Security

/// One account and its queue are committed together. An interrupted write
/// cannot leave operations from a previous identity in another mailbox.
struct MailboxSnapshot: Codable {
    let account: GoogleAccount
    var threads: [MailThread] = []
    var pending: [GmailChange] = []
    var drafts: [DraftMessage] = []
    var history: [HistoryRecord] = []
    var calendar: [CalendarEvent] = []
    var rules = SampleData.defaultSweepRules
    var requiresSetup = true
    var lastSync: Date?
    var hasMore = false
    var limit = GmailClient.pageSize
    var sent: [DraftMessage]?
    var calendarLink: CalendarLink?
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
