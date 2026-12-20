import Foundation

@MainActor
struct MailServices {
    var auth: any GoogleAuthorizing = GoogleSession()
    var storage: any MailboxStorage = ProtectedMailbox()
    var vault: any ModelVault = KeychainModels()
    var transport: any HTTPTransport = PrivateHTTP.shared
    var sendTick: @Sendable () async throws -> Void = { try await Task.sleep(for: .seconds(1)) }
    var sleepBackoff: @Sendable (TimeInterval) async throws -> Void = { seconds in
        try await Task.sleep(for: .seconds(seconds))
    }
    var calendars: GoogleCalendarClient { GoogleCalendarClient(transport: transport) }
    var gmail: GmailClient { GmailClient(transport: transport) }
    var models: ModelClient { ModelClient(transport: transport) }
}

struct MailConnection {
    let account: GoogleAccount
    var pending: [GmailChange] = []
    var quarantined: [QuarantinedGmailChange] = []
    var triage: [String: ThreadTriageRecord] = [:]
    var seenMessageIDs: Set<String> = []
    var requiresSetup = true
    var limit = GmailClient.pageSize
    var hasMore = false
    var nextPageToken: String?
    var visitedPageTokens: Set<String> = []
    var retryAfterDeadline: Date?
    var disconnectPending = false
    var lastSync: Date?
    var busy = false
    var problem: ConnectionError?
    var syncNotice: String?
    var modelProblem: String?
    var calendarLink: CalendarLink?
    var calendarProblem: ConnectionError?
    var calendarBusy = false
    var calendarWriting = false
    var calendarAuthorizing = false
    var profiles: [ModelRole: ModelProfile] = [:]
    var sampleAutomaticSorting: Bool?

    mutating func updateSyncNotice() {
        if quarantined.isEmpty {
            syncNotice = nil
        } else if quarantined.count == 1 {
            syncNotice = "1 change couldn’t sync and was skipped"
        } else {
            syncNotice = "\(quarantined.count) changes couldn’t sync and were skipped"
        }
    }

    var needsSignIn: Bool { problem == .expired || problem == .wrongAccount || problem == .permissions || problem == .forbidden }
    var status: String {
        if let problem { return problem.localizedDescription }
        if !pending.isEmpty { return "\(pending.count) pending \(pending.count == 1 ? "change" : "changes")" }
        if let syncNotice { return syncNotice }
        if busy { return lastSync == nil ? "Loading Gmail…" : "Syncing…" }
        if let lastSync { return "Updated \(lastSync.formatted(date: .abbreviated, time: .shortened))" }
        return "Ready to sync"
    }
}

extension HearthAppStore {
    var connected: Bool { connection != nil }
    var today: Date { connected ? Date() : SampleData.referenceToday }

    func restoreAccount() {
        guard connection == nil else { return }
        do {
            storageBlocked = false
            guard let saved = try services.storage.read() else {
                if settings.defaultAccountId == "google" { settings.defaultAccountId = "personal" }
                return
            }
            install(saved)
            if saved.disconnectPending {
                connection?.problem = .storage
            } else if !saved.requiresSetup {
                refreshMailbox()
            }
        } catch {
            // Never replace a temporarily inaccessible mailbox with another account.
            storageBlocked = true
        }
    }

    /// New sign-ins start with a clean local workspace. Reauth may only
    /// resume the exact same Google subject even when a different email is chosen.
    func connectGoogle() async {
        guard !signingIn, !storageBlocked, syncWorker == nil, connection?.calendarAuthorizing != true else { return }
        signInIssue = nil
        signingIn = true
        defer { signingIn = false }
        let previous = connection?.account
        do {
            let account = try await services.auth.signIn(matching: previous)
            guard !Task.isCancelled, previous?.id == connection?.account.id else {
                services.auth.signOut()
                return
            }
            if let previous {
                guard previous.id == account.id else { throw ConnectionError.wrongAccount }
                connection?.problem = nil
                refreshMailbox()
                return
            }
            let fresh = MailboxSnapshot(account: account)
            // Avoid inheriting consent or keys that survived an uninstall.
            for role in ModelRole.allCases { try services.vault.store(nil, for: role) }
            try services.storage.save(fresh)
            install(fresh)
            noteRequest("Google Sign-In", "Signed in for Gmail access")
        } catch {
            if previous == nil { services.auth.signOut() }
            signInIssue = error as? ConnectionError ?? .signIn
        }
    }

