import Foundation

struct GmailDelivery: Equatable {
    let id: UUID
    let draftID: UUID
    static let undoSeconds = 5
    var seconds = undoSeconds
    var submitted = false
}

enum GmailSendResult: Equatable, Sendable {
    case sent, cancelled, uncertain, failed(ConnectionError)

    static let uncertainMessage = "Gmail didn’t confirm delivery. Check Sent in Gmail before trying again. Your draft is saved."
}

extension HearthAppStore {
    func needsSendConfirmation(_ id: UUID) -> Bool {
        drafts.contains { $0.id == id && $0.unconfirmedSend != nil }
    }

    /// The delay is foreground-only and intentionally not persisted. Cancellation
    /// is possible until the single POST, including during token refresh.
    func beginGmailSend(_ intent: UserInitiatedSend, retryConfirmed: Bool = false) -> Task<GmailSendResult, Never>? {
        let draft = intent.draft
        guard let session = connection, !session.requiresSetup, !signingIn, delivery == nil,
              session.account.id == draft.googleOwnerID, intent.userConfirmedSend, validationError(for: draft) == nil,
              !needsSendConfirmation(draft.id) || retryConfirmed, saveDraft(draft) else { return nil }

        let attempt = UUID()
        lastSendFailure = nil
        if undoToast?.actionLabel == nil || undoToast?.action == .reviewDraft(draft.id) { undoToast = nil }
        delivery = GmailDelivery(id: attempt, draftID: draft.id)
        if case .compose(let open) = presentedSheet, open.id == draft.id {
            presentedSheet = nil
        }

        // The editor can disappear immediately. Only this attempt may update the
        // banner, and its completion must never dismiss a newer draft or sheet.
        let worker = Task { [weak self] () -> GmailSendResult in
            guard let self else { return .cancelled }
            let result = await self.deliver(intent, account: session.account, attempt: attempt)
            guard self.delivery?.id == attempt else { return result }
            self.delivery = nil
            self.sendWorker = nil
            switch result {
            case .failed(let error):
                self.lastSendFailure = (draft.id, error)
                self.showToast("Couldn’t send. Saved in Drafts.", actionLabel: "Review", action: .reviewDraft(draft.id), duration: 10)
            case .uncertain:
                self.showToast("Check Gmail Sent before retrying.", actionLabel: "Review", action: .reviewDraft(draft.id), duration: 10)
            case .sent, .cancelled:
                break
            }
            return result
        }
        sendWorker = worker
        return worker
    }

    func sendWarning(for draftID: UUID) -> String? {
        if needsSendConfirmation(draftID) { return GmailSendResult.uncertainMessage }
        guard let failure = lastSendFailure, failure.draftID == draftID else { return nil }
        return failure.error.localizedDescription
    }

    private func deliver(_ intent: UserInitiatedSend, account: GoogleAccount, attempt: UUID) async -> GmailSendResult {
        let draft = intent.draft
        do {
            for remaining in (0..<GmailDelivery.undoSeconds).reversed() {
                try await services.sendTick()
                try Task.checkCancellation()
                guard delivery?.id == attempt else { return .cancelled }
                delivery?.seconds = remaining
            }
            let token = try await services.auth.accessToken(for: account)
            try Task.checkCancellation()
            guard delivery?.id == attempt, connection?.account.id == account.id,
                  let index = drafts.firstIndex(where: { $0.id == draft.id }) else { return .cancelled }
            let message = try GmailOutbound(intent, account: account, attempt: attempt)
            // Crash safety. A lost response must never turn a manual send into
            // an automatic retry or silently invite a duplicate on relaunch.
            drafts[index].unconfirmedSend = attempt
            guard persistMailbox() else { return .failed(.storage) }
            delivery?.submitted = true
            noteRequest("Gmail", "Send one message at your request")
            let receipt = try await services.gmail.send(message, token: token)
            guard delivery?.id == attempt, connection?.account.id == account.id else { return .uncertain }
            recordSent(draft, receipt: receipt, parent: message.threadId, account: account)
            return .sent
        } catch {
            guard delivery?.id == attempt else { return .cancelled }
            let failure = error as? ConnectionError ?? .unavailable
            if failure == .expired || failure == .wrongAccount || failure == .permissions { connection?.problem = failure }
            if delivery?.submitted == true {
                // Only explicit rejections prove that Google did not accept the message.
                guard [.expired, .forbidden, .limited, .rejectedMessage, .missing].contains(failure),
                      let index = drafts.firstIndex(where: { $0.unconfirmedSend == attempt }) else { return .uncertain }
                drafts[index].unconfirmedSend = nil
                guard persistMailbox() else { return .uncertain }
            }
            return .failed(failure)
        }
    }

    func undoGmailSend(attempt: UUID) {
        guard let current = delivery, current.id == attempt, !current.submitted else { return }
        cancelGmailSend()
        isActionMenuOpen = false
        guard let draft = drafts.first(where: { $0.id == current.draftID }) else { return }
        if presentedSheet == nil {
            openDraft(draft)
        } else {
            // Don’t replace newer work if another editor is already on screen.
            showToast("Send cancelled. Saved in Drafts.", actionLabel: "Review", action: .reviewDraft(draft.id))
        }
    }

    func cancelGmailSend() {
        guard delivery?.submitted == false else { return }
        sendWorker?.cancel()
        sendWorker = nil
        delivery = nil
    }

    private func recordSent(_ draft: DraftMessage, receipt: GmailClient.Receipt, parent: String?, account: GoogleAccount) {
        drafts.removeAll { $0.id == draft.id }
        var sent = draft
        sent.unconfirmedSend = nil
        sent.updatedAt = Date()
        sentDrafts = [sent] + sentDrafts.prefix(99)
        if let parent, parent == receipt.threadId, let index = threads.firstIndex(where: { $0.id == parent }) {
            if !threads[index].messages.contains(where: { $0.id == receipt.id }) {
                threads[index].messages.append(ThreadMessage(id: receipt.id, senderName: "You", senderEmail: account.email,
                    recipientSummary: "To \(sent.to)", timestampLabel: sent.updatedAt.formatted(date: .omitted, time: .shortened),
                    body: sent.plainBody, isFromMe: true))
            }
            if threads[index].gmail?.reply?.parent == sent.gmailReply?.parent {
                threads[index].needsReply = false
                threads[index].gmail?.replyOverride = false
            }
            threads[index].gmail?.historyID = nil
            if syncWorker != nil { wantsRefresh = true }
        }
        if persistMailbox() {
            if undoToast?.actionLabel == nil {
                showToast("Sent with Gmail", actionLabel: nil, duration: 1.6, confirmationIcon: "checkmark")
            }
        } else {
            // The server receipt is authoritative even if storage just became
            // inaccessible. The last protected snapshot retains the warning.
            showToast("Sent with Gmail. Local copy couldn’t be saved.", actionLabel: nil)
        }
    }
}
