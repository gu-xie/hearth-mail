import Foundation
import XCTest
@testable import HearthMail

@MainActor
private final class CancellingFixtureAuth: GoogleAuthorizing {
    var available = true
    var user = GoogleAccount(id: "fictional-subject", email: "reader@example.com")
    var cancelOnToken = false
    func signIn(matching: GoogleAccount?) async throws -> GoogleAccount { user }
    func accessToken(for account: GoogleAccount) async throws -> String {
        if cancelOnToken { throw CancellationError() }
        return "synthetic"
    }
    func calendarToken(for account: GoogleAccount, requestAccess: Bool) async throws -> String { "synthetic" }
    func signOut() {}
}

@MainActor
final class GmailSendTests: XCTestCase {
    private func reply(_ app: HearthAppStore) throws -> DraftMessage {
        app.startReply(to: "abc")
        guard case .compose(var draft) = app.presentedSheet else { throw ConnectionError.missing }
        draft.plainBody = "Thanks!\nSee you at ten."
        draft.htmlBody = "<p><strong>Thanks!</strong><br>See you at ten.</p>"
        draft.cc = "first@example.com, second@example.com"
        draft.bcc = "private@example.com"
        return draft
    }

    private func intent(_ draft: DraftMessage) throws -> UserInitiatedSend {
        try XCTUnwrap(UserInitiatedSend(draft: draft, userConfirmedSend: true))
    }

    private func decode(_ encoded: String) throws -> String {
        let text = encoded.replacingOccurrences(of: "_", with: "/").replacingOccurrences(of: "-", with: "+")
        let bytes = try XCTUnwrap(Data(base64Encoded: text + String(repeating: "=", count: (4 - text.count % 4) % 4)))
        return try XCTUnwrap(String(data: bytes, encoding: .utf8))
    }

