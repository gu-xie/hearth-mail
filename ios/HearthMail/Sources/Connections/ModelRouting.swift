import Foundation

extension HearthAppStore {
    private func logModelOutcome(
        recorder: ModelDispatchRecorder,
        service: String,
        detail: String,
        outcome: String,
        sessionAccountID: String?,
        sessionSyncGeneration: UUID?,
        logged: inout Bool
    ) {
        guard !logged, recorder.wasDispatched else { return }
        logged = true
        if let sessionAccountID, let sessionSyncGeneration {
            guard connection?.account.id == sessionAccountID,
                  syncGeneration == sessionSyncGeneration else { return }
        }
        noteRequest(service, "\(detail) · \(outcome)")
    }

    private func outcome(for error: Error, recorder: ModelDispatchRecorder) -> String {
        if error is CancellationError {
            return recorder.didReceiveResponse ? "Sent · Cancelled" : "Cancelled (may have sent)"
        }
        if recorder.didReceiveResponse {
            return "Sent · Invalid reply"
        }
        return "Failed"
    }

    private func isBlockedSensitive(_ thread: MailThread) -> Bool {
        if thread.blocksExternalModel { return true }
        let targetID = thread.gmail?.inboxIDs.last
        let lastBody = thread.messages.last(where: { $0.id == targetID })?.body ?? thread.preview
        let excerpt = String(lastBody.prefix(1200))
        let detector = (classifier as? ClassifierEngine) ?? ClassifierEngine()
        return detector.isSensitiveContent(subject: thread.subject, body: excerpt)
    }

    private func recordSeenMessages(in source: [MailThread]) {
        guard let current = connection else { return }
        var ids = Set<String>()
        for thread in source {
            ids.formUnion(thread.messages.map(\.id))
            if let meta = thread.gmail {
                ids.formUnion(meta.inboxIDs)
                ids.formUnion(meta.starredIDs)
                ids.formUnion(meta.unreadIDs)
                ids.formUnion(meta.restorableIDs)
                ids.formUnion(meta.allMessageIDs)
            }
        }
        for record in history {
            if let inboxIDs = record.gmailInboxIDs {
                ids.formUnion(inboxIDs)
            }
        }
        for op in current.pending {
            ids.formUnion(op.ids)
        }
        for item in current.quarantined {
            ids.formUnion(item.change.ids)
        }
        connection?.seenMessageIDs.formUnion(ids)
    }

    func profile(_ role: ModelRole) -> ModelProfile {
        connection?.profiles[role] ?? role.defaultProfile
    }

    func savedKey(_ role: ModelRole, for config: ModelProfile) throws -> String {
        guard let account = connection?.account, let item = try services.vault.load(role),
              item.owner == account.id, item.profile.provider == config.provider,
              item.profile.baseURL == config.baseURL, item.profile.revision == config.revision
        else { return "" }
        return item.key
    }

    func configure(_ role: ModelRole, profile input: ModelProfile, key: String) throws {
        guard let account = connection?.account, role.providers.contains(input.provider) else {
            throw ConnectionError.invalidModel
        }
        var next = input
        next.revision = UUID()
        if next.provider.network {
            guard next.consent else { throw ConnectionError.consentRequired }
            _ = try next.endpoint(for: role, key: key)
        } else {
            next = ModelProfile(provider: input.provider)
        }
        let entry = ModelCredential(owner: account.id, profile: next, key: next.provider.network ? key : "")
        try services.vault.store(entry, for: role)
        connection?.profiles[role] = next
        if role == .decision {
            stopDecisions()
            connection?.modelProblem = nil
            settings.automaticSorting = next.provider != .off
            // Snapshot every currently cached message ID (including IDs trimmed
            // beyond the 40-message display window) before resetting.
            recordSeenMessages(in: threads)
            for idx in threads.indices where !threads[idx].isArchived {
                threads[idx] = updatedThread(threads[idx], previous: threads[idx], reset: true)
            }
            persistMailbox()
            // A settings change is not consent to send a backlog of old mail.
            // Only newly arrived messages are submitted after this point.
        }
    }

    func testModel(_ role: ModelRole, profile: ModelProfile, key: String) async throws -> String {
        guard connection?.disconnectPending != true else {
            throw ConnectionError.storage
        }
        _ = try profile.endpoint(for: role, key: key)
        let baseDetail = "\(profile.host) · Fictional text only"
        let recorder = ModelDispatchRecorder()
        let sessionAccountID = connection?.account.id
        let sessionSyncGeneration: UUID? = connection != nil ? syncGeneration : nil
        var logged = false
        do {
            let result = try await services.models.test(profile, role: role, key: key, recorder: recorder)
            logModelOutcome(recorder: recorder, service: "Model test", detail: baseDetail, outcome: "Sent",
                            sessionAccountID: sessionAccountID, sessionSyncGeneration: sessionSyncGeneration,
                            logged: &logged)
            return result
        } catch {
            logModelOutcome(recorder: recorder, service: "Model test", detail: baseDetail,
                            outcome: outcome(for: error, recorder: recorder),
                            sessionAccountID: sessionAccountID, sessionSyncGeneration: sessionSyncGeneration,
                            logged: &logged)
            throw error
        }
    }