    @discardableResult
    func finishSetup() -> Bool {
        guard connected else { return false }
        connection?.requiresSetup = false
        guard persistMailbox() else { return false }
        refreshMailbox()
        return true
    }

    private func install(_ saved: MailboxSnapshot) {
        stopMailboxWork()
        let priorSampleAutoSort = saved.sampleAutomaticSorting ?? settings.automaticSorting
        connection = MailConnection(account: saved.account)
        connection?.sampleAutomaticSorting = priorSampleAutoSort
        accounts = [saved.account.mailbox]
        settings.defaultAccountId = "google"
        lastSaved = saved
        loadState(saved)
        for role in ModelRole.allCases {
            do {
                if let entry = try services.vault.load(role), entry.owner == saved.account.id {
                    connection?.profiles[role] = entry.profile
                }
            } catch { connection?.modelProblem = ConnectionError.storage.localizedDescription }
        }
        settings.automaticSorting = profile(.decision).provider != .off
        selectedInboxFilter = .all
        selectedAccountId = nil
        selectedThreadId = nil
        selectedEventId = nil
        activeTab = .inbox
        selectedDate = Date()
        calendarMode = settings.defaultCalendarMode
        scheduledDrafts = []
        sweepMode = .suggest
        networkLog = []
        undoToast = nil
        isActionMenuOpen = false
    }

    private func loadState(_ saved: MailboxSnapshot) {
        threads = saved.threads
        drafts = saved.drafts.map { original in
            var draft = original
            if draft.googleOwnerID == nil { draft.googleOwnerID = saved.account.id }
            return draft
        }
        sentDrafts = saved.sent ?? []
        history = saved.history
        calendarEvents = saved.calendar
        connection?.calendarLink = saved.calendarLink
        sweepRules = saved.rules
        connection?.pending = saved.pending
        connection?.quarantined = saved.quarantined ?? []
        connection?.updateSyncNotice()
        connection?.triage = saved.triage ?? [:]
        var seededSeen = saved.seenMessageIDs
        for thread in saved.threads {
            if let meta = thread.gmail {
                seededSeen.formUnion(meta.allMessageIDs)
                seededSeen.formUnion(meta.inboxIDs)
                seededSeen.formUnion(meta.starredIDs)
                seededSeen.formUnion(meta.unreadIDs)
                seededSeen.formUnion(meta.restorableIDs)
            }
            for msg in thread.messages { seededSeen.insert(msg.id) }
        }
        for record in saved.history {
            if let ids = record.gmailInboxIDs { seededSeen.formUnion(ids) }
        }
        for change in saved.pending {
            seededSeen.formUnion(change.ids)
        }
        for item in saved.quarantined ?? [] {
            seededSeen.formUnion(item.change.ids)
        }
        connection?.seenMessageIDs = seededSeen
        connection?.requiresSetup = saved.requiresSetup
        connection?.limit = saved.limit
        connection?.lastSync = saved.lastSync
        connection?.hasMore = saved.hasMore
        connection?.nextPageToken = saved.nextPageToken
        connection?.disconnectPending = saved.disconnectPending
        if let deadline = saved.retryAfterDeadline, deadline > Date() {
            connection?.retryAfterDeadline = deadline
        } else {
            connection?.retryAfterDeadline = nil
        }
        connection?.visitedPageTokens.removeAll()
        connection?.sampleAutomaticSorting = saved.sampleAutomaticSorting ?? connection?.sampleAutomaticSorting
    }

