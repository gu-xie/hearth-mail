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
        let requests = await f.transport.requests
        XCTAssertEqual(requests.count, 2)
        XCTAssertTrue(requests.allSatisfy { $0.url?.host == "gmail.googleapis.com" && $0.httpMethod == "GET" })
        XCTAssertTrue(requests.first?.url?.query?.contains("labelIds=INBOX") == true)
        await restored.refreshAndWait()
        let all = await f.transport.requests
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
        let interrupted = await f.transport.requests.count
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
        let count = await f.transport.requests.count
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
}