    func updatedThread(_ incoming: MailThread, previous: MailThread?, reset: Bool = false) -> MailThread {
        var mail = incoming
        guard let meta = mail.gmail else { return mail }
        let config = profile(.decision)
        let sameContent = meta.inboxIDs.last == previous?.gmail?.inboxIDs.last
        let lastBody = mail.messages.last(where: { $0.id == meta.inboxIDs.last })?.body ?? mail.preview
        let excerpt = String(lastBody.prefix(1200))
        let result = classifier.classify(senderName: mail.senderName, senderEmail: mail.senderEmail,
                                         subject: mail.subject, body: excerpt)
        let context = "\(mail.subject) \(mail.preview)".lowercased()
        let sensitiveDetector = (classifier as? ClassifierEngine) ?? ClassifierEngine()
        mail.isSuspicious = result.category == .security
        mail.isSensitiveContent = sensitiveDetector.isSensitiveContent(subject: mail.subject, body: excerpt)
        mail.hasDeadline = ["deadline", "due by", "due today", "expires today"].contains { context.contains($0) }
        mail.needsReply = mail.hasDeadline || context.contains("?") || context.contains("please confirm")
        let enabled = settings.automaticSorting && config.provider != .off
        let gmailFallback = mail.defaultCategory != .primary && result.isUncertain
        mail.category = enabled && !gmailFallback ? result.category : mail.defaultCategory
        mail.classificationReason = enabled && !gmailFallback ? result.reason : "Gmail category"
        mail.isUncertain = !enabled || result.isUncertain
        mail.aiConfidence = enabled && !gmailFallback ? result.confidence : 0
        if let previous {
            if sameContent {
                mail.snoozedUntil = previous.snoozedUntil
                mail.gmail?.wakeAt = previous.gmail?.wakeAt
                mail.gmail?.replyOverride = previous.gmail?.replyOverride
                if let override = previous.gmail?.replyOverride { mail.needsReply = override }
            }
            if previous.gmail?.manuallySorted == true ||
                (!reset && sameContent && previous.gmail?.classifiedBy == config.revision) {
                mail.category = previous.category
                mail.classificationReason = previous.classificationReason
                mail.isUncertain = previous.isUncertain
                mail.aiConfidence = previous.aiConfidence
                mail.gmail?.manuallySorted = previous.gmail?.manuallySorted == true
                mail.gmail?.classifiedBy = previous.gmail?.classifiedBy
            } else {
                mail.gmail?.classifiedBy = nil
            }
            if !reset && sameContent && previous.gmail?.failedModelRevision == config.revision {
                mail.gmail?.failedModelRevision = config.revision
            } else {
                mail.gmail?.failedModelRevision = nil
            }
        }
        if reset {
            mail.gmail?.permittedModel = nil
            mail.gmail?.permittedMessageIDs = []
            mail.gmail?.classifiedBy = nil
            mail.gmail?.failedModelRevision = nil
        } else {
            if previous?.gmail?.permittedModel == config.revision {
                mail.gmail?.permittedModel = config.revision
                mail.gmail?.permittedMessageIDs = previous?.gmail?.permittedMessageIDs ?? []
            } else {
                mail.gmail?.permittedModel = nil
                mail.gmail?.permittedMessageIDs = []
            }
            if enabled && config.provider.network && config.consent && !mail.blocksExternalModel,
               let targetID = meta.inboxIDs.last {
                let alreadyPermitted = mail.gmail?.permittedModel == config.revision &&
                    mail.gmail?.permittedMessageIDs.contains(targetID) == true
                if !alreadyPermitted {
                    let alreadySeen = connection?.seenMessageIDs.contains(targetID) == true
                    let inPrevious = previous?.messages.contains(where: { $0.id == targetID }) == true ||
                        previous?.gmail?.inboxIDs.contains(targetID) == true ||
                        previous?.gmail?.starredIDs.contains(targetID) == true ||
                        previous?.gmail?.unreadIDs.contains(targetID) == true ||
                        previous?.gmail?.restorableIDs.contains(targetID) == true ||
                        previous?.gmail?.allMessageIDs.contains(targetID) == true
                    if !alreadySeen && !inPrevious {
                        mail.gmail?.permittedModel = config.revision
                        mail.gmail?.permittedMessageIDs.insert(targetID)
                        mail.gmail?.failedModelRevision = nil
                    }
                }
            }
        }
        if mail.category == .security { mail.isSuspicious = true }
        return mail
    }

