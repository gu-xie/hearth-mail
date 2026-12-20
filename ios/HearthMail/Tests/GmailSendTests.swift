import Foundation
import XCTest
@testable import HearthMail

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
}