    func testExplicitReplyOnlyPostsOnceAndOnlyRemovesDraftAfterReceipt() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let draft = try reply(app)
        XCTAssertEqual(draft.to, "reply@example.com")
        XCTAssertNil(UserInitiatedSend(draft: draft, userConfirmedSend: false))
        await f.transport.pause("/messages/send")
        let worker = try XCTUnwrap(app.beginGmailSend(intent(draft)))
        XCTAssertNil(app.presentedSheet)
        await f.transport.waitForPause()
        XCTAssertTrue(app.sentDrafts.isEmpty)
        XCTAssertTrue(app.needsSendConfirmation(draft.id))
        XCTAssertNil(app.beginGmailSend(try intent(draft)))
        XCTAssertFalse(app.disconnectGoogle())
        app.undoGmailSend(attempt: try XCTUnwrap(app.delivery?.id))
        XCTAssertTrue(app.delivery?.submitted == true)
        app.startNewDraft()
        let newer = try XCTUnwrap(app.presentedSheet)
        await f.transport.resume()
        let result = await worker.value
        XCTAssertEqual(result, .sent)
        XCTAssertEqual(app.presentedSheet, newer)
        XCTAssertTrue(app.drafts.isEmpty)
        XCTAssertNil(app.beginGmailSend(try intent(draft)))
        XCTAssertEqual(f.storage.mailbox?.sent?.first?.id, draft.id)
        XCTAssertEqual(app.threads.first?.messages.last?.id, "sent-message")
        let requests = await f.transport.requests.filter { $0.httpMethod == "POST" }
        XCTAssertEqual(requests.count, 1)
        let request = try XCTUnwrap(requests.first)
        XCTAssertEqual(request.url?.path, "/gmail/v1/users/me/messages/send")
        XCTAssertEqual(request.url?.host, "gmail.googleapis.com")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: String])
        XCTAssertEqual(body["threadId"], "abc")
        let mime = try decode(XCTUnwrap(body["raw"]))
        for fragment in ["To: reply@example.com", "From: reader@example.com", "Bcc: private@example.com",
                         "Cc: first@example.com,\r\n second@example.com", "Subject: Re: Your order receipt",
                         "References: <earlier@example.com>\r\n <original@example.com>", "In-Reply-To: <original@example.com>",
                         "multipart/alternative", "Content-Type: text/plain", "Content-Type: text/html",
                         Data("Thanks!\r\nSee you at ten.".utf8).base64EncodedString(),
                         Data(try XCTUnwrap(draft.htmlBody).utf8).base64EncodedString()] {
            XCTAssertTrue(mime.contains(fragment), fragment)
        }
        let restored = f.store()
        restored.restoreAccount()
        await restored.syncWorker?.value
        XCTAssertEqual(restored.sentDrafts.first?.id, draft.id)
        XCTAssertTrue(restored.drafts.isEmpty)
        XCTAssertFalse(restored.threads.first?.needsReply ?? true)
    }

    func testUndoBeforeSubmissionAndPreflightFailureNeverPost() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let draft = try reply(app)
        let worker = try XCTUnwrap(app.beginGmailSend(intent(draft)))
        XCTAssertEqual(app.delivery?.seconds, 5)
        XCTAssertNil(app.presentedSheet)
        XCTAssertEqual(app.folderCount(.drafts), 0)
        app.openDraft(draft)
        XCTAssertNil(app.presentedSheet)
        let firstAttempt = try XCTUnwrap(app.delivery?.id)
        app.undoGmailSend(attempt: firstAttempt)
        guard case .compose(let restored) = app.presentedSheet else { return XCTFail("Undo did not restore the reply") }
        XCTAssertEqual(restored, f.storage.mailbox?.drafts.first)
        XCTAssertEqual(restored.htmlBody, draft.htmlBody)
        XCTAssertEqual(restored.gmailReply, draft.gmailReply)
        XCTAssertEqual(restored.cc, draft.cc)
        XCTAssertEqual(restored.bcc, draft.bcc)
        XCTAssertEqual(app.folderCount(.drafts), 1)
        let result = await worker.value
        XCTAssertEqual(result, .cancelled)
        XCTAssertFalse(app.needsSendConfirmation(draft.id))
        XCTAssertEqual(f.storage.mailbox?.drafts.first?.id, draft.id)
        f.identity.failure = .expired
        let second = try XCTUnwrap(app.beginGmailSend(intent(draft)))
        app.undoGmailSend(attempt: firstAttempt)
        XCTAssertNotNil(app.delivery)
        XCTAssertNil(app.presentedSheet)
        let failed = await second.value
        XCTAssertEqual(failed, .failed(.expired))
        XCTAssertEqual(app.undoToast?.action, .reviewDraft(draft.id))
        XCTAssertEqual(app.sendWarning(for: draft.id), ConnectionError.expired.localizedDescription)
        app.performToastUndo()
        guard case .compose(let review) = app.presentedSheet else { return XCTFail("Missing saved draft") }
        XCTAssertEqual(review.htmlBody, draft.htmlBody)
        f.identity.failure = nil
        f.storage.unavailable = true
        XCTAssertNil(app.beginGmailSend(try intent(draft)))
        XCTAssertEqual(app.presentedSheet, .compose(review))
        let writes = await f.transport.requests.filter { $0.httpMethod != "GET" }
        XCTAssertTrue(writes.isEmpty)
    }

    func testUndoDoesNotDismissNewerWorkOrAffectAnotherAttempt() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let draft = try reply(app)
        let original = try XCTUnwrap(app.beginGmailSend(intent(draft)))
        let attempt = try XCTUnwrap(app.delivery?.id)
        app.startNewDraft()
        let newSheet = try XCTUnwrap(app.presentedSheet)
        app.undoGmailSend(attempt: attempt)
        XCTAssertEqual(app.presentedSheet, newSheet)
        XCTAssertEqual(app.drafts(in: .drafts).first?.id, draft.id)
        app.presentedSheet = nil
        app.performToastUndo()
        let retry = try XCTUnwrap(app.beginGmailSend(intent(draft)))
        app.undoGmailSend(attempt: attempt)
        XCTAssertNotNil(app.delivery)
        let cancelled = await original.value
        XCTAssertEqual(cancelled, .cancelled)
        let sent = await retry.value
        XCTAssertEqual(sent, .sent)
        let posts = await f.transport.requests.filter { $0.url?.path.hasSuffix("/messages/send") == true }
        XCTAssertEqual(posts.count, 1)
    }

    func testSendConfirmationDoesNotReplaceMailboxUndo() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let draft = try reply(app)
        let worker = try XCTUnwrap(app.beginGmailSend(intent(draft)))
        let historyID = UUID()
        app.showToast("Archived", action: .history(historyID))
        let result = await worker.value
        XCTAssertEqual(result, .sent)
        XCTAssertEqual(app.undoToast?.action, .history(historyID))
        XCTAssertNil(app.delivery)
    }

    func testSeededUndoAndFaultsAcrossCountdownAndRelaunch() async throws {
        var seed: UInt64 = 421
        for step in 0..<50 {
            seed = seed &* 6364136223846793005 &+ 1
            let tick = Int((seed >> 32) % UInt64(GmailDelivery.undoSeconds)) + 1
            let fault = (seed >> 48) % 5
            let f = ConnectionFixture()
            let app = await f.ready()
            let draft = try reply(app)
            app.services.sendTick = { @MainActor [weak app] in
                guard let app, let attempt = app.delivery else { return XCTFail("Missing countdown at \(step)") }
                XCTAssertFalse(attempt.submitted)
                XCTAssertTrue(app.sentDrafts.isEmpty)
                XCTAssertNil(app.presentedSheet)
                XCTAssertEqual(f.storage.mailbox?.drafts.first?.htmlBody, draft.htmlBody)
                guard attempt.seconds == tick else { return }
                switch fault {
                case 0: app.undoGmailSend(attempt: attempt.id)
                case 1: f.identity.failure = .expired
                case 2: f.storage.unavailable = true
                case 3: await f.transport.setFault(.droppedAcknowledgement)
                default: app.selectPrimaryTab(.calendar)
                }
            }
            let worker = try XCTUnwrap(app.beginGmailSend(intent(draft)))
            XCTAssertNil(app.presentedSheet)
            let result = await worker.value
            let outcomes: [GmailSendResult] = [.cancelled, .failed(.expired), .failed(.storage), .uncertain, .sent]
            XCTAssertEqual(result, outcomes[Int(fault)], "step \(step)")
            XCTAssertNil(app.delivery)
            XCTAssertEqual(app.presentedSheet != nil, fault == 0)
            if fault == 4 { XCTAssertEqual(app.activeTab, .calendar) }

            f.identity.failure = nil
            f.storage.unavailable = false
            await f.transport.setFault(.clean)
            let relaunched = f.store()
            relaunched.restoreAccount()
            await relaunched.syncWorker?.value
            XCTAssertNil(relaunched.delivery)
            XCTAssertEqual(relaunched.sentDrafts.first?.id == draft.id, fault == 4)
            XCTAssertEqual(relaunched.drafts.first?.id == draft.id, fault != 4)
            XCTAssertEqual(relaunched.needsSendConfirmation(draft.id), fault == 3)
            let posts = await f.transport.requests.filter { $0.url?.path.hasSuffix("/messages/send") == true }
            XCTAssertEqual(posts.count, fault >= 3 ? 1 : 0, "step \(step)")
        }
    }

    func testLostReceiptSurvivesRelaunchAndRequiresExplicitConfirmation() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let draft = try reply(app)
        await f.transport.setFault(.droppedAcknowledgement)
        let worker = try XCTUnwrap(app.beginGmailSend(intent(draft)))
        let result = await worker.value
        XCTAssertEqual(result, .uncertain)
        XCTAssertEqual(app.undoToast?.action, .reviewDraft(draft.id))
        XCTAssertEqual(app.sendWarning(for: draft.id), GmailSendResult.uncertainMessage)
        XCTAssertTrue(app.saveDraft(draft))
        let restored = f.store()
        await f.transport.setFault(.clean)
        restored.restoreAccount()
        await restored.syncWorker?.value
        XCTAssertTrue(restored.needsSendConfirmation(draft.id))
        XCTAssertNil(restored.beginGmailSend(try intent(draft)))
        let writes = await f.transport.requests.filter { $0.httpMethod == "POST" }
        XCTAssertEqual(writes.count, 1)
        let retry = try XCTUnwrap(restored.beginGmailSend(intent(draft), retryConfirmed: true))
        let retried = await retry.value
        XCTAssertEqual(retried, .sent)
        XCTAssertTrue(restored.drafts.isEmpty)
    }

    func testNewMessageUnicodeHeadersAndChangedSubjectDoNotForceThread() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        var draft = try reply(app)
        draft.subject = String(repeating: "Résumé · 予定 ✨", count: 20)
        draft.htmlBody = nil
        let payload = try GmailOutbound(intent(draft), account: f.identity.user, attempt: UUID())
        XCTAssertNil(payload.threadId)
        let mime = try decode(payload.raw)
        XCTAssertFalse(mime.contains("In-Reply-To:"))
        XCTAssertFalse(mime.contains("multipart/"))
        let headers = mime.components(separatedBy: "\r\n")
        let words = headers.filter { $0.contains("=?UTF-8?B?") }
        XCTAssertTrue(words.count > 2)
        let decoded = try words.map { word -> String in
            XCTAssertLessThanOrEqual(word.utf8.count, 78)
            let value = try XCTUnwrap(word.components(separatedBy: "=?UTF-8?B?").last)
            return try decode(String(value.dropLast(2)))
        }.joined()
        XCTAssertEqual(decoded, draft.subject)
        app.startNewDraft()
        guard case .compose(var fresh) = app.presentedSheet else { return XCTFail() }
        fresh.to = "first+tag@example.com"
        fresh.plainBody = "An original message"
        let worker = try XCTUnwrap(app.beginGmailSend(intent(fresh)))
        let result = await worker.value
        XCTAssertEqual(result, .sent)
        XCTAssertEqual(app.sentDrafts.first?.id, fresh.id)
    }

    func testHeaderInjectionUnsafeDraftAndWrongIdentityAreRejected() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let original = try reply(app)
        for field in [\DraftMessage.to, \.cc, \.bcc, \.subject] {
            var draft = original
            draft[keyPath: field] += "\r\nBcc: hidden@example.com"
            XCTAssertNil(app.beginGmailSend(try intent(draft)))
        }
        var draft = original
        draft.googleOwnerID = "other"
        XCTAssertNil(app.beginGmailSend(try intent(draft)))
        draft = original
        draft.attachments = ["fake.txt"]
        XCTAssertNil(app.beginGmailSend(try intent(draft)))
        draft = original
        draft.scheduledFor = "later"
        XCTAssertNil(app.beginGmailSend(try intent(draft)))
        let requests = await f.transport.requests
        XCTAssertTrue(requests.allSatisfy { $0.httpMethod == "GET" })
        let unsafe = GmailReply(subject: "Hi", replyTo: "a@example.com, b@example.com",
                                messageID: "<id@example.com>\r\nBcc: bad@example.com", references: "<bad>")
        XCTAssertNil(unsafe.parent)
        XCTAssertNil(unsafe.address)
    }

    func testAmbiguousSendRetryRejectionPreservesUncertainMarkerAcrossRelaunch() async throws {
        actor RejectingSendTransport: HTTPTransport {
            var failure: ConnectionError?
            var posts = 0
            func setFailure(_ next: ConnectionError?) { failure = next }
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/threads") {
                    return Data(#"{"threads":[{"id":"abc","historyId":"1"}]}"#.utf8)
                }
                if url.path.hasSuffix("/threads/abc") {
                    return FixtureMail.thread(labels: ["INBOX", "UNREAD"])
                }
                if url.path.hasSuffix("/messages/send") {
                    posts += 1
                    if let failure { throw failure }
                    return Data(#"{"id":"sent","threadId":"abc"}"#.utf8)
                }
                return Data()
            }
        }
        for definitiveError in [ConnectionError.limited, .forbidden, .rejectedMessage] {
            let transport = RejectingSendTransport()
            let identity = FixtureIdentity()
            let storage = FixtureStorage()
            let app = HearthAppStore()
            app.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
            app.services.sendTick = {}
            await app.connectGoogle()
            XCTAssertTrue(app.finishSetup())
            await app.syncWorker?.value

            let draft = try reply(app)
            await transport.setFailure(.offline) // Lost response -> uncertain
            let first = try XCTUnwrap(app.beginGmailSend(intent(draft)))
            let firstResult = await first.value
            XCTAssertEqual(firstResult, .uncertain)
            XCTAssertTrue(app.needsSendConfirmation(draft.id))

            // Explicit retry receives definitive HTTP rejection: uncertainty MUST remain.
            await transport.setFailure(definitiveError)
            let retry = try XCTUnwrap(app.beginGmailSend(intent(draft), retryConfirmed: true))
            let retryResult = await retry.value
            XCTAssertEqual(retryResult, .failed(definitiveError))
            XCTAssertTrue(app.needsSendConfirmation(draft.id), "Uncertainty must survive \(definitiveError)")

            let relaunched = HearthAppStore()
            relaunched.services = MailServices(auth: identity, storage: storage, vault: storage, transport: transport)
            relaunched.services.sendTick = {}
            relaunched.restoreAccount()
            await relaunched.syncWorker?.value
            XCTAssertTrue(relaunched.needsSendConfirmation(draft.id))
            XCTAssertNil(relaunched.beginGmailSend(try intent(draft)))
        }
    }

    func testForwardQuotesSingleMessageWithoutMisattributingSelfReply() throws {
        let app = HearthAppStore()
        let incoming = ThreadMessage(
            id: "m1",
            senderName: "Maya Chen",
            senderEmail: "maya@example.com",
            recipientSummary: "To alex@example.com",
            timestampLabel: "9:00 AM",
            body: "Original plan from Maya.",
            isFromMe: false
        )
        let selfReply = ThreadMessage(
            id: "m2",
            senderName: "You",
            senderEmail: "alex@example.com",
            recipientSummary: "To maya@example.com",
            timestampLabel: "9:15 AM",
            body: "Sounds good, I will bring snacks.",
            isFromMe: true
        )
        let thread = MailThread(
            id: "t-fwd",
            accountId: "personal",
            senderName: "Maya Chen",
            senderEmail: "maya@example.com",
            subject: "Lake trip",
            preview: "Original plan",
            timestampLabel: "9:15 AM",
            ageDays: 0,
            category: .primary,
            classificationReason: "Personal",
            messages: [incoming, selfReply]
        )

        let fwdLatest = app.makeForwardDraft(for: thread)
        XCTAssertTrue(fwdLatest.plainBody.contains("From: You <alex@example.com>"))
        XCTAssertTrue(fwdLatest.plainBody.contains("Date: 9:15 AM"))
        XCTAssertTrue(fwdLatest.plainBody.contains("Sounds good, I will bring snacks."))
        XCTAssertFalse(fwdLatest.plainBody.contains("Maya Chen"))

        let fwdMaya = app.makeForwardDraft(for: thread, message: incoming)
        XCTAssertTrue(fwdMaya.plainBody.contains("From: Maya Chen <maya@example.com>"))
        XCTAssertTrue(fwdMaya.plainBody.contains("Date: 9:00 AM"))
        XCTAssertTrue(fwdMaya.plainBody.contains("Original plan from Maya."))
        XCTAssertFalse(fwdMaya.plainBody.contains("bring snacks"))
    }

    func testFoldedMessageIDReplyAllAndDisplayNameRecipients() async throws {
        let folded = GmailReply(
            subject: "Trail plans",
            replyTo: "Maya Chen <maya@example.com>",
            messageID: " \t<msg-1@example.com>  ",
            references: "  <root@example.com>\t<prev@example.com> "
        )
        XCTAssertEqual(folded.parent, "<msg-1@example.com>")
        XCTAssertEqual(folded.address, "maya@example.com")
        XCTAssertEqual(folded.references, ["<root@example.com>", "<prev@example.com>"])

        let named = GmailOutbound.addresses(#"Maya Chen <maya@example.com>, "Patel, Nora" <nora@example.com>"#)
        XCTAssertEqual(named, ["maya@example.com", "nora@example.com"])
        XCTAssertNil(GmailOutbound.addresses("Maya <bad@example.com\r\nBcc: evil@example.com>"))
        XCTAssertNil(GmailOutbound.addresses("Maya <not-an-email>"))

        let f = ConnectionFixture()
        let app = await f.ready()
        let multiMessage = ThreadMessage(
            id: "m-group",
            senderName: "Maya Chen",
            senderEmail: "maya@example.com",
            recipientSummary: "reader@example.com, sam@example.com",
            ccRecipients: ["nora@example.com", "READER@example.com", "maya@example.com"],
            timestampLabel: "10:00 AM",
            body: "Team update"
        )
        let thread = MailThread(
            id: "t-group",
            accountId: "google",
            senderName: "Maya Chen",
            senderEmail: "maya@example.com",
            subject: "Team update",
            preview: "Team update",
            timestampLabel: "10:00 AM",
            ageDays: 0,
            category: .primary,
            classificationReason: "Personal",
            messages: [multiMessage]
        )
        XCTAssertTrue(app.canReplyAll(for: thread, message: multiMessage))
        let draft = app.makeReplyAllDraft(for: thread, message: multiMessage)
        XCTAssertEqual(draft.to, "maya@example.com, sam@example.com")
        XCTAssertEqual(draft.cc, "nora@example.com")
    }

    func testAccessTokenCancellationReturnsCancelledNotUnavailable() async throws {
        let auth = CancellingFixtureAuth()
        let storage = FixtureStorage()
        let transport = FixtureTransport()
        let app = HearthAppStore()
        app.services = MailServices(auth: auth, storage: storage, vault: storage, transport: transport)
        app.services.sendTick = {}
        await app.connectGoogle()
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        let draft = try reply(app)
        auth.cancelOnToken = true
        let worker = try XCTUnwrap(app.beginGmailSend(intent(draft)))
        let result = await worker.value
        XCTAssertEqual(result, .cancelled)
        XCTAssertNil(app.lastSendFailure)
        XCTAssertFalse(app.needsSendConfirmation(draft.id))
    }

    func testSingleMessageReplyAllDoesNotMixIncomingReplyToWithLaterSentReply() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let incoming = ThreadMessage(
            id: "m1",
            senderName: "Maya Chen",
            senderEmail: "maya@example.com",
            replyTo: "Replies <replies@example.com>",
            recipientSummary: "reader@example.com, team@example.com",
            toRecipients: ["reader@example.com", "team@example.com"],
            ccRecipients: ["nora@example.com", "READER@example.com"],
            messageIDHeader: "<m1@example.com>",
            referencesHeader: "<root@example.com>",
            timestampLabel: "9:00 AM",
            body: "Original note",
            isFromMe: false
        )
        let selfReply = ThreadMessage(
            id: "m2",
            senderName: "You",
            senderEmail: "reader@example.com",
            replyTo: "",
            recipientSummary: "just-bob@example.com",
            toRecipients: ["just-bob@example.com"],
            ccRecipients: [],
            messageIDHeader: "<m2@example.com>",
            referencesHeader: "<root@example.com> <m1@example.com>",
            timestampLabel: "9:15 AM",
            body: "My later reply",
            isFromMe: true
        )
        let thread = MailThread(
            id: "t-single",
            accountId: "google",
            senderName: "Maya Chen",
            senderEmail: "maya@example.com",
            subject: "Planning",
            preview: "My later reply",
            timestampLabel: "9:15 AM",
            ageDays: 0,
            category: .primary,
            classificationReason: "Personal",
            messages: [incoming, selfReply]
        )

        let replyAllIncoming = app.makeReplyAllDraft(for: thread, message: incoming)
        XCTAssertEqual(replyAllIncoming.to, "replies@example.com, team@example.com")
        XCTAssertEqual(replyAllIncoming.cc, "nora@example.com")
        XCTAssertEqual(replyAllIncoming.gmailReply?.parent, "<m1@example.com>")

        let replyAllLatest = app.makeReplyAllDraft(for: thread, message: selfReply)
        XCTAssertEqual(replyAllLatest.to, "just-bob@example.com")
        XCTAssertEqual(replyAllLatest.cc, "")
        XCTAssertEqual(replyAllLatest.gmailReply?.parent, "<m2@example.com>")
        XCTAssertFalse(replyAllLatest.to.contains("replies@example.com"))
        XCTAssertFalse(replyAllLatest.to.contains("reader@example.com"))
    }

    func testPauseAndResumeUndoCountdownAcrossInactiveState() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let draft = try reply(app)
        var ticks = 0
        app.services.sendTick = { @MainActor [weak app] in
            ticks += 1
            if ticks == 2 {
                app?.pauseQueuedSend()
            }
        }
        let worker = try XCTUnwrap(app.beginGmailSend(intent(draft)))
        for _ in 0..<20 where app.delivery?.paused != true {
            await Task.yield()
        }
        XCTAssertEqual(app.delivery?.paused, true)
        let pausedTicks = ticks
        let pausedSeconds = app.delivery?.seconds
        await Task.yield()
        await Task.yield()
        XCTAssertEqual(ticks, pausedTicks, "Paused countdown must not burn ticks")
        XCTAssertEqual(app.delivery?.seconds, pausedSeconds)
        let midPosts = await f.transport.requests.filter { $0.url?.path.hasSuffix("/messages/send") == true }.count
        XCTAssertEqual(midPosts, 0)

        app.resumeQueuedSend()
        let result = await worker.value
        XCTAssertEqual(result, .sent)
        let finalPosts = await f.transport.requests.filter { $0.url?.path.hasSuffix("/messages/send") == true }.count
        XCTAssertEqual(finalPosts, 1)
    }

    func testLegacyCachedReplyMetadataFallbackForReplyAndReplyAll() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let legacyMsg = ThreadMessage(
            id: "legacy-m1",
            senderName: "Vendor",
            senderEmail: "vendor@example.com",
            replyTo: "",
            recipientSummary: "reader@example.com",
            toRecipients: ["reader@example.com", "team@example.com"],
            ccRecipients: ["nora@example.com"],
            messageIDHeader: nil,
            referencesHeader: nil,
            timestampLabel: "10:00 AM",
            body: "Legacy body"
        )
        var legacyThread = MailThread(
            id: "legacy-t1",
            accountId: "google",
            senderName: "Vendor",
            senderEmail: "vendor@example.com",
            subject: "Invoice question",
            preview: "Legacy body",
            timestampLabel: "10:00 AM",
            ageDays: 0,
            category: .primary,
            classificationReason: "Personal",
            messages: [legacyMsg]
        )
        legacyThread.gmail = GmailThreadState(
            historyID: "1",
            received: Date(),
            inboxIDs: ["legacy-m1"],
            unreadIDs: [],
            starredIDs: [],
            reply: GmailReply(
                subject: "Invoice question",
                replyTo: "Replies <reply-alias@example.com>",
                messageID: "<legacy-m1@example.com>",
                references: ""
            )
        )
        let replyDraft = app.makeReplyDraft(for: legacyThread, message: legacyMsg)
        XCTAssertEqual(replyDraft.to, "reply-alias@example.com")
        XCTAssertEqual(replyDraft.gmailReply?.parent, "<legacy-m1@example.com>")

        let replyAllDraft = app.makeReplyAllDraft(for: legacyThread, message: legacyMsg)
        XCTAssertEqual(replyAllDraft.to, "reply-alias@example.com, team@example.com")
        XCTAssertEqual(replyAllDraft.cc, "nora@example.com")
        XCTAssertEqual(replyAllDraft.gmailReply?.parent, "<legacy-m1@example.com>")
    }

    func testReplyAfterSelfAuthoredMessageTargetsRecipient() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        var draft = try reply(app)
        draft.to = "recipient@example.com"
        let worker = try XCTUnwrap(app.beginGmailSend(intent(draft)))
        let result = await worker.value
        XCTAssertEqual(result, .sent)

        let updatedThread = try XCTUnwrap(app.thread(byId: "abc"))
        let latest = try XCTUnwrap(updatedThread.messages.last)
        XCTAssertTrue(latest.isFromMe)
        XCTAssertEqual(latest.senderEmail, "reader@example.com")
        XCTAssertEqual(latest.toRecipients, ["recipient@example.com"])

        app.startReply(to: "abc")
        guard case .compose(let followUp) = app.presentedSheet else { return XCTFail("Expected compose sheet") }
        XCTAssertEqual(followUp.to, "recipient@example.com")
    }

    func testSpoofedDisplayNameYouDoesNotBreakReplyOrReplyAll() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let spoofed = ThreadMessage(
            id: "m-spoof",
            senderName: "You",
            senderEmail: "sender@example.com",
            replyTo: "",
            recipientSummary: "reader@example.com, other@example.com",
            toRecipients: ["reader@example.com", "other@example.com"],
            ccRecipients: [],
            messageIDHeader: "<spoof@example.com>",
            referencesHeader: "",
            timestampLabel: "10:15 AM",
            body: "Not actually from you.",
            isFromMe: false
        )
        let thread = MailThread(
            id: "t-spoof",
            accountId: "google",
            senderName: "You",
            senderEmail: "sender@example.com",
            subject: "Quick question",
            preview: "Not actually from you.",
            timestampLabel: "10:15 AM",
            ageDays: 0,
            category: .primary,
            classificationReason: "Personal",
            messages: [spoofed]
        )

        let replyDraft = app.makeReplyDraft(for: thread, message: spoofed)
        XCTAssertEqual(replyDraft.to, "sender@example.com")
        let replyAllDraft = app.makeReplyAllDraft(for: thread, message: spoofed)
        XCTAssertEqual(replyAllDraft.to, "sender@example.com, other@example.com")
    }

    func testImmediateFollowUpReplyChainsOutgoingMessageIDAndReferences() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        var first = try reply(app)
        first.plainBody = "First reply."
        let worker1 = try XCTUnwrap(app.beginGmailSend(intent(first)))
        let result1 = await worker1.value
        XCTAssertEqual(result1, .sent)

        let updatedThread = try XCTUnwrap(app.thread(byId: "abc"))
        let sentLocal = try XCTUnwrap(updatedThread.messages.last)
        let firstMsgID = try XCTUnwrap(sentLocal.messageIDHeader)
        XCTAssertTrue(firstMsgID.hasPrefix("<") && firstMsgID.hasSuffix(">"))

        app.startReply(to: "abc")
        guard case .compose(var second) = app.presentedSheet else { return XCTFail("Expected compose sheet") }
        second.plainBody = "Follow-up reply."
        let worker2 = try XCTUnwrap(app.beginGmailSend(intent(second)))
        let result2 = await worker2.value
        XCTAssertEqual(result2, .sent)

        let sends = await f.transport.requests.filter { $0.url?.path.hasSuffix("/messages/send") == true }
        XCTAssertEqual(sends.count, 2)
        let payload2 = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(sends[1].httpBody)) as? [String: String])
        XCTAssertEqual(payload2["threadId"], "abc")
        let mime2 = try decode(XCTUnwrap(payload2["raw"]))
        XCTAssertTrue(mime2.contains("In-Reply-To: \(firstMsgID)"))
        XCTAssertTrue(mime2.contains("References:"))
        XCTAssertTrue(mime2.contains("<original@example.com>"))
        XCTAssertTrue(mime2.contains(firstMsgID))
    }
}