    /// Enabling a provider from Settings only covers new mail. The user
    /// can separately opt in to classify already downloaded conversations,
    /// bound to the exact latest inbox message ID shown in the confirmation.
    var unclassifiedTargetsForCurrentModel: [PendingModelConsentTarget] {
        let config = profile(.decision)
        guard config.provider.network && config.consent else { return [] }
        return inboxThreads.compactMap { mail in
            guard !isBlockedSensitive(mail),
                  mail.gmail?.manuallySorted == false,
                  let targetID = mail.gmail?.inboxIDs.last else { return nil }
            let permitted = mail.gmail?.permittedModel == config.revision &&
                mail.gmail?.permittedMessageIDs.contains(targetID) == true
            return permitted ? nil : PendingModelConsentTarget(threadID: mail.id, messageID: targetID)
        }
    }

    var unclassifiedForCurrentModel: [String] {
        unclassifiedTargetsForCurrentModel.map(\.threadID)
    }

    func classifyDownloaded(_ confirmed: Set<PendingModelConsentTarget>, profileID: UUID) {
        guard connection?.disconnectPending != true, profile(.decision).revision == profileID else { return }
        let eligible = Set(unclassifiedTargetsForCurrentModel).intersection(confirmed)
        guard !eligible.isEmpty else { return }
        for index in threads.indices {
            guard !isBlockedSensitive(threads[index]),
                  let targetID = threads[index].gmail?.inboxIDs.last,
                  eligible.contains(PendingModelConsentTarget(threadID: threads[index].id, messageID: targetID)) else {
                continue
            }
            if threads[index].gmail?.permittedModel != profileID {
                threads[index].gmail?.permittedMessageIDs = []
            }
            threads[index].gmail?.permittedModel = profileID
            threads[index].gmail?.permittedMessageIDs.insert(targetID)
            threads[index].gmail?.failedModelRevision = nil
        }
        guard persistMailbox() else { return }
        startDecisions()
    }

    func stopDecisions() {
        modelGeneration = UUID()
        decisionWorker?.cancel()
        decisionWorker = nil
    }

    func retryDecisions() {
        startDecisions(retryFailed: true)
    }