    private func syncTriageCache() {
        guard var triage = connection?.triage else { return }
        let now = Date()
        for thread in threads {
            guard let meta = thread.gmail else { continue }
            let hasInterestingState = meta.manuallySorted
                || meta.replyOverride != nil
                || thread.snoozedUntil != nil
                || meta.failedModelRevision != nil
                || !meta.permittedMessageIDs.isEmpty
                || meta.classifiedBy != nil
            if hasInterestingState {
                triage[thread.id] = ThreadTriageRecord(
                    category: thread.category,
                    classificationReason: thread.classificationReason,
                    aiConfidence: thread.aiConfidence,
                    isUncertain: thread.isUncertain,
                    manuallySorted: meta.manuallySorted,
                    replyOverride: meta.replyOverride,
                    snoozedUntil: thread.snoozedUntil,
                    wakeAt: meta.wakeAt,
                    classifiedBy: meta.classifiedBy,
                    permittedModel: meta.permittedModel,
                    permittedMessageIDs: meta.permittedMessageIDs,
                    failedModelRevision: meta.failedModelRevision,
                    lastTargetMessageID: meta.inboxIDs.last,
                    updatedAt: now
                )
            } else {
                // Remove stale triage entry once all local overrides are cleared.
                triage.removeValue(forKey: thread.id)
            }
        }
        // Keep all active snoozes and manual overrides, cap older passive records at 1,000.
        if triage.count > 1_000 {
            var trimmed = triage.filter { $0.value.snoozedUntil != nil || $0.value.manuallySorted || $0.value.replyOverride != nil }
            let overflow = triage
                .filter { trimmed[$0.key] == nil }
                .sorted { $0.value.updatedAt > $1.value.updatedAt }
                .prefix(max(0, 1_000 - trimmed.count))
            for (key, value) in overflow { trimmed[key] = value }
            triage = trimmed
        }
        connection?.triage = triage
    }

    private func recordSeenMessageIDs(from pageThreads: [MailThread]) {
        guard var seen = connection?.seenMessageIDs else { return }
        for thread in threads {
            if let meta = thread.gmail {
                seen.formUnion(meta.allMessageIDs)
                seen.formUnion(meta.inboxIDs)
                seen.formUnion(meta.starredIDs)
                seen.formUnion(meta.unreadIDs)
                seen.formUnion(meta.restorableIDs)
            }
            for message in thread.messages { seen.insert(message.id) }
        }
        for thread in pageThreads {
            if let meta = thread.gmail {
                seen.formUnion(meta.allMessageIDs)
                seen.formUnion(meta.inboxIDs)
                seen.formUnion(meta.starredIDs)
                seen.formUnion(meta.unreadIDs)
                seen.formUnion(meta.restorableIDs)
            }
            for message in thread.messages { seen.insert(message.id) }
        }
        for record in history {
            if let ids = record.gmailInboxIDs { seen.formUnion(ids) }
        }
        for change in connection?.pending ?? [] {
            seen.formUnion(change.ids)
        }
        for item in connection?.quarantined ?? [] {
            seen.formUnion(item.change.ids)
        }
        // Exact account-scoped ledger: never truncate previously seen message IDs.
        connection?.seenMessageIDs = seen
    }

