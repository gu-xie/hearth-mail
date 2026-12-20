import XCTest
@testable import HearthMail

@MainActor
final class ConnectedMailboxTests: XCTestCase {
    func testCancelledPermissionAndSetupBoundary() async throws {
        let f = ConnectionFixture()
        let app = f.store()
        let sample = app.threads
        for failure in [ConnectionError.cancelled, .permissions, .unconfigured] {
            f.identity.failure = failure
            await app.connectGoogle()
            XCTAssertEqual(app.signInIssue, failure)
            XCTAssertFalse(app.connected)
            XCTAssertEqual(sample, app.threads)
            XCTAssertNil(f.storage.mailbox)
        }
        f.identity.failure = nil
        await app.connectGoogle()
        XCTAssertEqual(app.accounts, [f.identity.user.mailbox])
        XCTAssertTrue(app.threads.isEmpty && app.calendarEvents.isEmpty)
        app.resetDemo()
        XCTAssertNil(app.simulateIncomingMail())
        XCTAssertNil(app.simulateNextDayAutoSweep())
        XCTAssertTrue(app.threads.isEmpty)
        let restored = f.store()
        restored.restoreAccount()
        restored.refreshMailbox()
        await restored.syncWorker?.value
        let before = await f.transport.requests
        XCTAssertTrue(before.isEmpty)
        XCTAssertEqual(restored.profile(.decision).provider, .onDevice)
        XCTAssertEqual(restored.profile(.drafting).provider, .off)
        XCTAssertTrue(restored.finishSetup())
        await restored.syncWorker?.value
        let thread = try XCTUnwrap(restored.inboxThreads.first)
        XCTAssertEqual(thread.messages.map(\.id), ["previous", "current"])
        XCTAssertEqual(thread.messages.last?.body, "Your order total is $24.")
        XCTAssertEqual(thread.preview, "Shop & ship")
        XCTAssertEqual(thread.senderEmail, "shop@example.com")
        XCTAssertEqual(thread.category, .receipts)
        XCTAssertTrue(thread.isUnread)
        let requests = await f.transport.requests.filter { $0.url?.host == "gmail.googleapis.com" }
        XCTAssertEqual(requests.count, 2)
        XCTAssertTrue(requests.allSatisfy { $0.url?.host == "gmail.googleapis.com" && $0.httpMethod == "GET" })
        XCTAssertTrue(requests.first?.url?.query?.contains("labelIds=INBOX") == true)
        await restored.refreshAndWait()
        let all = await f.transport.requests.filter { $0.url?.host == "gmail.googleapis.com" }
        XCTAssertEqual(all.count, 3, "No full fetch for an unchanged history ID")
    }

