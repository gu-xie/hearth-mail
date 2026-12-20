import Foundation

extension HearthAppStore {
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
            for idx in threads.indices where !threads[idx].isArchived {
                threads[idx] = updatedThread(threads[idx], previous: threads[idx], reset: true)
            }
            persistMailbox()
            // A settings change is not consent to send a backlog of old mail.
            // Only newly arrived messages are submitted after this point.
        }
    }

    func testModel(_ role: ModelRole, profile: ModelProfile, key: String) async throws -> String {
        _ = try profile.endpoint(for: role, key: key)
        noteRequest("Model test", "\(profile.host) · Fictional text only")
        return try await services.models.test(profile, role: role, key: key)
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
        mail.isSuspicious = result.category == .security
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
        }
        if reset {
            mail.gmail?.permittedModel = nil
            mail.gmail?.classifiedBy = nil
        } else if sameContent {
            mail.gmail?.permittedModel = previous?.gmail?.permittedModel
        } else if enabled && config.provider.network && config.consent {
            mail.gmail?.permittedModel = config.revision
        }
        if mail.category == .security { mail.isSuspicious = true }
        return mail
    }

    /// Enabling a provider from Settings only covers new mail. The user
    /// can separately opt in to classify already downloaded conversations.
    var unclassifiedForCurrentModel: [String] {
        let config = profile(.decision)
        guard config.provider.network && config.consent else { return [] }
        return inboxThreads.filter {
            !$0.isSuspicious && $0.gmail?.manuallySorted == false && $0.gmail?.permittedModel != config.revision
        }.map(\.id)
    }

    func classifyDownloaded(_ confirmed: Set<String>, profileID: UUID) {
        guard profile(.decision).revision == profileID else { return }
        let eligible = Set(unclassifiedForCurrentModel).intersection(confirmed)
        guard !eligible.isEmpty else { return }
        for index in threads.indices where eligible.contains(threads[index].id) {
            threads[index].gmail?.permittedModel = profileID
        }
        guard persistMailbox() else { return }
        startDecisions()
    }

    func stopDecisions() {
        modelGeneration = UUID()
        decisionWorker?.cancel()
        decisionWorker = nil
    }

    func startDecisions() {
        let config = profile(.decision)
        guard let account = connection?.account, settings.automaticSorting, config.provider.network,
              config.consent, decisionWorker == nil else { return }
        let generation = modelGeneration
        connection?.modelProblem = nil
        decisionWorker = Task { [weak self] in
            guard let self else { return }
            defer { if generation == self.modelGeneration { self.decisionWorker = nil } }
            do {
                let key = try self.savedKey(.decision, for: config)
                while self.modelGeneration == generation, self.connection?.account.id == account.id,
                      self.settings.automaticSorting, self.profile(.decision) == config,
                      let mail = self.threads.first(where: {
                          $0.isInInbox && !$0.isSuspicious && $0.gmail?.manuallySorted == false &&
                              $0.gmail?.permittedModel == config.revision && $0.gmail?.classifiedBy != config.revision
                      }), let messageID = mail.gmail?.inboxIDs.last {
                    try Task.checkCancellation()
                    let body = mail.messages.last(where: { $0.id == messageID })?.body ?? mail.preview
                    self.noteRequest("Decision model", "\(config.host) · Subject and message excerpt")
                    let result = try await self.services.models.decide(config, key: key, subject: mail.subject, body: body)
                    try Task.checkCancellation()
                    guard generation == self.modelGeneration, self.settings.automaticSorting else { return }
                    guard let i = self.threads.firstIndex(where: {
                        $0.id == mail.id && $0.isInInbox && $0.gmail?.inboxIDs.last == messageID
                            && $0.gmail?.manuallySorted == false
                    }) else { continue }
                    self.threads[i].category = result.category
                    self.threads[i].classificationReason = result.reason
                    self.threads[i].aiConfidence = result.confidence
                    self.threads[i].isUncertain = result.isUncertain
                    if result.category == .security { self.threads[i].isSuspicious = true }
                    self.threads[i].gmail?.classifiedBy = config.revision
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
        guard let account = connection?.account, config.provider.network, config.consent else {
            throw ConnectionError.invalidModel
        }
        let key = try savedKey(.drafting, for: config)
        let scope = (selection?.length ?? 0) > 0 ? "Selected text" : "Draft body"
        noteRequest("Drafting model", "\(config.host) · \(scope) and instruction")
        let proposal = try await services.models.rewrite(config, key: key, action: action, text: text, selection: selection)
        try Task.checkCancellation()
        guard connection?.account.id == account.id, config == profile(.drafting) else { throw CancellationError() }
        return proposal
    }
}