    @discardableResult
    func persistMailbox() -> Bool {
        guard let current = connection else { return true }
        syncTriageCache()
        let currentTriage = connection?.triage ?? current.triage
        let currentSeen = connection?.seenMessageIDs ?? current.seenMessageIDs
        let activeDeadline: Date? = {
            if let deadline = current.retryAfterDeadline, deadline > Date() { return deadline }
            return nil
        }()
        let snapshot = MailboxSnapshot(
            account: current.account, threads: threads, pending: current.pending, drafts: drafts, history: history,
            calendar: calendarEvents, rules: sweepRules, requiresSetup: current.requiresSetup,
            lastSync: current.lastSync, hasMore: current.hasMore, limit: current.limit, sent: sentDrafts,
            calendarLink: current.calendarLink, seenMessageIDs: currentSeen,
            quarantined: current.quarantined.isEmpty ? nil : current.quarantined,
            triage: currentTriage.isEmpty ? nil : currentTriage,
            nextPageToken: current.nextPageToken,
            retryAfterDeadline: activeDeadline,
            disconnectPending: current.disconnectPending,
            sampleAutomaticSorting: current.sampleAutomaticSorting
        )
        do {
            try services.storage.save(snapshot)
            lastSaved = snapshot
            return true
        } catch {
            let wasDisconnectPending = current.disconnectPending
            if let saved = lastSaved { loadState(saved) }
            if wasDisconnectPending { connection?.disconnectPending = true }
            connection?.problem = .storage
            showToast("Couldn’t save changes on this device", actionLabel: nil)
            return false
        }
    }

    private func stopMailboxWork() {
        cancelGmailSend()
        stopCalendarRead()
        syncGeneration = UUID()
        syncWorker?.cancel()
        syncWorker = nil
        wantsRefresh = false
        wantsLoadMore = false
        stopDecisions()
    }

    @discardableResult
    func disconnectGoogle() -> Bool {
        guard !signingIn, delivery?.submitted != true, connection?.calendarWriting != true,
              connection?.calendarAuthorizing != true else { return false }
        let restoredAutoSort = connection?.sampleAutomaticSorting
        stopMailboxWork()
        // Persist disconnectPending BEFORE deleting credentials so a crash or partial
        // Keychain failure leaves relaunches safely halted in recovery state.
        connection?.disconnectPending = true
        guard persistMailbox() else {
            // loadState(lastSaved) inside persistMailbox() rolls back disconnectPending;
            // re-assert it so refresh/send stay halted until disconnect succeeds.
            connection?.disconnectPending = true
            connection?.busy = false
            connection?.problem = .storage
            return false
        }
        var credentialFailure = false
        for role in ModelRole.allCases {
            do {
                try services.vault.store(nil, for: role)
                connection?.profiles[role] = nil
            } catch {
                credentialFailure = true
                if let remaining = try? services.vault.load(role),
                   remaining.owner == connection?.account.id {
                    connection?.profiles[role] = remaining.profile
                }
            }
        }
        if credentialFailure {
            connection?.busy = false
            connection?.problem = .storage
            return false
        }
        do {
            try services.storage.remove()
        } catch {
            connection?.disconnectPending = true
            connection?.busy = false
            connection?.problem = .storage
            return false
        }
        services.auth.signOut()
        connection = nil
        signInIssue = nil
        storageBlocked = false
        lastSaved = nil
        accounts = SampleData.accounts
        settings.defaultAccountId = accounts.first?.id ?? "personal"
        if let restoredAutoSort { settings.automaticSorting = restoredAutoSort }
        UserDefaults.standard.set(false, forKey: "choseMailboxV1")
        resetDemo()
        return true
    }

    func noteRequest(_ service: String, _ detail: String) {
        let time = Date().formatted(date: .omitted, time: .shortened)
        networkLog.insert(NetworkActivityEntry(timestampLabel: time, service: service, detail: detail,
                                               stayedOnDevice: false), at: 0)
        if networkLog.count > 100 { networkLog = Array(networkLog.prefix(100)) }
    }

    func refreshAndWait() async {
        refreshMailbox()
        await syncWorker?.value
        await calendarWorker?.value
    }

    func refreshMailbox(loadMore: Bool = false) {
        guard let session = connection, !session.requiresSetup, !session.disconnectPending,
              !signingIn || !session.needsSignIn else { return }
        if loadMore && !session.busy {
            if session.nextPageToken != nil {
                wantsLoadMore = true
            } else {
                connection?.limit = min(GmailClient.maximum, session.limit + GmailClient.pageSize)
            }
        }
        if !loadMore { refreshCalendar() }
        restoreDueSnoozes()
        wantsRefresh = true
        startWorker()
    }