    func startDecisions(retryFailed: Bool = false) {
        let config = profile(.decision)
        if retryFailed {
            var cleared = false
            for index in threads.indices where threads[index].gmail?.failedModelRevision == config.revision {
                threads[index].gmail?.failedModelRevision = nil
                cleared = true
            }
            if cleared {
                guard persistMailbox() else { return }
            }
        }
        guard let account = connection?.account, connection?.disconnectPending != true,
              settings.automaticSorting, config.provider.network,
              config.consent, decisionWorker == nil else { return }
        let generation = modelGeneration
        let sessionAccountID = account.id
        let sessionSyncGeneration = syncGeneration
        connection?.modelProblem = nil
        decisionWorker = Task { [weak self] in
            guard let self else { return }
            defer { if generation == self.modelGeneration { self.decisionWorker = nil } }
            do {
                let key = try self.savedKey(.decision, for: config)
                while self.modelGeneration == generation,
                      self.connection?.account.id == sessionAccountID,
                      self.syncGeneration == sessionSyncGeneration,
                      self.connection?.disconnectPending != true,
                      self.settings.automaticSorting,
                      self.profile(.decision) == config,
                      let mail = self.threads.first(where: {
                          guard $0.isInInbox, !self.isBlockedSensitive($0),
                                $0.gmail?.manuallySorted == false,
                                $0.gmail?.permittedModel == config.revision,
                                $0.gmail?.classifiedBy != config.revision,
                                $0.gmail?.failedModelRevision != config.revision,
                                let targetID = $0.gmail?.inboxIDs.last else { return false }
                          return $0.gmail?.permittedMessageIDs.contains(targetID) == true
                      }), let messageID = mail.gmail?.inboxIDs.last {
                    try Task.checkCancellation()
                    let body = mail.messages.last(where: { $0.id == messageID })?.body ?? mail.preview
                    let baseDetail = "\(config.host) · Subject and message excerpt"
                    let recorder = ModelDispatchRecorder()
                    var logged = false
                    let result: ClassificationResult
                    do {
                        result = try await self.services.models.decide(config, key: key, subject: mail.subject,
                                                                       body: body, recorder: recorder)
                        self.logModelOutcome(recorder: recorder, service: "Decision model",
                                             detail: baseDetail, outcome: "Sent",
                                             sessionAccountID: sessionAccountID,
                                             sessionSyncGeneration: sessionSyncGeneration,
                                             logged: &logged)
                    } catch let failure as ConnectionError where failure == .invalidResponse || failure == .tooLong {
                        self.logModelOutcome(recorder: recorder, service: "Decision model",
                                             detail: baseDetail, outcome: self.outcome(for: failure, recorder: recorder),
                                             sessionAccountID: sessionAccountID,
                                             sessionSyncGeneration: sessionSyncGeneration,
                                             logged: &logged)
                        try Task.checkCancellation()
                        guard generation == self.modelGeneration, self.settings.automaticSorting else { return }
                        self.connection?.modelProblem = "Using on-device sorting. \(ConnectionError.describe(failure))"
                        if let i = self.threads.firstIndex(where: {
                            $0.id == mail.id && $0.isInInbox && !self.isBlockedSensitive($0) &&
                                $0.gmail?.inboxIDs.last == messageID && $0.gmail?.manuallySorted == false
                        }) {
                            self.threads[i].gmail?.failedModelRevision = config.revision
                            guard self.persistMailbox() else { return }
                        }
                        continue
                    } catch {
                        self.logModelOutcome(recorder: recorder, service: "Decision model",
                                             detail: baseDetail, outcome: self.outcome(for: error, recorder: recorder),
                                             sessionAccountID: sessionAccountID,
                                             sessionSyncGeneration: sessionSyncGeneration,
                                             logged: &logged)
                        throw error
                    }
                    try Task.checkCancellation()
                    guard generation == self.modelGeneration,
                          self.connection?.account.id == sessionAccountID,
                          self.syncGeneration == sessionSyncGeneration,
                          self.connection?.disconnectPending != true,
                          self.settings.automaticSorting else { return }
                    guard let i = self.threads.firstIndex(where: {
                        $0.id == mail.id && $0.isInInbox && !self.isBlockedSensitive($0) &&
                            $0.gmail?.inboxIDs.last == messageID && $0.gmail?.manuallySorted == false
                    }) else { continue }
                    self.threads[i].category = result.category
                    self.threads[i].classificationReason = result.reason
                    self.threads[i].aiConfidence = result.confidence
                    self.threads[i].isUncertain = result.isUncertain
                    if result.category == .security { self.threads[i].isSuspicious = true }
                    self.threads[i].gmail?.classifiedBy = config.revision
                    self.threads[i].gmail?.failedModelRevision = nil
                    guard self.persistMailbox() else { return }
                }
            } catch is CancellationError { return }
            catch {
                guard generation == self.modelGeneration else { return }
                self.connection?.modelProblem = "Using on-device sorting. \(ConnectionError.describe(error))"
            }
        }
    }

    func modelRewrite(_ action: RewriteAction, text: String, selection: NSRange?) async throws -> RewriteProposal {
        let config = profile(.drafting)
        guard let account = connection?.account, connection?.disconnectPending != true,
              config.provider.network, config.consent else {
            throw ConnectionError.invalidModel
        }
        let key = try savedKey(.drafting, for: config)
        _ = try config.endpoint(for: .drafting, key: key)
        _ = try ModelClient.prepareRewrite(action: action, text: text, selection: selection)
        let scope = (selection?.length ?? 0) > 0 ? "Selected text" : "Draft body"
        let baseDetail = "\(config.host) · \(scope) and instruction"
        let recorder = ModelDispatchRecorder()
        let sessionAccountID = account.id
        let sessionSyncGeneration = syncGeneration
        var logged = false
        do {
            let proposal = try await services.models.rewrite(config, key: key, action: action,
                                                             text: text, selection: selection, recorder: recorder)
            try Task.checkCancellation()
            guard connection?.account.id == sessionAccountID,
                  syncGeneration == sessionSyncGeneration,
                  connection?.disconnectPending != true,
                  config == profile(.drafting) else {
                logModelOutcome(recorder: recorder, service: "Drafting model", detail: baseDetail,
                                outcome: "Sent · Cancelled",
                                sessionAccountID: sessionAccountID,
                                sessionSyncGeneration: sessionSyncGeneration,
                                logged: &logged)
                throw CancellationError()
            }
            logModelOutcome(recorder: recorder, service: "Drafting model", detail: baseDetail,
                            outcome: "Sent",
                            sessionAccountID: sessionAccountID,
                            sessionSyncGeneration: sessionSyncGeneration,
                            logged: &logged)
            return proposal
        } catch {
            logModelOutcome(recorder: recorder, service: "Drafting model", detail: baseDetail,
                            outcome: outcome(for: error, recorder: recorder),
                            sessionAccountID: sessionAccountID,
                            sessionSyncGeneration: sessionSyncGeneration,
                            logged: &logged)
            throw error
        }
    }
}