    func testMailChangesBoundToExactMessagesAndOldUndoDoesNotTouchANewReply() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        app.markRead(threadId: "abc", isRead: true)
        app.markRead(threadId: "abc", isRead: true)
        app.toggleStar(threadId: "abc")
        app.archive(threadIds: ["abc", "abc"])
        XCTAssertTrue(app.inboxThreads.isEmpty)
        await app.syncWorker?.value
        let labels = await f.transport.labels
        XCTAssertEqual(labels, ["STARRED"])
        XCTAssertTrue(app.connection?.pending.isEmpty == true)
        await f.transport.replyArrived()
        await app.refreshAndWait()
        XCTAssertEqual(app.inboxThreads.first?.messages.last?.id, "new")
        app.performToastUndo()
        await app.syncWorker?.value
        let restored = await f.transport.labels
        XCTAssertEqual(restored, ["INBOX", "STARRED"])
        let writes = await f.transport.requests.filter { $0.httpMethod == "POST" }
        XCTAssertEqual(writes.count, 4)
        for write in writes {
            XCTAssertEqual(write.url?.path, "/gmail/v1/users/me/messages/batchModify")
            let body = try JSONDecoder().decode([String: [String]].self, from: XCTUnwrap(write.httpBody))
            XCTAssertEqual(body["ids"], ["current"])
            XCTAssertEqual((body["addLabelIds"] ?? []).count + (body["removeLabelIds"] ?? []).count, 1)
        }
    }

    func testAcknowledgementLossRelaunchAndWrongIdentity() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        await f.transport.setFault(.droppedAcknowledgement)
        app.toggleStar(threadId: "abc")
        await app.syncWorker?.value
        XCTAssertEqual(app.connection?.problem, .offline)
        XCTAssertEqual(f.storage.mailbox?.pending.count, 1)
        let identity = f.identity.user
        f.identity.user = GoogleAccount(id: "second", email: "other@example.com")
        let relaunched = f.store()
        relaunched.restoreAccount()
        await relaunched.syncWorker?.value
        XCTAssertEqual(relaunched.connection?.problem, .wrongAccount)
        await relaunched.connectGoogle()
        XCTAssertEqual(relaunched.signInIssue, .wrongAccount)
        let interrupted = await f.transport.requests.filter { $0.url?.host == "gmail.googleapis.com" }.count
        XCTAssertEqual(interrupted, 3)
        f.identity.user = identity
        await f.transport.setFault(.clean)
        await relaunched.connectGoogle()
        await relaunched.syncWorker?.value
        XCTAssertTrue(relaunched.connection?.pending.isEmpty == true)
        XCTAssertTrue(relaunched.inboxThreads.first?.isStarred == true)
        XCTAssertNil(relaunched.connection?.problem)
    }

    func testRefreshRaceAndLateReplyAfterDisconnect() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        await f.transport.pause("/threads")
        app.refreshMailbox()
        await f.transport.waitForPause()
        app.archive(threadIds: ["abc"])
        await f.transport.resume()
        await app.syncWorker?.value
        XCTAssertTrue(app.inboxThreads.isEmpty)
        XCTAssertTrue(app.connection?.pending.isEmpty == true)
        await f.transport.pause("/threads")
        app.refreshMailbox()
        await f.transport.waitForPause()
        let task = app.syncWorker
        XCTAssertTrue(app.disconnectGoogle())
        await f.transport.resume()
        await task?.value
        XCTAssertTrue(app.threads.allSatisfy { $0.gmail == nil })
        XCTAssertTrue(f.identity.signedOut)
        XCTAssertNil(f.storage.mailbox)
        XCTAssertNil(app.connection)
    }

    func testWriteFailureDoesNotTransmitOrFalselySave() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        f.storage.unavailable = true
        app.archive(threadIds: ["abc"])
        XCTAssertEqual(app.inboxThreads.count, 1)
        XCTAssertTrue(app.history.isEmpty)
        XCTAssertEqual(app.connection?.problem, .storage)
        XCTAssertFalse(app.saveDraft(DraftMessage(accountId: "google", plainBody: "An edit")))
        XCTAssertTrue(app.drafts.isEmpty)
        let blocked = f.store()
        blocked.restoreAccount()
        XCTAssertTrue(blocked.storageBlocked)
        await blocked.connectGoogle()
        XCTAssertFalse(blocked.connected)
        let count = await f.transport.requests.filter { $0.url?.host == "gmail.googleapis.com" }.count
        XCTAssertEqual(count, 2)
    }

    func testLocalDraftAndSnoozePersistNoDemoSendOrSampleContamination() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let draft = DraftMessage(accountId: "google", to: "fiction@example.com", subject: "Follow up",
                                 plainBody: "Call at ten?", htmlBody: "<b>Call at ten?</b>")
        XCTAssertFalse(app.send(try XCTUnwrap(UserInitiatedSend(draft: draft, userConfirmedSend: true))))
        XCTAssertFalse(app.scheduleDraft(draft, for: "tomorrow"))
        XCTAssertFalse(app.saveDraft(DraftMessage(accountId: "studio")))
        XCTAssertTrue(app.saveDraft(draft))
        let wake = Date().addingTimeInterval(7200)
        app.snooze(threadId: "abc", until: "Later", wakeAt: wake)
        let relaunched = f.store()
        relaunched.restoreAccount()
        await relaunched.syncWorker?.value
        XCTAssertTrue(relaunched.inboxThreads.isEmpty)
        XCTAssertEqual(relaunched.drafts.first?.htmlBody, draft.htmlBody)
        relaunched.restoreDueSnoozes(at: wake)
        XCTAssertEqual(relaunched.inboxThreads.count, 1)
        let writes = await f.transport.requests.filter { $0.httpMethod != "GET" }
        XCTAssertTrue(writes.isEmpty)
        XCTAssertTrue(relaunched.disconnectGoogle())
        XCTAssertTrue(relaunched.drafts.isEmpty)
    }

    func testProtectedFileRoundTripAndCorruptFileIsNeverReplaced() throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        let file = dir.appending(path: "mailbox.json")
        let cache = ProtectedMailbox(directory: dir)
        defer { try? cache.remove() }
        XCTAssertNil(try cache.read())
        var state = MailboxSnapshot(account: FixtureIdentity().user)
        state.pending = [GmailChange(.starred, add: true, ids: ["example"])]
        try cache.save(state)
        XCTAssertEqual(try cache.read()?.pending, state.pending)
        XCTAssertTrue(ProtectedMailbox.writeOptions.contains([.atomic, .completeFileProtection]))
        #if !targetEnvironment(simulator)
        // Simulator files live on the host filesystem without iOS Data Protection classes.
        let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
        let protection = attributes[.protectionKey] as? FileProtectionType
            ?? (attributes[.protectionKey] as? String).map { FileProtectionType(rawValue: $0) }
        XCTAssertEqual(protection, .complete)
        #endif
        XCTAssertEqual(try dir.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        try Data("bad".utf8).write(to: file)
        XCTAssertThrowsError(try cache.read())
        try cache.remove()
        XCTAssertNil(try cache.read())
    }

    func testSeededLabelFaultsConvergeAcrossRestarts() async throws {
        let fixture = ConnectionFixture()
        var app = await fixture.ready()
        var seed: UInt64 = 149
        for index in 0..<150 {
            seed = seed &* 6364136223846793005 &+ 1
            let fault = (seed >> 32) % 6
            await fixture.transport.setFault(fault == 0 ? .offline : fault == 1 ? .droppedAcknowledgement : .clean)
            let before = try XCTUnwrap(app.threads.first)
            switch (seed >> 48) % 6 {
            case 0: app.markRead(threadId: "abc", isRead: before.isUnread)
            case 1: app.toggleStar(threadId: "abc")
            case 2: app.archive(threadIds: ["abc"])
            case 3: app.restoreToInbox(threadId: "abc")
            case 4: app.refreshMailbox()
            default:
                app = fixture.store()
                app.restoreAccount()
            }
            await app.syncWorker?.value
            await app.calendarWorker?.value
            await app.contactsWorker?.value
            let thread = try XCTUnwrap(app.threads.first)
            let snapshot = try XCTUnwrap(fixture.storage.mailbox)
            XCTAssertEqual(snapshot.account, fixture.identity.user)
            XCTAssertEqual(snapshot.pending, app.connection?.pending)
            XCTAssertEqual(snapshot.threads, app.threads)
            var projected = await fixture.transport.labels
            for op in snapshot.pending {
                XCTAssertEqual(op.ids, ["current"])
                if op.add { projected.insert(op.label.rawValue) } else { projected.remove(op.label.rawValue) }
            }
            XCTAssertEqual(thread.isStarred, projected.contains("STARRED"), "step \(index)")
            XCTAssertEqual(thread.isUnread, projected.contains("UNREAD"), "step \(index)")
            XCTAssertEqual(thread.isInInbox, projected.contains("INBOX"), "step \(index)")
        }
        await fixture.transport.setFault(.clean)
        await app.refreshAndWait()
        XCTAssertEqual(app.connection?.pending, [])
    }

    func testPermanentQueueFailureDoesNotDeadlockLaterEditsOrRefreshAcrossRelaunch() async throws {
        actor QueueTransport: HTTPTransport {
            var appliedIDs: [String] = []
            var listCount = 0
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/batchModify") {
                    let body = try JSONDecoder().decode([String: [String]].self, from: request.httpBody ?? Data())
                    let ids = body["ids"] ?? []
                    if ids.contains("deleted-msg") { throw ConnectionError.missing }
                    appliedIDs.append(contentsOf: ids)
                    return Data()
                }
                if url.path.hasSuffix("/threads") {
                    listCount += 1
                    return Data(#"{"threads":[{"id":"t2","historyId":"1"}]}"#.utf8)
                }
                if url.path.hasSuffix("/threads/t2") {
                    let msg: [String: Any] = [
                        "id": "m2", "labelIds": ["INBOX", "UNREAD"], "internalDate": "1797411600000", "snippet": "Hi",
                        "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "Maya <maya@example.com>"], ["name": "Subject", "value": "Follow up"]], "body": ["data": FixtureMail.encoded("Hello there.")]]
                    ]
                    return try JSONSerialization.data(withJSONObject: ["id": "t2", "historyId": "1", "messages": [msg]])
                }
                throw ConnectionError.invalidEndpoint
            }
        }
        let transport = QueueTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        app.services.sendTick = {}
        app.services.sleepBackoff = { _ in }
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        // Queue a permanently dead op ahead of a healthy op on another thread.
        XCTAssertTrue(app.enqueue(GmailChange(.inbox, add: false, ids: ["deleted-msg"], threadID: "gone")))
        XCTAssertTrue(app.enqueue(GmailChange(.starred, add: true, ids: ["m2"], threadID: "t2")))
        app.refreshMailbox()
        await app.syncWorker?.value

        let applied = await transport.appliedIDs
        XCTAssertEqual(applied, ["m2"])
        XCTAssertTrue(app.connection?.pending.isEmpty == true)
        XCTAssertEqual(app.connection?.quarantined.count, 1)
        XCTAssertEqual(app.connection?.quarantined.first?.change.ids, ["deleted-msg"])
        XCTAssertNotNil(app.connection?.syncNotice)
        XCTAssertNil(app.connection?.problem)

        let relaunched = HearthAppStore()
        relaunched.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        relaunched.services.sleepBackoff = { _ in }
        relaunched.restoreAccount()
        await relaunched.syncWorker?.value
        XCTAssertTrue(relaunched.connection?.pending.isEmpty == true)
        XCTAssertEqual(relaunched.connection?.quarantined.count, 1)
        let lists = await transport.listCount
        XCTAssertGreaterThanOrEqual(lists, 2)
    }

    func testPartialBatchModifySkipsOnlyMissingMessageID() async throws {
        actor PartialTransport: HTTPTransport {
            var applied: [String] = []
            func data(for request: URLRequest) async throws -> Data {
                let body = try JSONDecoder().decode([String: [String]].self, from: request.httpBody ?? Data())
                let ids = body["ids"] ?? []
                if ids.contains("gone") { throw ConnectionError.missing }
                applied.append(contentsOf: ids)
                return Data()
            }
        }
        let transport = PartialTransport()
        let client = GmailClient(transport: transport)
        let missing = try await client.apply(GmailChange(.inbox, add: false, ids: ["keep", "gone"]), token: "synthetic")
        XCTAssertEqual(missing, ["gone"])
        let applied = await transport.applied
        XCTAssertEqual(applied, ["keep"])
    }

    func testSnoozedThreadAndManualCategorySurvivePageEvictionAndReload() async throws {
        actor PagingTransport: HTTPTransport {
            var mode = 0
            func setMode(_ value: Int) { mode = value }
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/threads") {
                    if mode == 0 {
                        return Data(#"{"threads":[{"id":"t1","historyId":"1"},{"id":"t2","historyId":"1"}]}"#.utf8)
                    } else if mode == 1 {
                        return Data(#"{"threads":[{"id":"t3","historyId":"1"}]}"#.utf8)
                    } else {
                        return Data(#"{"threads":[{"id":"t2","historyId":"2"}]}"#.utf8)
                    }
                }
                let id = url.lastPathComponent
                let msg: [String: Any] = [
                    "id": "m-\(id)", "labelIds": ["INBOX", "UNREAD"], "internalDate": "1797411600000", "snippet": "Text \(id)",
                    "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "Sender <sender@example.com>"], ["name": "Subject", "value": "Topic \(id)"]], "body": ["data": FixtureMail.encoded("Hello \(id).")]]
                ]
                return try JSONSerialization.data(withJSONObject: ["id": id, "historyId": mode == 2 ? "2" : "1", "messages": [msg]])
            }
        }
        let transport = PagingTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        XCTAssertEqual(Set(app.inboxThreads.map(\.id)), ["t1", "t2"])

        let wake = Date().addingTimeInterval(3600)
        app.snooze(threadId: "t1", until: "Later", wakeAt: wake)
        app.reclassify(threadId: "t2", to: .forums, needsReply: true)

        // Evict t1 & t2 from the visible inbox page.
        await transport.setMode(1)
        await app.refreshAndWait()
        XCTAssertEqual(app.inboxThreads.map(\.id), ["t3"])
        XCTAssertEqual(app.threads(in: .snoozed).map(\.id), ["t1"], "Snoozed thread must survive page eviction")

        // Reload t2 after eviction: manual category and reply override must be restored.
        await transport.setMode(2)
        await app.refreshAndWait()
        let reloaded = try XCTUnwrap(app.thread(byId: "t2"))
        XCTAssertEqual(reloaded.category, .forums)
        XCTAssertTrue(reloaded.needsReply)
        XCTAssertTrue(reloaded.gmail?.manuallySorted == true)
    }

    func testCursorPaginationFollowsNextPageTokenAndGuardsCycles() async throws {
        actor CursorTransport: HTTPTransport {
            var seenTokens: [String?] = []
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/threads") {
                    let token = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "pageToken" }?.value
                    seenTokens.append(token)
                    if token == nil {
                        return Data(#"{"threads":[{"id":"t1","historyId":"1"}],"nextPageToken":"page2"}"#.utf8)
                    } else if token == "page2" {
                        return Data(#"{"threads":[{"id":"t2","historyId":"1"}],"nextPageToken":"page2"}"#.utf8)
                    }
                    return Data(#"{"resultSizeEstimate":0}"#.utf8)
                }
                let id = url.lastPathComponent
                let msg: [String: Any] = [
                    "id": "m-\(id)", "labelIds": ["INBOX"], "internalDate": "1797411600000", "snippet": "S \(id)",
                    "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "A <a@example.com>"], ["name": "Subject", "value": "Sub \(id)"]], "body": ["data": FixtureMail.encoded("Body \(id).")]]
                ]
                return try JSONSerialization.data(withJSONObject: ["id": id, "historyId": "1", "messages": [msg]])
            }
        }
        let transport = CursorTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        XCTAssertEqual(app.inboxThreads.map(\.id), ["t1"])
        XCTAssertTrue(app.connection?.hasMore == true)

        app.refreshMailbox(loadMore: true)
        await app.syncWorker?.value
        XCTAssertEqual(app.inboxThreads.map(\.id), ["t1", "t2"])
        XCTAssertFalse(app.connection?.hasMore == true, "Cyclic pageToken must terminate paging")
        let tokens = await transport.seenTokens
        XCTAssertEqual(tokens, [nil, "page2"])
    }

    func testHTMLEntityDecodingLargeSVGStrippingCharsetAndStubFallback() throws {
        let hugeSVG = "<svg>" + String(repeating: "x", count: 5_000) + "</svg>"
        let html = "<!-- hidden preheader -->\(hugeSVG)<noscript>Enable JS</noscript><p>Don&#8217;t miss out &mdash; &ldquo;great&rdquo; news&#x2019;s here &amp; ready&nbsp;now.</p>"
        let rendered = GmailThread.plainHTML(html)
        XCTAssertFalse(rendered.contains("<svg"))
        XCTAssertFalse(rendered.contains("Enable JS"))
        XCTAssertFalse(rendered.contains("hidden preheader"))
        XCTAssertTrue(rendered.contains("Don’t miss out — “great” news’s here & ready now."))

        // Stub text/plain falls back to richer text/html, attachments stay metadata-only,
        // and messages sort stably by internalDate.
        let older: [String: Any] = [
            "id": "m1", "labelIds": ["INBOX"], "internalDate": "1797410000000", "snippet": "First",
            "payload": [
                "mimeType": "multipart/mixed",
                "headers": [
                    ["name": "From", "value": "Maya <maya@example.com>"],
                    ["name": "To", "value": "reader@example.com"],
                    ["name": "Cc", "value": "Nora <nora@example.com>"],
                    ["name": "Subject", "value": "Trail"]
                ],
                "parts": [
                    ["partId": "1", "mimeType": "text/plain", "body": ["data": FixtureMail.encoded("View this email in your browser.")]],
                    ["partId": "2", "mimeType": "text/html", "body": ["data": FixtureMail.encoded("<p>Full newsletter body with schedule details for Saturday morning.</p>")]],
                    ["partId": "3", "mimeType": "application/pdf", "filename": "route.pdf", "body": ["attachmentId": "att-1", "size": 4096]]
                ]
            ]
        ]
        let newer: [String: Any] = [
            "id": "m2", "labelIds": ["INBOX", "UNREAD"], "internalDate": "1797412000000", "snippet": "Second",
            "payload": [
                "mimeType": "text/plain",
                "headers": [
                    ["name": "From", "value": "You <reader@example.com>"],
                    ["name": "To", "value": "maya@example.com"],
                    ["name": "Subject", "value": "Trail"],
                    ["name": "Content-Type", "value": "text/plain; charset=windows-1252"]
                ],
                "body": ["data": Data([0x49, 0x74, 0x92, 0x73, 0x20, 0x6f, 0x6e]).base64EncodedString()]
            ]
        ]
        let data = try JSONSerialization.data(withJSONObject: ["id": "t-html", "historyId": "1", "messages": [newer, older]])
        let decoded = try JSONDecoder().decode(GmailThread.self, from: data)
        let thread = try XCTUnwrap(decoded.mail(now: Date(timeIntervalSince1970: 1797413000)))
        XCTAssertEqual(thread.messages.map(\.id), ["m1", "m2"], "Must sort chronologically by internalDate")
        XCTAssertTrue(thread.messages[0].body.contains("Full newsletter body"))
        XCTAssertEqual(thread.messages[0].ccRecipients, ["nora@example.com"])
        XCTAssertEqual(thread.messages[0].attachments.map(\.filename), ["route.pdf"])
        XCTAssertEqual(thread.messages[0].attachments.first?.isRemote, true)
        XCTAssertEqual(thread.messages[1].body, "It’s on")
    }

    func testRetryAfterParsingAndDisconnectRestoresSamplePreferences() async throws {
        XCTAssertEqual(PrivateHTTP.parseRetryAfter("12"), 12)
        XCTAssertEqual(PrivateHTTP.parseRetryAfter("999"), 300)
        XCTAssertEqual(PrivateHTTP.parseRetryAfter("0"), 1)
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let future = DateFormatter()
        future.locale = Locale(identifier: "en_US_POSIX")
        future.timeZone = TimeZone(secondsFromGMT: 0)
        future.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        let header = future.string(from: now.addingTimeInterval(25))
        XCTAssertEqual(PrivateHTTP.parseRetryAfter(header, now: now), 25)

        let f = ConnectionFixture()
        let app = f.store()
        app.settings.automaticSorting = false
        await app.connectGoogle()
        XCTAssertTrue(app.settings.automaticSorting, "Default connected decision model is on-device")
        UserDefaults.standard.set(true, forKey: "choseMailboxV1")
        XCTAssertTrue(app.disconnectGoogle())
        XCTAssertFalse(app.settings.automaticSorting, "Disconnect must restore prior sample automaticSorting preference")
        XCTAssertFalse(UserDefaults.standard.bool(forKey: "choseMailboxV1"))
    }

    func testInboxRefreshProgressesIndependentlyOfDeferredWriteAndReplaysOptimisticState() async throws {
        actor DeferredWriteTransport: HTTPTransport {
            var failWrites = true
            func setFailWrites(_ value: Bool) { failWrites = value }
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/batchModify") {
                    if failWrites { throw ConnectionError.unavailable }
                    return Data()
                }
                if url.path.hasSuffix("/threads") {
                    return Data(#"{"threads":[{"id":"t1","historyId":"1"},{"id":"t2","historyId":"1"}]}"#.utf8)
                }
                let id = url.lastPathComponent
                let msg: [String: Any] = [
                    "id": "m-\(id)", "labelIds": ["INBOX", "UNREAD"], "internalDate": "1797411600000", "snippet": "S \(id)",
                    "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "A <a@example.com>"], ["name": "Subject", "value": "Sub \(id)"]], "body": ["data": FixtureMail.encoded("Body \(id).")]]
                ]
                return try JSONSerialization.data(withJSONObject: ["id": id, "historyId": "1", "messages": [msg]])
            }
        }
        let transport = DeferredWriteTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        app.services.sleepBackoff = { _ in }
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        app.archive(threadIds: ["t1"])
        await app.syncWorker?.value
        XCTAssertEqual(app.connection?.pending.count, 1)
        XCTAssertEqual(app.connection?.problem, .unavailable)

        // Refresh must still fetch fresh t2 while preserving t1's optimistic archived state.
        await app.refreshAndWait()
        XCTAssertEqual(app.inboxThreads.map(\.id), ["t2"])
        XCTAssertEqual(app.thread(byId: "t1")?.isArchived, true)
        XCTAssertEqual(app.connection?.pending.count, 1)
    }

    func testStrictFIFOOrderingForOverlappingBulkArchiveAndRestore() async throws {
        actor OverlapTransport: HTTPTransport {
            var failFirst = true
            var executed: [(ids: [String], add: [String], remove: [String])] = []
            func setFailFirst(_ value: Bool) { failFirst = value }
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/batchModify") {
                    if failFirst { throw ConnectionError.unavailable }
                    let body = try JSONDecoder().decode([String: [String]].self, from: request.httpBody ?? Data())
                    executed.append((ids: body["ids"] ?? [], add: body["addLabelIds"] ?? [], remove: body["removeLabelIds"] ?? []))
                    return Data()
                }
                return Data(#"{"resultSizeEstimate":0}"#.utf8)
            }
        }
        let transport = OverlapTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        app.services.sleepBackoff = { _ in }
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        // Legacy bulk archive op without threadID containing mA and mB fails transiently.
        XCTAssertTrue(app.enqueue(GmailChange(.inbox, add: false, ids: ["mA", "mB"], threadID: nil)))
        await app.syncWorker?.value
        // Later restore of mA overlaps the deferred bulk op and MUST run after it.
        XCTAssertTrue(app.enqueue(GmailChange(.inbox, add: true, ids: ["mA"], threadID: "tA")))
        await app.syncWorker?.value

        await transport.setFailFirst(false)
        app.refreshMailbox()
        await app.syncWorker?.value

        let log = await transport.executed
        XCTAssertEqual(log.count, 2)
        XCTAssertEqual(log[0].ids, ["mA", "mB"])
        XCTAssertEqual(log[0].remove, ["INBOX"])
        XCTAssertEqual(log[1].ids, ["mA"])
        XCTAssertEqual(log[1].add, ["INBOX"])
    }

    func testHTMLStreamingScannerPerformanceUTF8ClippingLiteralLTAndNBSP() {
        let unclosedStyles = String(repeating: "<style>", count: 4_000) + "Tail"
        let start = Date()
        let styleOut = GmailThread.plainHTML(unclosedStyles)
        XCTAssertLessThan(Date().timeIntervalSince(start), 0.25)
        XCTAssertFalse(styleOut.contains("Tail"))

        // Multibyte UTF-8 scalar straddling clip boundary is cleanly backed off.
        let prefix = Data(repeating: 0x61, count: 10)
        let euro = Data("€".utf8) // 3 bytes: E2 82 AC
        let combined = prefix + euro
        let clipped = GmailThread.clipUTF8Safe(combined, maxBytes: 12, isUTF8: true)
        XCTAssertEqual(clipped, prefix)
        XCTAssertEqual(String(decoding: clipped, as: UTF8.self), String(repeating: "a", count: 10))

        // Literal '<' comparisons stay intact and NBSP collapses to normal space.
        let math = GmailThread.plainHTML("<p>Check:\u{00A0}\u{00A0}x < 5 and y > 2</p>")
        XCTAssertEqual(math, "Check: x < 5 and y > 2")
    }

    func testQuarantineAccuracyGmail403RateLimitAnd400BatchFallback() async throws {
        let quota403 = Data(#"{"error":{"status":"RESOURCE_EXHAUSTED","errors":[{"reason":"rateLimitExceeded"}]}}"#.utf8)
        XCTAssertTrue(PrivateHTTP.isGmailRateLimitReason(PrivateHTTP.parseGmailForbiddenReason(from: quota403)))
        let perm403 = Data(#"{"error":{"status":"PERMISSION_DENIED","errors":[{"reason":"insufficientPermissions"}]}}"#.utf8)
        XCTAssertFalse(PrivateHTTP.isGmailRateLimitReason(PrivateHTTP.parseGmailForbiddenReason(from: perm403)))

        actor FaultyBatchTransport: HTTPTransport {
            var mode: ConnectionError?
            var applied: [String] = []
            func setMode(_ next: ConnectionError?) { mode = next }
            func data(for request: URLRequest) async throws -> Data {
                if request.url?.path.hasSuffix("/batchModify") == true {
                    let body = try JSONDecoder().decode([String: [String]].self, from: request.httpBody ?? Data())
                    let ids = body["ids"] ?? []
                    if let mode { throw mode }
                    if ids.contains("bad-400") { throw ConnectionError.rejectedMessage }
                    applied.append(contentsOf: ids)
                    return Data()
                }
                return Data(#"{"resultSizeEstimate":0}"#.utf8)
            }
        }
        let transport = FaultyBatchTransport()
        let client = GmailClient(transport: transport)
        let badIDs = try await client.apply(GmailChange(.inbox, add: false, ids: ["good", "bad-400"]), token: "synthetic")
        XCTAssertEqual(badIDs, ["bad-400"])
        let applied = await transport.applied
        XCTAssertEqual(applied, ["good"])

        // .invalidResponse is transient and MUST NOT quarantine the pending op.
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        await transport.setMode(.invalidResponse)
        XCTAssertTrue(app.enqueue(GmailChange(.starred, add: true, ids: ["m1"], threadID: "t1")))
        await app.syncWorker?.value
        XCTAssertEqual(app.connection?.pending.count, 1)
        XCTAssertTrue(app.connection?.quarantined.isEmpty == true)

        // .rejectedMessage (400) quarantines and syncNotice persists across relaunch.
        await transport.setMode(.rejectedMessage)
        app.refreshMailbox()
        await app.syncWorker?.value
        XCTAssertTrue(app.connection?.pending.isEmpty == true)
        XCTAssertEqual(app.connection?.quarantined.count, 1)
        XCTAssertEqual(app.connection?.syncNotice, "1 change couldn’t sync and was skipped")

        let relaunched = HearthAppStore()
        relaunched.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        relaunched.restoreAccount()
        XCTAssertEqual(relaunched.connection?.syncNotice, "1 change couldn’t sync and was skipped")
    }

    func testRetryAfterDeadline120SecondsHonoredWithout64sCap() async throws {
        actor LimitedTransport: HTTPTransport {
            var hits = 0
            func data(for request: URLRequest) async throws -> Data {
                hits += 1
                throw ConnectionError.limited
            }
            nonisolated func retryAfterSeconds(forHost host: String) -> TimeInterval? { 120 }
        }
        let transport = LimitedTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        XCTAssertEqual(app.connection?.problem, .limited)
        let deadline = try XCTUnwrap(app.connection?.retryAfterDeadline)
        XCTAssertGreaterThan(deadline.timeIntervalSinceNow, 100, "Must honor 120s Retry-After instead of clamping at 64s")
        let before = await transport.hits
        app.refreshMailbox()
        await app.syncWorker?.value
        let after = await transport.hits
        XCTAssertEqual(before, after, "Must not send requests before Retry-After deadline elapses")
    }

    func testTriageCleanupAndTargetMessageIDGuard() async throws {
        actor EvictTransport: HTTPTransport {
            var phase = 0
            func setPhase(_ value: Int) { phase = value }
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/threads") {
                    if phase == 1 { return Data(#"{"threads":[{"id":"other","historyId":"1"}]}"#.utf8) }
                    return Data(#"{"threads":[{"id":"t1","historyId":"\#(phase + 1)"}]}"#.utf8)
                }
                let id = url.lastPathComponent
                let msgID = (id == "t1" && phase == 2) ? "m1-new" : "m1"
                let msg: [String: Any] = [
                    "id": msgID, "labelIds": ["INBOX", "UNREAD"], "internalDate": "1797411600000", "snippet": "Text",
                    "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "A <a@example.com>"], ["name": "Subject", "value": "Sub"]], "body": ["data": FixtureMail.encoded("Hello.")]]
                ]
                return try JSONSerialization.data(withJSONObject: ["id": id, "historyId": "\(phase + 1)", "messages": [msg]])
            }
        }
        let transport = EvictTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        // Snooze + undo clears triage entry so eviction/reload does not resurrect snooze.
        app.snooze(threadId: "t1", until: "Later", wakeAt: Date().addingTimeInterval(3600))
        app.performToastUndo()
        await transport.setPhase(1)
        await app.refreshAndWait()
        XCTAssertNil(app.connection?.triage["t1"])

        // Set replyOverride on m1, evict, reload with m1-new: override must NOT apply to m1-new.
        await transport.setPhase(0)
        await app.refreshAndWait()
        app.reclassify(threadId: "t1", to: .primary, needsReply: false)
        await transport.setPhase(1)
        await app.refreshAndWait()
        await transport.setPhase(2)
        await app.refreshAndWait()
        XCTAssertNil(app.thread(byId: "t1")?.gmail?.replyOverride)
    }

    func testMultiTokenCursorCycleGuard() async throws {
        actor CycleTransport: HTTPTransport {
            var calls = 0
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/threads") {
                    calls += 1
                    let token = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "pageToken" }?.value
                    switch token {
                    case nil:
                        return Data(#"{"threads":[{"id":"t1","historyId":"1"}],"nextPageToken":"A"}"#.utf8)
                    case "A":
                        return Data(#"{"threads":[{"id":"t2","historyId":"1"}],"nextPageToken":"B"}"#.utf8)
                    default:
                        return Data(#"{"threads":[{"id":"t3","historyId":"1"}],"nextPageToken":"A"}"#.utf8)
                    }
                }
                let id = url.lastPathComponent
                let msg: [String: Any] = [
                    "id": "m-\(id)", "labelIds": ["INBOX"], "internalDate": "1797411600000", "snippet": "S",
                    "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "A <a@example.com>"], ["name": "Subject", "value": "Sub"]], "body": ["data": FixtureMail.encoded("Body")]]
                ]
                return try JSONSerialization.data(withJSONObject: ["id": id, "historyId": "1", "messages": [msg]])
            }
        }
        let transport = CycleTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        XCTAssertTrue(app.connection?.hasMore == true)

        app.refreshMailbox(loadMore: true)
        await app.syncWorker?.value
        XCTAssertTrue(app.connection?.hasMore == true)

        app.refreshMailbox(loadMore: true)
        await app.syncWorker?.value
        XCTAssertFalse(app.connection?.hasMore == true, "A -> B -> A cycle must stop pagination")
    }

    func testDisconnectResilienceOnPartialKeychainFailure() async throws {
        final class PartialVault: MailboxStorage, ModelVault {
            var mailbox: MailboxSnapshot?
            var items: [ModelRole: ModelCredential] = [:]
            var deletedRoles: [ModelRole] = []
            var removedStorage = false
            var failDecisionDelete = false
            func read() throws -> MailboxSnapshot? { mailbox }
            func save(_ mailbox: MailboxSnapshot) throws { self.mailbox = mailbox }
            func remove() throws { removedStorage = true; mailbox = nil }
            func load(_ role: ModelRole) throws -> ModelCredential? { items[role] }
            func store(_ credential: ModelCredential?, for role: ModelRole) throws {
                if credential == nil {
                    deletedRoles.append(role)
                    if failDecisionDelete && role == .decision { throw ConnectionError.storage }
                    items[role] = nil
                } else {
                    items[role] = credential
                }
            }
        }
        let vault = PartialVault()
        let identity = FixtureIdentity()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: vault, vault: vault, transport: FixtureTransport())
        await app.connectGoogle()
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo-decision")
        try app.configure(.drafting, profile: ConnectionFixture.model(.chat), key: "demo-draft")
        vault.deletedRoles.removeAll()
        vault.failDecisionDelete = true

        XCTAssertFalse(app.disconnectGoogle())
        XCTAssertEqual(app.connection?.problem, .storage)
        XCTAssertTrue(app.connection?.disconnectPending == true)
        XCTAssertEqual(Set(vault.deletedRoles), Set(ModelRole.allCases), "Must attempt deleting all roles")
        XCTAssertFalse(vault.removedStorage, "Must NOT remove mailbox storage until all credentials delete cleanly")
        XCTAssertNotNil(app.connection?.profiles[.decision], "Failed delete keeps remaining profile visible")
        XCTAssertNil(app.connection?.profiles[.drafting], "Succeeded delete clears profile")

        // Automatic refresh and enqueue remain blocked while disconnect is pending.
        app.refreshMailbox()
        XCTAssertNil(app.syncWorker)
        XCTAssertFalse(app.enqueue(GmailChange(.starred, add: true, ids: ["m1"], threadID: "t1")))

        // Retry disconnect after Keychain recovers: completes cleanly.
        vault.failDecisionDelete = false
        XCTAssertTrue(app.disconnectGoogle())
        XCTAssertTrue(vault.removedStorage)
        XCTAssertNil(app.connection)
    }

    func testMessageLevelReplayKeepsNewUnreadStarredMessageVisible() async throws {
        actor NewReplyTransport: HTTPTransport {
            var arrived = false
            func setArrived(_ value: Bool) { arrived = value }
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/batchModify") { throw ConnectionError.unavailable }
                if url.path.hasSuffix("/threads") {
                    return Data(#"{"threads":[{"id":"t1","historyId":"2"}]}"#.utf8)
                }
                let msgA: [String: Any] = [
                    "id": "mA", "labelIds": ["INBOX", "UNREAD", "STARRED"], "internalDate": "1797410000000", "snippet": "A",
                    "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "A <a@example.com>"], ["name": "Subject", "value": "S"]], "body": ["data": FixtureMail.encoded("First")]]
                ]
                var messages = [msgA]
                if arrived {
                    messages.append([
                        "id": "mB", "labelIds": ["INBOX", "UNREAD", "STARRED"], "internalDate": "1797412000000", "snippet": "B",
                        "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "A <a@example.com>"], ["name": "Subject", "value": "S"]], "body": ["data": FixtureMail.encoded("Second")]]
                    ])
                }
                return try JSONSerialization.data(withJSONObject: ["id": "t1", "historyId": arrived ? "2" : "1", "messages": messages])
            }
        }
        let transport = NewReplyTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        app.services.sleepBackoff = { _ in }
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        // Queue deferred archive, mark-read, and unstar specifically for message A.
        XCTAssertTrue(app.enqueue(GmailChange(.inbox, add: false, ids: ["mA"], threadID: "t1")))
        XCTAssertTrue(app.enqueue(GmailChange(.unread, add: false, ids: ["mA"], threadID: "t1")))
        XCTAssertTrue(app.enqueue(GmailChange(.starred, add: false, ids: ["mA"], threadID: "t1")))
        await app.syncWorker?.value

        // Message B arrives unread & starred in the same thread.
        await transport.setArrived(true)
        await app.refreshAndWait()
        let thread = try XCTUnwrap(app.thread(byId: "t1"))
        XCTAssertFalse(thread.isArchived, "Message B keeps thread in inbox")
        XCTAssertTrue(thread.isUnread, "Message B keeps thread unread")
        XCTAssertTrue(thread.isStarred, "Message B keeps thread starred")
        XCTAssertEqual(thread.gmail?.inboxIDs, ["mB"])
        XCTAssertEqual(thread.gmail?.unreadIDs, ["mB"])
        XCTAssertEqual(thread.gmail?.starredIDs, ["mB"])
    }

    func testRetryAfterDeadlinePersistsAcrossFreshStoreRelaunch() async throws {
        actor CooldownTransport: HTTPTransport {
            var hits = 0
            func data(for request: URLRequest) async throws -> Data {
                if request.url?.host == "gmail.googleapis.com" { hits += 1 }
                throw ConnectionError.limited
            }
            nonisolated func retryAfterSeconds(forHost host: String) -> TimeInterval? { 120 }
        }
        let transport = CooldownTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        let hitsAfterFirst = await transport.hits
        XCTAssertEqual(hitsAfterFirst, 1)

        // Fresh store relaunch must restore persisted retryAfterDeadline and block hits.
        let relaunched = HearthAppStore()
        relaunched.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        relaunched.restoreAccount()
        await relaunched.syncWorker?.value
        let hitsAfterRelaunch = await transport.hits
        XCTAssertEqual(hitsAfterRelaunch, 1, "Persisted cooldown must survive relaunch")
        XCTAssertEqual(relaunched.connection?.problem, .limited)
    }

    func testEvictedExternalClassificationPreservedAcrossReload() async throws {
        actor EvictClassTransport: HTTPTransport {
            var phase = 0
            func setPhase(_ value: Int) { phase = value }
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/threads") {
                    if phase == 1 { return Data(#"{"threads":[{"id":"other","historyId":"1"}]}"#.utf8) }
                    return Data(#"{"threads":[{"id":"t1","historyId":"\#(phase + 1)"}]}"#.utf8)
                }
                let id = url.lastPathComponent
                let msg: [String: Any] = [
                    "id": "m1", "labelIds": ["INBOX"], "internalDate": "1797411600000", "snippet": "Text",
                    "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "A <a@example.com>"], ["name": "Subject", "value": "Sub"]], "body": ["data": FixtureMail.encoded("Hello.")]]
                ]
                return try JSONSerialization.data(withJSONObject: ["id": id, "historyId": "\(phase + 1)", "messages": [msg]])
            }
        }
        let transport = EvictClassTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        await app.connectGoogle()
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        let modelRev = app.profile(.decision).revision

        // Simulate prior external classification on t1.
        let idx = try XCTUnwrap(app.threads.firstIndex { $0.id == "t1" })
        app.threads[idx].category = .shipping
        app.threads[idx].classificationReason = "Sorted by jev-latest"
        app.threads[idx].aiConfidence = 0.91
        app.threads[idx].isUncertain = false
        app.threads[idx].gmail?.classifiedBy = modelRev
        XCTAssertTrue(app.persistMailbox())

        // Evict and reload unchanged t1: external classification must be restored.
        await transport.setPhase(1)
        await app.refreshAndWait()
        await transport.setPhase(0)
        await app.refreshAndWait()
        let restored = try XCTUnwrap(app.thread(byId: "t1"))
        XCTAssertEqual(restored.category, .shipping)
        XCTAssertEqual(restored.classificationReason, "Sorted by jev-latest")
        XCTAssertEqual(restored.aiConfidence, 0.91)
    }

    func testSingleIDFinalChunkPermanentRejectionIn1001IDApply() async throws {
        actor ChunkTransport: HTTPTransport {
            var chunks: [[String]] = []
            func data(for request: URLRequest) async throws -> Data {
                let body = try JSONDecoder().decode([String: [String]].self, from: request.httpBody ?? Data())
                let ids = body["ids"] ?? []
                chunks.append(ids)
                if ids.count == 1 && ids[0] == "id-1000" {
                    throw ConnectionError.missing
                }
                return Data()
            }
        }
        let transport = ChunkTransport()
        let client = GmailClient(transport: transport)
        let allIDs = (0...1000).map { "id-\($0)" }
        let rejected = try await client.apply(GmailChange(.inbox, add: false, ids: allIDs), token: "synthetic")
        XCTAssertEqual(rejected, ["id-1000"], "Only the single missing final-chunk ID should be rejected")
        let seen = await transport.chunks
        XCTAssertEqual(seen.count, 2)
        XCTAssertEqual(seen[0].count, 1000)
        XCTAssertEqual(seen[1], ["id-1000"])
    }

    func testDuplicateOnlyContinuationPagesTerminateImmediately() async throws {
        actor DupCursorTransport: HTTPTransport {
            var calls = 0
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/threads") {
                    calls += 1
                    let token = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "pageToken" }?.value
                    let next = token == nil ? "tok1" : (token == "tok1" ? "tok2" : "tok3")
                    return Data(#"{"threads":[{"id":"t1","historyId":"1"}],"nextPageToken":"\#(next)"}"#.utf8)
                }
                let msg: [String: Any] = [
                    "id": "m1", "labelIds": ["INBOX"], "internalDate": "1797411600000", "snippet": "S",
                    "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "A <a@example.com>"], ["name": "Subject", "value": "Sub"]], "body": ["data": FixtureMail.encoded("Body")]]
                ]
                return try JSONSerialization.data(withJSONObject: ["id": "t1", "historyId": "1", "messages": [msg]])
            }
        }
        let transport = DupCursorTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        XCTAssertTrue(app.connection?.hasMore == true)

        app.refreshMailbox(loadMore: true)
        await app.syncWorker?.value
        XCTAssertFalse(app.connection?.hasMore == true, "Duplicate-only continuation page must terminate paging")
        let calls = await transport.calls
        XCTAssertEqual(calls, 2)
    }

    func testDisconnectPendingPersistsAcrossRelaunchAndBlocksSendAndRefresh() async throws {
        final class PartialKeychainVault: MailboxStorage, ModelVault {
            var mailbox: MailboxSnapshot?
            var items: [ModelRole: ModelCredential] = [:]
            var failDecisionDelete = false
            func read() throws -> MailboxSnapshot? { mailbox }
            func save(_ mailbox: MailboxSnapshot) throws { self.mailbox = mailbox }
            func remove() throws { mailbox = nil }
            func load(_ role: ModelRole) throws -> ModelCredential? { items[role] }
            func store(_ credential: ModelCredential?, for role: ModelRole) throws {
                if credential == nil {
                    if failDecisionDelete && role == .decision { throw ConnectionError.storage }
                    items[role] = nil
                } else {
                    items[role] = credential
                }
            }
        }
        let vault = PartialKeychainVault()
        let identity = FixtureIdentity()
        let transport = FixtureTransport()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: vault, vault: vault, transport: transport)
        app.services.sendTick = {}
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo-key")
        vault.failDecisionDelete = true

        XCTAssertFalse(app.disconnectGoogle())
        XCTAssertEqual(vault.mailbox?.disconnectPending, true)
        let hitsBeforeRelaunch = await transport.requests.count

        // Fresh store relaunch must stay halted with ZERO network requests and block send/refresh.
        let relaunched = HearthAppStore()
        relaunched.services = MailServices(auth: identity, storage: vault, vault: vault, transport: transport)
        relaunched.services.sendTick = {}
        relaunched.restoreAccount()
        await relaunched.syncWorker?.value
        XCTAssertTrue(relaunched.connection?.disconnectPending == true)
        XCTAssertEqual(relaunched.connection?.problem, .storage)
        relaunched.refreshMailbox()
        await relaunched.syncWorker?.value
        var draft = DraftMessage(accountId: "google", to: "test@example.com", subject: "Hi", plainBody: "Blocked")
        draft.googleOwnerID = identity.user.id
        XCTAssertNil(relaunched.beginGmailSend(try XCTUnwrap(UserInitiatedSend(draft: draft, userConfirmedSend: true))))
        let hitsAfterRelaunch = await transport.requests.count
        XCTAssertEqual(hitsAfterRelaunch, hitsBeforeRelaunch)

        // Retrying disconnect after Keychain recovers completes cleanly.
        vault.failDecisionDelete = false
        XCTAssertTrue(relaunched.disconnectGoogle())
        XCTAssertNil(relaunched.connection)
        XCTAssertNil(vault.mailbox)
    }

    func testMoveToInboxAfterDeferredArchiveReplayRestoresThread() async throws {
        actor ArchiveRestoreTransport: HTTPTransport {
            var failWrites = true
            var inInbox = true
            func setFailWrites(_ value: Bool) { failWrites = value }
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/batchModify") {
                    if failWrites { throw ConnectionError.unavailable }
                    let body = try JSONDecoder().decode([String: [String]].self, from: request.httpBody ?? Data())
                    if (body["removeLabelIds"] ?? []).contains("INBOX") { inInbox = false }
                    if (body["addLabelIds"] ?? []).contains("INBOX") { inInbox = true }
                    return Data()
                }
                if url.path.hasSuffix("/threads") {
                    return inInbox
                        ? Data(#"{"threads":[{"id":"t1","historyId":"1"}]}"#.utf8)
                        : Data(#"{"resultSizeEstimate":0}"#.utf8)
                }
                let msg: [String: Any] = [
                    "id": "m1", "labelIds": inInbox ? ["INBOX"] : [], "internalDate": "1797411600000", "snippet": "S",
                    "payload": ["mimeType": "text/plain", "headers": [["name": "From", "value": "A <a@example.com>"], ["name": "Subject", "value": "Sub"]], "body": ["data": FixtureMail.encoded("Body")]]
                ]
                return try JSONSerialization.data(withJSONObject: ["id": "t1", "historyId": "1", "messages": [msg]])
            }
        }
        let transport = ArchiveRestoreTransport()
        let identity = FixtureIdentity()
        let storage = FixtureStorage()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
        app.services.sleepBackoff = { _ in }
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        XCTAssertEqual(app.inboxThreads.map(\.id), ["t1"])

        // Archive while batchModify fails transiently.
        app.archive(threadIds: ["t1"])
        await app.syncWorker?.value
        XCTAssertEqual(app.thread(byId: "t1")?.isArchived, true)
        XCTAssertEqual(app.connection?.pending.count, 1)

        // Refresh succeeds (archive still pending): replay empties inboxIDs, preserves restorableIDs.
        await app.refreshAndWait()
        XCTAssertEqual(app.thread(byId: "t1")?.isArchived, true)
        XCTAssertEqual(app.thread(byId: "t1")?.gmail?.inboxIDs, [])
        XCTAssertEqual(app.thread(byId: "t1")?.gmail?.restorableIDs, ["m1"])

        // Move back to Inbox queues a non-empty add INBOX op and recovers cleanly.
        await transport.setFailWrites(false)
        app.restoreToInbox(threadId: "t1")
        await app.syncWorker?.value
        await app.refreshAndWait()
        let finalServer = await transport.inInbox
        XCTAssertTrue(finalServer)
        XCTAssertEqual(app.inboxThreads.map(\.id), ["t1"])
        XCTAssertEqual(app.thread(byId: "t1")?.isArchived, false)
        XCTAssertTrue(app.connection?.pending.isEmpty == true)
    }

    func testDisconnectGoogleStopsBeforeKeychainDeleteWhenPersistFails() async throws {
        final class GuardedVault: MailboxStorage, ModelVault {
            var mailbox: MailboxSnapshot?
            var items: [ModelRole: ModelCredential] = [:]
            var unavailable = false
            var deleteAttempts = 0
            func read() throws -> MailboxSnapshot? {
                guard !unavailable else { throw ConnectionError.storage }
                return mailbox
            }
            func save(_ mailbox: MailboxSnapshot) throws {
                guard !unavailable else { throw ConnectionError.storage }
                self.mailbox = mailbox
            }
            func remove() throws {
                guard !unavailable else { throw ConnectionError.storage }
                mailbox = nil
            }
            func load(_ role: ModelRole) throws -> ModelCredential? { items[role] }
            func store(_ credential: ModelCredential?, for role: ModelRole) throws {
                if credential == nil { deleteAttempts += 1 }
                items[role] = credential
            }
        }
        let vault = GuardedVault()
        let identity = FixtureIdentity()
        let transport = FixtureTransport()
        let app = HearthAppStore()
        app.services = MailServices(auth: identity, storage: vault, vault: vault, transport: transport)
        app.services.sendTick = {}
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "keep-me")
        vault.deleteAttempts = 0
        vault.unavailable = true

        XCTAssertFalse(app.disconnectGoogle())
        XCTAssertEqual(vault.deleteAttempts, 0, "Must NOT delete Keychain credentials before disconnectPending persists")
        XCTAssertNotNil(vault.items[.decision])
        XCTAssertTrue(app.connection?.disconnectPending == true)
        XCTAssertEqual(app.connection?.problem, .storage)
        // A second failed save (e.g. saveDraft) must NOT roll back disconnectPending.
        XCTAssertFalse(app.saveDraft(DraftMessage(accountId: "google", plainBody: "Unsaved")))
        XCTAssertTrue(app.connection?.disconnectPending == true)
        app.refreshMailbox()
        XCTAssertNil(app.syncWorker)
        var draft = DraftMessage(accountId: "google", to: "test@example.com", subject: "Hi", plainBody: "Blocked")
        draft.googleOwnerID = identity.user.id
        XCTAssertNil(app.beginGmailSend(try XCTUnwrap(UserInitiatedSend(draft: draft, userConfirmedSend: true))))

        // Once storage recovers, retrying disconnect completes cleanly.
        vault.unavailable = false
        XCTAssertTrue(app.disconnectGoogle())
        XCTAssertNil(app.connection)
        XCTAssertNil(vault.items[.decision])
        XCTAssertNil(vault.mailbox)
    }
}