    @discardableResult
    func enqueue(_ change: GmailChange) -> Bool {
        enqueueAll(change.ids.isEmpty ? [] : [change])
    }

    @discardableResult
    func enqueueAll(_ changes: [GmailChange]) -> Bool {
        guard connected else { return true }
        guard connection?.disconnectPending != true else { return false }
        let nonEmpty = changes.filter { !$0.ids.isEmpty }
        guard !nonEmpty.isEmpty else { return persistMailbox() }
        connection?.pending.append(contentsOf: nonEmpty)
        guard persistMailbox() else { return false }
        if connection?.needsSignIn != true { startWorker() }
        return true
    }

    private func quarantine(_ change: GmailChange, reason: String) {
        let entry = QuarantinedGmailChange(change: change, reason: reason, recordedAt: Date())
        connection?.quarantined.insert(entry, at: 0)
        if let list = connection?.quarantined, list.count > 50 {
            connection?.quarantined = Array(list.prefix(50))
        }
        connection?.updateSyncNotice()
    }

    private func isPermanentQueueError(_ error: ConnectionError) -> Bool {
        error == .missing || error == .rejectedMessage
    }

    private func startWorker() {
        guard let account = connection?.account, connection?.disconnectPending != true, syncWorker == nil else { return }
        if let deadline = connection?.retryAfterDeadline {
            if deadline > Date() {
                connection?.problem = .limited
                return
            } else {
                connection?.retryAfterDeadline = nil
            }
        }
        let generation = syncGeneration
        connection?.busy = true
        connection?.problem = nil
        syncWorker = Task { [weak self] in
            guard let self else { return }
            defer {
                if generation == self.syncGeneration {
                    self.connection?.busy = false
                    self.syncWorker = nil
                }
            }
            var rateLimitAttempts = 0
            var deferredProblem: ConnectionError?
            do {
                while self.wantsRefresh || self.wantsLoadMore || self.connection?.pending.isEmpty == false {
                    try Task.checkCancellation()
                    if let deadline = self.connection?.retryAfterDeadline, deadline > Date() {
                        throw ConnectionError.limited
                    }
                    let token = try await self.services.auth.accessToken(for: account)
                    try Task.checkCancellation()
                    guard self.connection?.account.id == account.id, generation == self.syncGeneration
                    else { return }
                    if let pending = self.connection?.pending, !pending.isEmpty {
                        var deferredThreadIDs = Set<String>()
                        var deferredMessageIDs = Set<String>()
                        var idx = 0
                        while idx < (self.connection?.pending.count ?? 0) {
                            try Task.checkCancellation()
                            guard generation == self.syncGeneration,
                                  let change = self.connection?.pending[idx] else { return }
                            let overlapsDeferred = (change.threadID.map { deferredThreadIDs.contains($0) } == true)
                                || !deferredMessageIDs.isDisjoint(with: change.ids)
                            if overlapsDeferred {
                                if let tid = change.threadID { deferredThreadIDs.insert(tid) }
                                deferredMessageIDs.formUnion(change.ids)
                                idx += 1
                                continue
                            }
                            self.noteRequest("Gmail", "Sync \(change.label.rawValue.lowercased()) · \(change.ids.count) messages")
                            do {
                                let rejectedIDs = try await self.services.gmail.apply(change, token: token)
                                try Task.checkCancellation()
                                guard generation == self.syncGeneration,
                                      let removeAt = self.connection?.pending.firstIndex(where: { $0.id == change.id })
                                else { return }
                                self.connection?.pending.remove(at: removeAt)
                                if !rejectedIDs.isEmpty {
                                    let skipped = GmailChange(change.label, add: change.add, ids: rejectedIDs, threadID: change.threadID)
                                    self.quarantine(skipped, reason: ConnectionError.missing.localizedDescription)
                                }
                                self.connection?.retryAfterDeadline = nil
                                rateLimitAttempts = 0
                                guard self.persistMailbox() else { return }
                                continue
                            } catch is CancellationError { throw CancellationError() }
                            catch {
                                let failure = error as? ConnectionError ?? .unavailable
                                if self.isPermanentQueueError(failure) {
                                    guard generation == self.syncGeneration,
                                          let removeAt = self.connection?.pending.firstIndex(where: { $0.id == change.id })
                                    else { return }
                                    self.connection?.pending.remove(at: removeAt)
                                    self.quarantine(change, reason: failure.localizedDescription)
                                    guard self.persistMailbox() else { return }
                                    continue
                                }
                                if failure == .limited {
                                    let serverHint = self.services.gmail.retryAfterSeconds()
                                    let delay = min(300, max(1, serverHint ?? pow(2.0, Double(rateLimitAttempts + 1))))
                                    self.connection?.retryAfterDeadline = Date().addingTimeInterval(delay)
                                    _ = self.persistMailbox()
                                    if serverHint == nil || delay <= 10, rateLimitAttempts < 2 {
                                        rateLimitAttempts += 1
                                        try await self.services.sleepBackoff(delay)
                                        self.connection?.retryAfterDeadline = nil
                                        continue
                                    }
                                    throw ConnectionError.limited
                                }
                                if let tid = change.threadID { deferredThreadIDs.insert(tid) }
                                deferredMessageIDs.formUnion(change.ids)
                                deferredProblem = failure
                                if failure == .expired || failure == .wrongAccount || failure == .permissions ||
                                    failure == .forbidden || failure == .offline || failure == .storage {
                                    throw failure
                                }
                                idx += 1
                            }
                        }
                    }
                    if self.wantsRefresh || self.wantsLoadMore {
                        guard let current = self.connection else { return }
                        let loadNextPage = self.wantsLoadMore && current.nextPageToken != nil
                        let cursor = loadNextPage ? current.nextPageToken : nil
                        let requestedLimit = loadNextPage ? GmailClient.pageSize : current.limit
                        self.wantsRefresh = false
                        self.wantsLoadMore = false
                        if !loadNextPage {
                            self.connection?.visitedPageTokens.removeAll()
                        } else if let cursor {
                            self.connection?.visitedPageTokens.insert(cursor)
                        }
                        self.noteRequest("Gmail", loadNextPage ? "Load earlier conversations" : "Refresh inbox and changed conversations")
                        let page: GmailPage
                        do {
                            page = try await self.services.gmail.fetch(
                                token: token,
                                limit: requestedLimit,
                                cached: self.threads,
                                pageToken: cursor,
                                calendar: self.activeCalendar
                            )
                        } catch ConnectionError.limited {
                            let serverHint = self.services.gmail.retryAfterSeconds()
                            let delay = min(300, max(1, serverHint ?? pow(2.0, Double(rateLimitAttempts + 1))))
                            self.connection?.retryAfterDeadline = Date().addingTimeInterval(delay)
                            _ = self.persistMailbox()
                            if serverHint == nil || delay <= 10, rateLimitAttempts < 2 {
                                rateLimitAttempts += 1
                                try await self.services.sleepBackoff(delay)
                                self.connection?.retryAfterDeadline = nil
                                if loadNextPage { self.wantsLoadMore = true } else { self.wantsRefresh = true }
                                continue
                            }
                            throw ConnectionError.limited
                        }
                        try Task.checkCancellation()
                        guard generation == self.syncGeneration else { return }
                        self.connection?.retryAfterDeadline = nil
                        rateLimitAttempts = 0
                        self.merge(page, append: loadNextPage, previousCursor: cursor)
                        if deferredProblem != nil {
                            self.connection?.problem = deferredProblem
                            return
                        }
                    } else if let deferredProblem {
                        self.connection?.problem = deferredProblem
                        return
                    } else { return }
                }
            } catch is CancellationError { return }
            catch {
                guard generation == self.syncGeneration else { return }
                self.connection?.problem = error as? ConnectionError ?? .unavailable
            }
        }
    }

