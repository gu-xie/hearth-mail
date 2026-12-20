import Foundation
@testable import HearthMail

@MainActor
final class FixtureIdentity: GoogleAuthorizing {
    var available = true
    var user = GoogleAccount(id: "fictional-subject", email: "reader@example.com")
    var failure: ConnectionError?
    var signedOut = false
    func signIn(matching: GoogleAccount?) async throws -> GoogleAccount {
        if let failure { throw failure }
        return user
    }
    func accessToken(for account: GoogleAccount) async throws -> String {
        if let failure { throw failure }
        guard user.id == account.id else { throw ConnectionError.wrongAccount }
        return "synthetic"
    }
    var calendarRequests: [Bool] = []
    var calendarFailure: ConnectionError?
    func calendarToken(for account: GoogleAccount, requestAccess: Bool) async throws -> String {
        calendarRequests.append(requestAccess)
        if let calendarFailure { throw calendarFailure }
        return try await accessToken(for: account)
    }
    func signOut() { signedOut = true }
}

final class FixtureStorage: MailboxStorage, ModelVault {
    var mailbox: MailboxSnapshot?
    var items: [ModelRole: ModelCredential] = [:]
    var unavailable = false
    func read() throws -> MailboxSnapshot? {
        guard !unavailable else { throw ConnectionError.storage }
        return mailbox
    }
    func save(_ mailbox: MailboxSnapshot) throws {
        guard !unavailable else { throw ConnectionError.storage }
        self.mailbox = mailbox
    }
    func remove() throws { mailbox = nil }
    func load(_ role: ModelRole) throws -> ModelCredential? { items[role] }
    func store(_ credential: ModelCredential?, for role: ModelRole) throws { items[role] = credential }
}

