import Foundation
import XCTest
@testable import HearthMail

@MainActor
final class MultiGmailAndNavigationTests: XCTestCase {
    @MainActor
    private final class MultiAccountIdentity: GoogleAuthorizing {
        var available = true
        var nextSignInQueue: [GoogleAccount] = []
        var tokensByAccountID: [String: String] = [:]
        var signedOutAccounts: [String] = []
        var calendarDeclinedIDs: Set<String> = []
        var contactsDeclinedIDs: Set<String> = []

        func signIn(matching: GoogleAccount?) async throws -> GoogleAccount {
            if let matching { return matching }
            guard !nextSignInQueue.isEmpty else { throw ConnectionError.cancelled }
            let acc = nextSignInQueue.removeFirst()
            tokensByAccountID[acc.id] = "token-\(acc.id)"
            return acc
        }

        func accessToken(for account: GoogleAccount) async throws -> String {
            guard let token = tokensByAccountID[account.id] else { throw ConnectionError.expired }
            return token
        }

        func calendarToken(for account: GoogleAccount, requestAccess: Bool) async throws -> String {
            if calendarDeclinedIDs.contains(account.id) { throw ConnectionError.calendarPermission }
            return try await accessToken(for: account)
        }

        func contactsToken(for account: GoogleAccount) async throws -> String {
            if contactsDeclinedIDs.contains(account.id) { throw ConnectionError.permissions }
            return try await accessToken(for: account)
        }

        func signOut() {
            signedOutAccounts.append("ALL")
            tokensByAccountID.removeAll()
        }

        func signOut(account: GoogleAccount) {
            signedOutAccounts.append(account.id)
            tokensByAccountID.removeValue(forKey: account.id)
        }
    }