    private func reconstructedPrevious(for incoming: MailThread, cached: [String: MailThread]) -> MailThread? {
        if let existing = cached[incoming.id] { return existing }
        guard let saved = connection?.triage[incoming.id] else { return nil }
        let priorInbox = saved.lastTargetMessageID.map { [$0] } ?? []
        var stub = MailThread(
            id: incoming.id,
            accountId: incoming.accountId,
            senderName: incoming.senderName,
            senderEmail: incoming.senderEmail,
            subject: incoming.subject,
            preview: incoming.preview,
            timestampLabel: incoming.timestampLabel,
            ageDays: incoming.ageDays,
            category: incoming.category,
            defaultCategory: incoming.defaultCategory,
            classificationReason: incoming.classificationReason,
            aiConfidence: incoming.aiConfidence,
            isUnread: incoming.isUnread,
            isStarred: incoming.isStarred,
            needsReply: incoming.needsReply,
            hasDeadline: incoming.hasDeadline,
            isSuspicious: incoming.isSuspicious,
            isSensitiveContent: incoming.isSensitiveContent,
            isUncertain: incoming.isUncertain,
            isArchived: incoming.isArchived,
            snoozedUntil: nil,
            messages: []
        )
        stub.gmail = GmailThreadState(
            historyID: nil,
            received: incoming.gmail?.received ?? Date(),
            inboxIDs: priorInbox,
            unreadIDs: [],
            starredIDs: [],
            allMessageIDs: [],
            manuallySorted: saved.manuallySorted,
            replyOverride: nil,
            classifiedBy: nil,
            permittedModel: saved.permittedModel,
            permittedMessageIDs: saved.permittedMessageIDs,
            failedModelRevision: nil,
            wakeAt: nil,
            reply: nil
        )
        let sameTarget = saved.lastTargetMessageID == incoming.gmail?.inboxIDs.last
        if saved.manuallySorted || saved.classifiedBy != nil {
            stub.category = saved.category
            stub.classificationReason = saved.classificationReason
            stub.aiConfidence = saved.aiConfidence
            stub.isUncertain = saved.isUncertain
        }
        if sameTarget {
            stub.snoozedUntil = saved.snoozedUntil
            stub.gmail?.wakeAt = saved.wakeAt
            stub.gmail?.replyOverride = saved.replyOverride
            stub.gmail?.classifiedBy = saved.classifiedBy
            stub.gmail?.failedModelRevision = saved.failedModelRevision
        }
        return stub
    }