enum FixtureMail {
    static func encoded(_ body: String) -> String {
        Data(body.utf8).base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func thread(labels: [String], version: Int = 1, body: String = "Your order total is $24.",
                       subject: String = "Your order receipt", additional: Bool = false) -> Data {
        var messages: [[String: Any]] = []
        func message(_ id: String, _ labels: [String], _ content: String) -> [String: Any] {
            let headers = [["name": "From", "value": "Test Shop <shop@example.com>"],
                           ["name": "Message-ID", "value": "<original@example.com>"],
                           ["name": "References", "value": "<earlier@example.com>"],
                           ["name": "Reply-To", "value": "Replies <reply@example.com>"],
                           ["name": "Subject", "value": subject], ["name": "To", "value": "reader@example.com"]]
            let parts: [[String: Any]] = [
                ["mimeType": "text/plain", "filename": "secret.txt", "body": ["data": encoded("ATTACHMENT")]],
                ["mimeType": "text/html", "body": ["data": encoded("<img src='https://example.com/tracker'>Fallback")]],
                ["mimeType": "multipart/alternative", "parts": [["mimeType": "text/plain", "body": ["data": encoded(content)]]]]
            ]
            return ["id": id, "labelIds": labels, "internalDate": "1797411600000", "snippet": "Shop &amp; ship",
                    "payload": ["mimeType": "multipart/mixed", "headers": headers, "parts": parts]]
        }
        messages.append(message("previous", ["SENT"], "Already filed"))
        messages.append(message("draft", ["DRAFT"], "Invisible draft"))
        messages.append(message("current", labels, body))
        if additional { messages.append(message("new", ["INBOX", "UNREAD"], "Another delivery")) }
        return try! JSONSerialization.data(withJSONObject: ["id": "abc", "historyId": String(version), "messages": messages])
    }

    static let decision = Data(#"{"answers":{"category":{"choice":"shipping","confidence":0.94}}}"#.utf8)
    static let suggestion = Data(#"{"choices":[{"message":{"content":"See you at ten."}}]}"#.utf8)
    static let chatDecision = Data(#"{"choices":[{"message":{"content":"{\"choice\":\"shipping\",\"confidence\":0.82}"}}]}"#.utf8)
}

/// A stateful emulator, including an acknowledgement lost after applying a
/// write. A continuation barrier makes late responses deterministic.
actor FixtureTransport: HTTPTransport {
    enum Fault { case clean, offline, droppedAcknowledgement }
    private(set) var requests: [URLRequest] = []
    private(set) var labels: Set<String> = ["UNREAD", "INBOX"]
    private(set) var version = 1
    private var additional = false
    var fault: Fault = .clean
    private var calendar = CalendarFixture()
    func calendarFault(_ fault: CalendarFixture.Fault) { calendar.fault = fault }
    var override: Data?
    private var pauseSuffix: String?
    private var suspended: CheckedContinuation<Void, Never>?
    private var observer: CheckedContinuation<Void, Never>?

    func respond(_ data: Data?) { override = data }
    func setFault(_ next: Fault) { fault = next }
    func replyArrived() { additional = true; version += 1 }
    func pause(_ suffix: String) { pauseSuffix = suffix }
    func waitForPause() async {
        if suspended != nil { return }
        await withCheckedContinuation { observer = $0 }
    }
    func resume() {
        suspended?.resume()
        suspended = nil
    }
    func data(for request: URLRequest) async throws -> Data {
        requests.append(request)
        guard let url = request.url else { throw ConnectionError.invalidResponse }
        if fault == .offline { throw ConnectionError.offline }
        let path = url.path
        let data: Data
        if let override {
            data = override
        } else if url.host == "www.googleapis.com" && path.hasPrefix("/calendar/v3/") {
            data = try calendar.data(for: request)
        } else if url.host == "people.googleapis.com" && path.contains("/connections") {
            data = Data(#"{"connections":[{"names":[{"displayName":"Maya Lin"}],"emailAddresses":[{"value":"maya@example.com"}]}]}"#.utf8)
        } else if url.host == "people.googleapis.com" && path.contains("/otherContacts") {
            data = Data(#"{"otherContacts":[]}"#.utf8)
        } else if path.hasSuffix("/threads") {
            data = labels.contains("INBOX") || additional
                ? Data("{\"threads\":[{\"id\":\"abc\",\"historyId\":\"\(version)\"}]}".utf8)
                : Data(#"{"resultSizeEstimate":0}"#.utf8)
        } else if path.hasSuffix("/threads/abc") {
            data = FixtureMail.thread(labels: Array(labels), version: version, additional: additional)
        } else if path.hasSuffix("/messages/send") {
            if fault == .droppedAcknowledgement { throw ConnectionError.offline }
            data = Data(#"{"id":"sent-message","threadId":"abc"}"#.utf8)
        } else if path.hasSuffix("/batchModify") {
            guard let body = request.httpBody,
                  let change = try JSONSerialization.jsonObject(with: body) as? [String: [String]],
                  change["ids"] == ["current"] else { throw ConnectionError.invalidResponse }
            labels.formUnion(change["addLabelIds"] ?? [])
            labels.subtract(change["removeLabelIds"] ?? [])
            version += 1
            if fault == .droppedAcknowledgement { throw ConnectionError.offline }
            data = Data()
        } else if path.hasSuffix("/systemone") {
            data = FixtureMail.decision
        } else if path.hasSuffix("/chat/completions") {
            data = FixtureMail.suggestion
        } else { throw ConnectionError.invalidEndpoint }
        if let pauseSuffix, path.hasSuffix(pauseSuffix) {
            self.pauseSuffix = nil
            await withCheckedContinuation { continuation in
                suspended = continuation
                observer?.resume()
                observer = nil
            }
        }
        return data
    }
}

@MainActor
struct ConnectionFixture {
    let identity = FixtureIdentity()
    let storage = FixtureStorage()
    let transport = FixtureTransport()
    func store() -> HearthAppStore {
        let store = HearthAppStore()
        store.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        store.services.sendTick = {}
        return store
    }

    func ready() async -> HearthAppStore {
        let app = store()
        await app.connectGoogle()
        app.finishSetup()
        await app.syncWorker?.value
        await app.calendarWorker?.value
        await app.contactsWorker?.value
        return app
    }

    static func model(_ provider: ModelProvider) -> ModelProfile {
        var config = ModelProfile(provider: provider)
        if provider.customURL {
            config.baseURL = "https://example.com/v1/"
            config.model = "example-model"
        }
        config.consent = true
        return config
    }
}
