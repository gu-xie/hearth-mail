import Foundation

@MainActor
struct MailServices {
    var auth: any GoogleAuthorizing = GoogleSession()
    var storage: any MailboxStorage = ProtectedMailbox()
    var vault: any ModelVault = KeychainModels()
    var transport: any HTTPTransport = PrivateHTTP.shared
    var sendTick: @Sendable () async throws -> Void = { try await Task.sleep(for: .seconds(1)) }
    var calendars: GoogleCalendarClient { GoogleCalendarClient(transport: transport) }
    var gmail: GmailClient { GmailClient(transport: transport) }
    var models: ModelClient { ModelClient(transport: transport) }
}

struct MailConnection {
    let account: GoogleAccount
    var pending: [GmailChange] = []
    var requiresSetup = true
    var limit = GmailClient.pageSize
    var hasMore = false
    var lastSync: Date?
    var busy = false
    var problem: ConnectionError?
    var modelProblem: String?
    var calendarLink: CalendarLink?
    var calendarProblem: ConnectionError?
    var calendarBusy = false
    var calendarWriting = false
    var calendarAuthorizing = false
    var profiles: [ModelRole: ModelProfile] = [:]

    var needsSignIn: Bool { problem == .expired || problem == .wrongAccount || problem == .permissions || problem == .forbidden }
    var status: String {
        if let problem { return problem.localizedDescription }
        if !pending.isEmpty { return "\(pending.count) pending \(pending.count == 1 ? "change" : "changes")" }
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
            if !saved.requiresSetup { refreshMailbox() }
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
        connection = MailConnection(account: saved.account)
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
        connection?.requiresSetup = saved.requiresSetup
        connection?.limit = saved.limit
        connection?.lastSync = saved.lastSync
        connection?.hasMore = saved.hasMore
    }

    @discardableResult
    func persistMailbox() -> Bool {
        guard let current = connection else { return true }
        let snapshot = MailboxSnapshot(
            account: current.account, threads: threads, pending: current.pending, drafts: drafts, history: history,
            calendar: calendarEvents, rules: sweepRules, requiresSetup: current.requiresSetup,
            lastSync: current.lastSync, hasMore: current.hasMore, limit: current.limit, sent: sentDrafts, calendarLink: current.calendarLink
        )
        do {
            try services.storage.save(snapshot)
            lastSaved = snapshot
            return true
        } catch {
            if let saved = lastSaved { loadState(saved) }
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
        stopDecisions()
    }

    @discardableResult
    func disconnectGoogle() -> Bool {
        guard !signingIn, delivery?.submitted != true, connection?.calendarWriting != true,
              connection?.calendarAuthorizing != true else { return false }
        stopMailboxWork()
        do {
            for role in ModelRole.allCases {
                try services.vault.store(nil, for: role)
                connection?.profiles[role] = nil
            }
            try services.storage.remove()
        } catch {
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
        guard let session = connection, !session.requiresSetup, !signingIn || !session.needsSignIn else { return }
        if loadMore && !session.busy {
            connection?.limit = min(GmailClient.maximum, session.limit + GmailClient.pageSize)
        }
        if !loadMore { refreshCalendar() }
        restoreDueSnoozes()
        wantsRefresh = true
        startWorker()
    }

    @discardableResult
    func enqueue(_ change: GmailChange) -> Bool {
        guard connected else { return true }
        guard !change.ids.isEmpty else { return persistMailbox() }
        connection?.pending.append(change)
        guard persistMailbox() else { return false }
        if connection?.needsSignIn != true { startWorker() }
        return true
    }

    private func startWorker() {
        guard let account = connection?.account, syncWorker == nil else { return }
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
            do {
                while self.wantsRefresh || self.connection?.pending.isEmpty == false {
                    try Task.checkCancellation()
                    let token = try await self.services.auth.accessToken(for: account)
                    try Task.checkCancellation()
                    guard self.connection?.account.id == account.id, generation == self.syncGeneration
                    else { return }
                    if let change = self.connection?.pending.first {
                        self.noteRequest("Gmail", "Sync \(change.label.rawValue.lowercased()) · \(change.ids.count) messages")
                        try await self.services.gmail.apply(change, token: token)
                        try Task.checkCancellation()
                        guard generation == self.syncGeneration, self.connection?.pending.first?.id == change.id else { return }
                        self.connection?.pending.removeFirst()
                        guard self.persistMailbox() else { return }
                    } else if let current = self.connection {
                        self.wantsRefresh = false
                        self.noteRequest("Gmail", "Refresh inbox and changed conversations")
                        let page = try await self.services.gmail.fetch(token: token, limit: current.limit, cached: self.threads)
                        try Task.checkCancellation()
                        guard generation == self.syncGeneration else { return }
                        // A swipe may have landed while the list was in flight.
                        // Drain it and request fresh labels before publishing.
                        if self.connection?.pending.isEmpty == false {
                            self.wantsRefresh = true
                            continue
                        }
                        self.merge(page)
                    } else { return }
                }
            } catch is CancellationError { return }
            catch {
                guard generation == self.syncGeneration else { return }
                self.connection?.problem = error as? ConnectionError ?? .unavailable
            }
        }
    }

    private func merge(_ page: GmailPage) {
        let prior = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let ids = Set(page.threads.map(\.id))
        let archived = threads.filter { $0.isArchived && !ids.contains($0.id) }.prefix(100)
        let inbox = page.threads.map { updatedThread($0, previous: prior[$0.id]) }
        threads = inbox + archived
        connection?.lastSync = Date()
        connection?.hasMore = page.hasMore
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