    private func replayPendingOps(onto threads: inout [MailThread]) {
        guard let pending = connection?.pending, !pending.isEmpty else { return }
        for change in pending {
            for idx in threads.indices {
                guard var meta = threads[idx].gmail else { continue }
                let knownIDs = meta.allMessageIDs
                    .union(meta.inboxIDs)
                    .union(meta.unreadIDs)
                    .union(meta.starredIDs)
                    .union(threads[idx].messages.map(\.id))
                let matchingIDs = change.ids.filter { knownIDs.contains($0) }
                guard !matchingIDs.isEmpty else { continue }
                let matchingSet = Set(matchingIDs)
                switch change.label {
                case .inbox:
                    if change.add {
                        for id in matchingIDs where !meta.inboxIDs.contains(id) {
                            meta.inboxIDs.append(id)
                        }
                        meta.restorableIDs.removeAll { matchingSet.contains($0) }
                    } else {
                        for id in matchingIDs where !meta.restorableIDs.contains(id) {
                            meta.restorableIDs.append(id)
                        }
                        meta.inboxIDs.removeAll { matchingSet.contains($0) }
                    }
                    let archived = meta.inboxIDs.isEmpty
                    threads[idx].isArchived = archived
                    if archived {
                        threads[idx].snoozedUntil = nil
                        meta.wakeAt = nil
                    }
                    meta.historyID = nil
                case .starred:
                    if change.add {
                        for id in matchingIDs where !meta.starredIDs.contains(id) {
                            meta.starredIDs.append(id)
                        }
                    } else {
                        meta.starredIDs.removeAll { matchingSet.contains($0) }
                    }
                    threads[idx].isStarred = !meta.starredIDs.isEmpty
                    meta.historyID = nil
                case .unread:
                    if change.add {
                        for id in matchingIDs where !meta.unreadIDs.contains(id) {
                            meta.unreadIDs.append(id)
                        }
                    } else {
                        meta.unreadIDs.removeAll { matchingSet.contains($0) }
                    }
                    threads[idx].isUnread = !meta.unreadIDs.isEmpty
                    meta.historyID = nil
                }
                threads[idx].gmail = meta
            }
        }
    }