    private actor MultiAccountTransport: HTTPTransport {
        private(set) var sentAuthTokens: [String] = []
        private var calendar = CalendarFixture()

        func data(for request: URLRequest) async throws -> Data {
            guard let url = request.url else { throw ConnectionError.invalidResponse }
            let auth = request.value(forHTTPHeaderField: "Authorization") ?? ""
            let isSecond = auth == "Bearer token-work-sub"
            let path = url.path

            if url.host == "www.googleapis.com" && path.hasPrefix("/calendar/v3/") {
                return try calendar.data(for: request)
            }
            if url.host == "people.googleapis.com" && path.contains("/connections") {
                if isSecond {
                    return Data(#"{"connections":[{"names":[{"displayName":"Alex Rivera"}],"emailAddresses":[{"value":"alex@work.example.com"}]}]}"#.utf8)
                }
                return Data(#"{"connections":[{"names":[{"displayName":"Maya Lin"}],"emailAddresses":[{"value":"maya@personal.example.com"}]}]}"#.utf8)
            }
            if url.host == "people.googleapis.com" && path.contains("/otherContacts") {
                return Data(#"{"otherContacts":[]}"#.utf8)
            }
            if path.hasSuffix("/threads") {
                return isSecond
                    ? Data(#"{"threads":[{"id":"work1","historyId":"1"}]}"#.utf8)
                    : Data(#"{"threads":[{"id":"pers1","historyId":"1"}]}"#.utf8)
            }
            if path.hasSuffix("/threads/pers1") {
                return FixtureMail.thread(labels: ["INBOX", "UNREAD"], version: 1, body: "Personal update", subject: "Weekend dinner")
                    .replacingThreadID("abc", with: "pers1", timestampMs: "1797411600000")
            }
            if path.hasSuffix("/threads/work1") {
                return FixtureMail.thread(labels: ["INBOX", "UNREAD"], version: 1, body: "Quarterly roadmap", subject: "Q4 Review")
                    .replacingThreadID("abc", with: "work1", timestampMs: "1797415200000")
            }
            if path.hasSuffix("/messages/send") {
                sentAuthTokens.append(auth)
                return Data(#"{"id":"sent-work-1","threadId":"work1"}"#.utf8)
            }
            if path.hasSuffix("/batchModify") {
                return Data()
            }
            throw ConnectionError.invalidEndpoint
        }
    }

    func testMultiGmailSyncUnifiedInboxFilterSendPersistenceAndIndividualDisconnect() async throws {
        let identity = MultiAccountIdentity()
        let personal = GoogleAccount(id: "personal-sub", email: "me@personal.example.com", displayName: "Personal")
        let work = GoogleAccount(id: "work-sub", email: "me@work.example.com", displayName: "Work")
        identity.nextSignInQueue = [personal, work]

        let storage = FixtureStorage()
        let transport = MultiAccountTransport()
        let app = HearthAppStore()
        app.services = MailServices(
            auth: identity,
            storage: storage,
            vault: storage,
            transport: transport,
            sendTick: {},
            sleepBackoff: { _ in }
        )

        // One-click connect immediately enables Mail, Calendar, and Contacts for the first Gmail account.
        await app.connectGoogle(autoFinishSetup: true)
        await app.syncWorker?.value
        await app.calendarWorker?.value
        await app.contactsWorker?.value

        XCTAssertTrue(app.connected)
        XCTAssertEqual(app.connections.count, 1)
        XCTAssertEqual(app.connection?.requiresSetup, false)
        XCTAssertEqual(app.inboxThreads.map(\.id), ["pers1"])
        XCTAssertNotNil(app.calendarLink)
        XCTAssertEqual(app.syncedContacts.map(\.email), ["maya@personal.example.com"])

        // Add second Gmail account seamlessly without wiping the first.
        let added = await app.addGoogleAccount()
        XCTAssertTrue(added)
        await app.syncWorker?.value
        await app.calendarWorker?.value
        await app.contactsWorker?.value

        XCTAssertEqual(app.connections.count, 2)
        XCTAssertEqual(app.accounts.map(\.email), ["me@personal.example.com", "me@work.example.com"])
        // Unified inbox interleaves newest first (work1 has newer timestamp than pers1).
        XCTAssertEqual(app.inboxThreads.map(\.id), ["work1", "pers1"])
        XCTAssertEqual(Set(app.syncedContacts.map(\.email)), Set(["maya@personal.example.com", "alex@work.example.com"]))

        // Contacts autocomplete finds matches from BOTH connected Google accounts.
        let workMatches = app.contactSuggestions(matching: "alex")
        XCTAssertEqual(workMatches.first?.email, "alex@work.example.com")
        let personalMatches = app.contactSuggestions(matching: "maya")
        XCTAssertEqual(personalMatches.first?.email, "maya@personal.example.com")

        // Per-account filtering isolates each Gmail account.
        app.selectedAccountId = work.mailboxID
        XCTAssertEqual(app.inboxThreads.map(\.id), ["work1"])
        app.selectedAccountId = personal.mailboxID
        XCTAssertEqual(app.inboxThreads.map(\.id), ["pers1"])
        app.selectedAccountId = nil
        XCTAssertEqual(app.inboxThreads.count, 2)

        // Sending from the second Gmail account uses the second account's token.
        var draft = DraftMessage(
            accountId: work.mailboxID,
            to: "alex@work.example.com",
            subject: "Re: Q4 Review",
            plainBody: "Looks great."
        )
        draft.googleOwnerID = work.id
        let intent = try XCTUnwrap(UserInitiatedSend(draft: draft, userConfirmedSend: true))
        let sendTask = try XCTUnwrap(app.beginGmailSend(intent))
        let sendResult = await sendTask.value
        XCTAssertEqual(sendResult, .sent)
        let tokens = await transport.sentAuthTokens
        XCTAssertEqual(tokens, ["Bearer token-work-sub"])

        // Relaunch restores both connected accounts, their threads, and their synced contacts.
        let restored = HearthAppStore()
        restored.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        restored.restoreAccount()
        XCTAssertEqual(restored.connections.count, 2)
        XCTAssertEqual(restored.accounts.count, 2)
        XCTAssertEqual(Set(restored.syncedContacts.map(\.email)), Set(["maya@personal.example.com", "alex@work.example.com"]))
        await restored.syncWorker?.value
        await restored.calendarWorker?.value
        await restored.contactsWorker?.value

        // Disconnecting only the work account removes work data while preserving personal Gmail.
        XCTAssertTrue(restored.disconnectGoogle(accountID: work.id))
        XCTAssertEqual(restored.connections.count, 1)
        XCTAssertEqual(restored.connections.first?.account.id, personal.id)
        XCTAssertEqual(restored.inboxThreads.map(\.id), ["pers1"])
        XCTAssertEqual(restored.syncedContacts.map(\.email), ["maya@personal.example.com"])
        XCTAssertEqual(identity.signedOutAccounts, ["work-sub"])
    }

    func testDecliningCalendarOrContactsScopesNeverBlocksMailSync() async {
        let identity = MultiAccountIdentity()
        let personal = GoogleAccount(id: "personal-sub", email: "me@personal.example.com")
        identity.nextSignInQueue = [personal]
        identity.calendarDeclinedIDs = [personal.id]
        identity.contactsDeclinedIDs = [personal.id]

        let storage = FixtureStorage()
        let transport = MultiAccountTransport()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)

        await app.connectGoogle(autoFinishSetup: true)
        await app.syncWorker?.value
        await app.calendarWorker?.value
        await app.contactsWorker?.value

        XCTAssertEqual(app.inboxThreads.map(\.id), ["pers1"])
        XCTAssertNil(app.connection?.problem)
        XCTAssertEqual(app.connection?.calendarProblem, .calendarPermission)
        XCTAssertTrue(app.syncedContacts.isEmpty)
    }

    func testConversationNeighborNavigationFollowsFilteredInboxOrder() {
        let app = HearthAppStore()
        let list = app.filteredInboxThreads
        XCTAssertGreaterThanOrEqual(list.count, 3)

        let first = list[0]
        let second = list[1]
        let third = list[2]

        let firstNeighbors = app.neighborThreads(for: first.id)
        XCTAssertNil(firstNeighbors.previous)
        XCTAssertEqual(firstNeighbors.next?.id, second.id)

        let secondNeighbors = app.neighborThreads(for: second.id)
        XCTAssertEqual(secondNeighbors.previous?.id, first.id)
        XCTAssertEqual(secondNeighbors.next?.id, third.id)
    }

    func testContactSuggestionsExcludeAlreadyEnteredRecipients() {
        let app = HearthAppStore()
        app.syncedContacts = [
            SyncedContact(name: "Maya Lin", email: "maya@example.com", accountID: "acct-1"),
            SyncedContact(name: "Maya Chen", email: "mayachen@example.com", accountID: "acct-1")
        ]

        let initial = app.contactSuggestions(matching: "maya")
        XCTAssertEqual(Set(initial.map(\.email)), Set(["maya@example.com", "mayachen@example.com"]))

        let afterFirst = app.contactSuggestions(matching: "maya@example.com, maya")
        XCTAssertEqual(afterFirst.map(\.email), ["mayachen@example.com"])
    }

    func testLocalCalendarEventEditAndDelete() throws {
        let app = HearthAppStore()
        let start = app.suggestedEventStart
        let addError = app.addEvent(
            title: "Design Critique",
            startDate: start,
            durationMinutes: 30,
            location: "Studio A",
            calendarName: "Personal"
        )
        XCTAssertNil(addError)
        let eventID = try XCTUnwrap(app.selectedEventId)

        let editError = app.updateLocalEvent(
            id: eventID,
            title: "Design Critique · Final",
            startDate: start,
            durationMinutes: 45,
            location: "Studio B",
            calendarName: "Studio"
        )
        XCTAssertNil(editError)
        let updated = try XCTUnwrap(app.event(byId: eventID))
        XCTAssertEqual(updated.title, "Design Critique · Final")
        XCTAssertEqual(updated.durationMinutes, 45)
        XCTAssertEqual(updated.location, "Studio B")
        XCTAssertEqual(updated.calendarName, "Studio")

        app.deleteLocalEvent(id: eventID)
        XCTAssertNil(app.event(byId: eventID))
        XCTAssertNil(app.selectedEventId)
    }

    func testCalendarShortMonthFormatterUsesCachedFormat() {
        let formatted = CalendarDateFormatters.formatShortMonthYear(
            SampleData.referenceToday,
            calendar: SampleData.referenceCalendar
        )
        XCTAssertFalse(formatted.isEmpty)
        XCTAssertLessThanOrEqual(formatted.count, 10)
    }
}

private extension Data {
    func replacingThreadID(_ old: String, with new: String, timestampMs: String) -> Data {
        guard var text = String(data: self, encoding: .utf8) else { return self }
        text = text.replacingOccurrences(of: "\"id\":\"\(old)\"", with: "\"id\":\"\(new)\"")
        text = text.replacingOccurrences(of: "\"1797411600000\"", with: "\"\(timestampMs)\"")
        return Data(text.utf8)
    }
}