    private func merge(_ page: GmailPage, append: Bool = false, previousCursor: String? = nil) {
        let prior = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let updatedIncoming = page.threads.map { updatedThread($0, previous: reconstructedPrevious(for: $0, cached: prior)) }
        let incomingIDs = Set(updatedIncoming.map(\.id))

        var addedNewInboxThread = false
        let combinedInbox: [MailThread]
        if append {
            // Compute existing non-archived thread IDs BEFORE excluding incomingIDs so
            // duplicate-only continuation pages are accurately detected as non-progressing.
            let existingIDs = Set(threads.filter { !$0.isArchived }.map(\.id))
            addedNewInboxThread = updatedIncoming.contains { !existingIDs.contains($0.id) }
            let existingInbox = threads.filter { !$0.isArchived && $0.snoozedUntil == nil && !incomingIDs.contains($0.id) }
            let merged = Array((existingInbox + updatedIncoming).prefix(GmailClient.maximum))
            combinedInbox = merged
            connection?.limit = max(connection?.limit ?? GmailClient.pageSize, merged.count)
        } else {
            combinedInbox = Array(updatedIncoming.prefix(GmailClient.maximum))
        }

        // Never silently drop snoozed threads that fell past the visible page limit or were evicted.
        let preservedSnoozed = threads.filter { $0.snoozedUntil != nil && !incomingIDs.contains($0.id) }
        let preservedArchived = threads.filter { $0.isArchived && !incomingIDs.contains($0.id) }.prefix(100)
        var mergedThreads = combinedInbox + preservedSnoozed + preservedArchived
        // Replay any deferred/in-flight pending ops so fresh fetches never clobber optimistic state.
        replayPendingOps(onto: &mergedThreads)
        threads = mergedThreads

        // Record seen message IDs AFTER updatedThread(...) so newly arrived messages
        // remain eligible for the currently consented model revision.
        recordSeenMessageIDs(from: page.threads)

        let nextCursor: String?
        if let token = page.nextPageToken,
           !token.isEmpty,
           token != previousCursor,
           connection?.visitedPageTokens.contains(token) != true,
           (!append || addedNewInboxThread),
           combinedInbox.count < GmailClient.maximum {
            nextCursor = token
        } else {
            nextCursor = nil
        }
        connection?.lastSync = Date()
        connection?.nextPageToken = nextCursor
        connection?.hasMore = nextCursor != nil
        restoreDueSnoozes()
        if let selectedThreadId, thread(byId: selectedThreadId) == nil { self.selectedThreadId = nil }
        if activeLayoutMode == .duo && activeTab == .inbox && selectedThreadId == nil { selectNextAvailableThread() }
        guard persistMailbox() else { return }
        startDecisions()
    }

    func restoreDueSnoozes(at now: Date = Date()) {
        var changed = false
        for index in threads.indices where threads[index].snoozedUntil != nil {
            if let wake = threads[index].gmail?.wakeAt, wake <= now {
                threads[index].snoozedUntil = nil
                threads[index].gmail?.wakeAt = nil
                changed = true
            }
        }
        if changed { persistMailbox() }
    }
}
