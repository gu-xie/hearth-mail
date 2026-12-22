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
    var contacts: GoogleContactsClient { GoogleContactsClient(transport: transport) }
    var gmail: GmailClient { GmailClient(transport: transport) }
    var models: ModelClient { ModelClient(transport: transport) }
}

struct MailConnection: Identifiable {
    let account: GoogleAccount
    var id: String { account.id }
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
    var calendarDisabledByUser = false
    var calendarProblem: ConnectionError?
    var calendarBusy = false
    var calendarWriting = false
    var calendarAuthorizing = false
    var contacts: [SyncedContact] = []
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
    var connected: Bool { !connections.isEmpty }
    var today: Date { connected ? Date() : SampleData.referenceToday }
    var anyConnectionBusy: Bool { connections.contains(where: \.busy) }
    var anyConnectionHasMore: Bool { connections.contains(where: \.hasMore) }

    func connection(forGoogleID id: String) -> MailConnection? {
        connections.first { $0.account.id == id }
    }

    func connection(forAccountID accountID: String) -> MailConnection? {
        if accountID == "google" { return connections.first }
        return connections.first { $0.account.mailboxID == accountID || $0.account.id == accountID }
    }

    func resolveGoogleConnection(forAccountID accountID: String, ownerID: String? = nil) -> MailConnection? {
        if let ownerID, let owned = connection(forGoogleID: ownerID) {
            if accountID == "google" || accountID == owned.account.mailboxID || accountID == owned.account.id {
                return owned
            }
            return nil
        }
        return connection(forAccountID: accountID)
    }

    func mutateConnection(forGoogleID id: String, _ update: (inout MailConnection) -> Void) {
        guard let idx = connections.firstIndex(where: { $0.account.id == id }) else { return }
        update(&connections[idx])
    }

    func restoreAccount() {
        guard connections.isEmpty else { return }
        do {
            storageBlocked = false
            guard let saved = try services.storage.read() else {
                if GoogleAccount.isGoogleMailboxID(settings.defaultAccountId) {
                    settings.defaultAccountId = "personal"
                }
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

    /// Connects the first Gmail account (or re-authenticates the primary account if already connected).
    /// When `autoFinishSetup` is true, drops straight into a live syncing Inbox with Mail, Calendar,
    /// and Contacts all enabled from the single Google sign-in.
    func connectGoogle(autoFinishSetup: Bool = false) async {
        guard !signingIn, !storageBlocked, syncWorker == nil,
              !connections.contains(where: \.calendarAuthorizing) else { return }
        signInIssue = nil
        signingIn = true
        defer { signingIn = false }
        let previous = connection?.account
        do {
            let account = try await services.auth.signIn(matching: previous)
            guard !Task.isCancelled, previous?.id == connection?.account.id else {
                services.auth.signOut(account: account)
                return
            }
            if let previous {
                guard previous.id == account.id else { throw ConnectionError.wrongAccount }
                mutateConnection(forGoogleID: previous.id) { $0.problem = nil }
                refreshMailbox()
                return
            }
            let fresh = MailboxSnapshot(account: account, requiresSetup: !autoFinishSetup)
            // Avoid inheriting consent or keys that survived an uninstall.
            for role in ModelRole.allCases { try services.vault.store(nil, for: role) }
            try services.storage.save(fresh)
            install(fresh)
            noteRequest("Google Sign-In", "Signed in for Gmail, Calendar & Contacts")
            if autoFinishSetup {
                UserDefaults.standard.set(true, forKey: "choseMailboxV1")
                refreshMailbox()
            }
        } catch {
            if previous == nil { services.auth.signOut() }
            signInIssue = error as? ConnectionError ?? .signIn
        }
    }

    /// Re-authenticates a specific connected Gmail account when its token expires or permissions change.
    func reauthenticateGoogle(accountID: String) async {
        guard !signingIn, !storageBlocked,
              let existing = connection(forAccountID: accountID),
              !connections.contains(where: \.calendarAuthorizing) else { return }
        signInIssue = nil
        signingIn = true
        defer { signingIn = false }
        do {
            let refreshed = try await services.auth.signIn(matching: existing.account)
            guard !Task.isCancelled else { return }
            guard refreshed.id == existing.account.id else { throw ConnectionError.wrongAccount }
            mutateConnection(forGoogleID: existing.account.id) {
                $0.problem = nil
                $0.calendarProblem = nil
            }
            noteRequest("Google Sign-In", "Re-authenticated Gmail account")
            refreshMailbox()
        } catch {
            signInIssue = error as? ConnectionError ?? .signIn
        }
    }

    /// Adds another Gmail / Google Workspace account alongside existing connected accounts.
    /// Immediately syncs its Mail, Calendar, and Contacts into the unified workspace.
    @discardableResult
    func addGoogleAccount() async -> Bool {
        if connections.isEmpty {
            await connectGoogle(autoFinishSetup: true)
            return connected
        }
        guard !signingIn, !storageBlocked,
              !connections.contains(where: \.calendarAuthorizing) else { return false }
        signInIssue = nil
        signingIn = true
        defer { signingIn = false }
        do {
            let account = try await services.auth.signIn(matching: nil)
            guard !Task.isCancelled else { return false }
            if let existing = connection(forGoogleID: account.id) {
                mutateConnection(forGoogleID: existing.account.id) {
                    $0.problem = nil
                    $0.calendarProblem = nil
                }
                showToast("\(account.email) is already connected", actionLabel: nil)
                refreshMailbox()
                return true
            }
            var added = MailConnection(account: account)
            added.requiresSetup = false
            connections.append(added)
            accounts = connections.map(\.account.mailbox)
            guard persistMailbox() else {
                connections.removeAll { $0.account.id == account.id }
                accounts = connections.map(\.account.mailbox)
                return false
            }
            noteRequest("Google Sign-In", "Connected additional Gmail account for Mail, Calendar & Contacts")
            showToast("Connected \(account.email)", actionLabel: nil, duration: 2.5, confirmationIcon: "checkmark")
            refreshMailbox()
            return true
        } catch {
            signInIssue = error as? ConnectionError ?? .signIn
            return false
        }
    }

    @discardableResult
    func finishSetup() -> Bool {
        guard connected else { return false }
        for idx in connections.indices {
            connections[idx].requiresSetup = false
        }
        guard persistMailbox() else { return false }
        refreshMailbox()
        return true
    }

    private func install(_ saved: MailboxSnapshot) {
        stopMailboxWork()
        let priorSampleAutoSort = saved.sampleAutomaticSorting ?? settings.automaticSorting
        let snapshots = saved.allAccountSnapshots
        var restoredConnections: [MailConnection] = []
        for (idx, snap) in snapshots.enumerated() {
            var conn = MailConnection(account: snap.account)
            if idx == 0 {
                conn.sampleAutomaticSorting = priorSampleAutoSort
                conn.requiresSetup = saved.requiresSetup
            } else {
                conn.requiresSetup = false
            }
            restoredConnections.append(conn)
        }
        connections = restoredConnections
        accounts = connections.map(\.account.mailbox)
        settings.defaultAccountId = connections.first?.account.mailboxID ?? "personal"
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
        let primaryMailboxID = saved.account.mailboxID
        threads = saved.threads.map { original in
            var thread = original
            if thread.accountId == "google" {
                thread.accountId = primaryMailboxID
            }
            return thread
        }
        drafts = saved.drafts.map { original in
            var draft = original
            if draft.accountId == "google" {
                draft.accountId = primaryMailboxID
            }
            if draft.googleOwnerID == nil {
                draft.googleOwnerID = connection(forAccountID: draft.accountId)?.account.id ?? saved.account.id
            }
            return draft
        }
        sentDrafts = (saved.sent ?? []).map { original in
            var sent = original
            if sent.accountId == "google" { sent.accountId = primaryMailboxID }
            return sent
        }
        history = saved.history
        calendarEvents = saved.calendar
        sweepRules = saved.rules

        let snapshots = saved.allAccountSnapshots
        var allContacts: [SyncedContact] = []
        for idx in connections.indices where idx < snapshots.count {
            let snap = snapshots[idx]
            let accountMailboxID = snap.account.mailboxID
            connections[idx].calendarLink = snap.calendarLink
            connections[idx].calendarDisabledByUser = snap.calendarDisabledByUser
            connections[idx].pending = snap.pending
            connections[idx].quarantined = snap.quarantined ?? []
            connections[idx].updateSyncNotice()
            connections[idx].triage = snap.triage ?? [:]
            connections[idx].contacts = snap.contacts ?? []
            allContacts.append(contentsOf: connections[idx].contacts)

            var seededSeen = snap.seenMessageIDs
            for thread in threads where thread.accountId == accountMailboxID {
                if let meta = thread.gmail {
                    seededSeen.formUnion(meta.allMessageIDs)
                    seededSeen.formUnion(meta.inboxIDs)
                    seededSeen.formUnion(meta.starredIDs)
                    seededSeen.formUnion(meta.unreadIDs)
                    seededSeen.formUnion(meta.restorableIDs)
                }
                for msg in thread.messages { seededSeen.insert(msg.id) }
            }
            if idx == 0 {
                for record in saved.history {
                    if let ids = record.gmailInboxIDs { seededSeen.formUnion(ids) }
                }
            }
            for change in snap.pending { seededSeen.formUnion(change.ids) }
            for item in snap.quarantined ?? [] { seededSeen.formUnion(item.change.ids) }

            connections[idx].seenMessageIDs = seededSeen
            if idx == 0 {
                connections[idx].requiresSetup = saved.requiresSetup
                connections[idx].sampleAutomaticSorting = saved.sampleAutomaticSorting ?? connections[idx].sampleAutomaticSorting
            } else {
                connections[idx].requiresSetup = false
            }
            connections[idx].limit = snap.limit
            connections[idx].lastSync = snap.lastSync
            connections[idx].hasMore = snap.hasMore
            connections[idx].nextPageToken = snap.nextPageToken
            connections[idx].disconnectPending = snap.disconnectPending
            if let deadline = snap.retryAfterDeadline, deadline > Date() {
                connections[idx].retryAfterDeadline = deadline
            } else {
                connections[idx].retryAfterDeadline = nil
            }
            connections[idx].visitedPageTokens.removeAll()
        }
        syncedContacts = allContacts
    }

    private func syncTriageCache() {
        let now = Date()
        for idx in connections.indices {
            let accountMailboxID = connections[idx].account.mailboxID
            var triage = connections[idx].triage
            for thread in threads where thread.accountId == accountMailboxID {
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
                    triage.removeValue(forKey: thread.id)
                }
            }
            if triage.count > 1_000 {
                var trimmed = triage.filter { $0.value.snoozedUntil != nil || $0.value.manuallySorted || $0.value.replyOverride != nil }
                let overflow = triage
                    .filter { trimmed[$0.key] == nil }
                    .sorted { $0.value.updatedAt > $1.value.updatedAt }
                    .prefix(max(0, 1_000 - trimmed.count))
                for (key, value) in overflow { trimmed[key] = value }
                triage = trimmed
            }
            connections[idx].triage = triage
        }
    }

    private func recordSeenMessageIDs(forGoogleID googleID: String, from pageThreads: [MailThread]) {
        guard let idx = connections.firstIndex(where: { $0.account.id == googleID }) else { return }
        let accountMailboxID = connections[idx].account.mailboxID
        var seen = connections[idx].seenMessageIDs
        for thread in threads where thread.accountId == accountMailboxID {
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
        for change in connections[idx].pending {
            seen.formUnion(change.ids)
        }
        for item in connections[idx].quarantined {
            seen.formUnion(item.change.ids)
        }
        connections[idx].seenMessageIDs = seen
    }

    @discardableResult
    func persistMailbox() -> Bool {
        guard let primary = connections.first else { return true }
        syncTriageCache()
        let updatedPrimary = connections[0]
        let activeDeadline: Date? = {
            if let deadline = updatedPrimary.retryAfterDeadline, deadline > Date() { return deadline }
            return nil
        }()
        let additional: [AccountSnapshot]? = connections.count > 1
            ? connections.dropFirst().map { conn in
                let deadline: Date? = (conn.retryAfterDeadline.map { $0 > Date() ? $0 : nil }) ?? nil
                return AccountSnapshot(
                    account: conn.account,
                    pending: conn.pending,
                    lastSync: conn.lastSync,
                    hasMore: conn.hasMore,
                    limit: conn.limit,
                    calendarLink: conn.calendarLink,
                    calendarDisabledByUser: conn.calendarDisabledByUser,
                    seenMessageIDs: conn.seenMessageIDs,
                    quarantined: conn.quarantined.isEmpty ? nil : conn.quarantined,
                    triage: conn.triage.isEmpty ? nil : conn.triage,
                    nextPageToken: conn.nextPageToken,
                    retryAfterDeadline: deadline,
                    disconnectPending: conn.disconnectPending,
                    contacts: conn.contacts.isEmpty ? nil : conn.contacts
                )
            }
            : nil

        let snapshot = MailboxSnapshot(
            account: primary.account,
            additionalAccounts: additional,
            threads: threads,
            pending: updatedPrimary.pending,
            drafts: drafts,
            history: history,
            calendar: calendarEvents,
            contacts: updatedPrimary.contacts.isEmpty ? nil : updatedPrimary.contacts,
            rules: sweepRules,
            requiresSetup: updatedPrimary.requiresSetup,
            lastSync: updatedPrimary.lastSync,
            hasMore: updatedPrimary.hasMore,
            limit: updatedPrimary.limit,
            sent: sentDrafts,
            calendarLink: updatedPrimary.calendarLink,
            calendarDisabledByUser: updatedPrimary.calendarDisabledByUser,
            seenMessageIDs: updatedPrimary.seenMessageIDs,
            quarantined: updatedPrimary.quarantined.isEmpty ? nil : updatedPrimary.quarantined,
            triage: updatedPrimary.triage.isEmpty ? nil : updatedPrimary.triage,
            nextPageToken: updatedPrimary.nextPageToken,
            retryAfterDeadline: activeDeadline,
            disconnectPending: updatedPrimary.disconnectPending,
            sampleAutomaticSorting: updatedPrimary.sampleAutomaticSorting
        )
        do {
            try services.storage.save(snapshot)
            lastSaved = snapshot
            return true
        } catch {
            let wasDisconnectPending = updatedPrimary.disconnectPending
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
        contactsGeneration = UUID()
        contactsWorker?.cancel()
        contactsWorker = nil
        syncGeneration = UUID()
        syncWorker?.cancel()
        syncWorker = nil
        wantsRefresh = false
        wantsLoadMore = false
        loadMoreAccountID = nil
        stopDecisions()
    }

    /// Disconnects a specific Gmail account (when `accountID` is provided and multiple accounts exist),
    /// or disconnects all Gmail accounts and resets to the sample inbox when removing the last account.
    @discardableResult
    func disconnectGoogle(accountID: String? = nil) -> Bool {
        guard !signingIn, delivery?.submitted != true,
              !connections.contains(where: \.calendarWriting),
              !connections.contains(where: \.calendarAuthorizing) else { return false }

        // Removing a single account while at least one other Gmail account stays connected.
        if let accountID, connections.count > 1,
           let removeIdx = connections.firstIndex(where: { $0.account.id == accountID || $0.account.mailboxID == accountID }) {
            let target = connections[removeIdx]
            stopMailboxWork()
            let targetMailboxID = target.account.mailboxID
            let targetGoogleID = target.account.id
            let priorConnections = connections
            let priorAccounts = accounts
            let priorThreads = threads
            let priorDrafts = drafts
            let priorSent = sentDrafts
            let priorCalendar = calendarEvents
            let priorContacts = syncedContacts

            connections.remove(at: removeIdx)
            accounts = connections.map(\.account.mailbox)
            threads.removeAll { $0.accountId == targetMailboxID }
            drafts.removeAll { $0.accountId == targetMailboxID || $0.googleOwnerID == targetGoogleID }
            sentDrafts.removeAll { $0.accountId == targetMailboxID || $0.googleOwnerID == targetGoogleID }
            calendarEvents.removeAll { $0.google?.accountID == targetGoogleID }
            syncedContacts = connections.flatMap(\.contacts)
            if selectedAccountId == targetMailboxID { selectedAccountId = nil }
            if settings.defaultAccountId == targetMailboxID {
                settings.defaultAccountId = connections.first?.account.mailboxID ?? "personal"
            }
            if let selectedThreadId, thread(byId: selectedThreadId) == nil { self.selectedThreadId = nil }
            guard persistMailbox() else {
                connections = priorConnections
                accounts = priorAccounts
                threads = priorThreads
                drafts = priorDrafts
                sentDrafts = priorSent
                calendarEvents = priorCalendar
                syncedContacts = priorContacts
                return false
            }
            services.auth.signOut(account: target.account)
            showToast("Disconnected \(target.account.email)", actionLabel: nil)
            return true
        }

        let restoredAutoSort = connection?.sampleAutomaticSorting
        stopMailboxWork()
        // Persist disconnectPending BEFORE deleting credentials so a crash or partial
        // Keychain failure leaves relaunches safely halted in recovery state.
        connection?.disconnectPending = true
        guard persistMailbox() else {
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
        connections.removeAll()
        syncedContacts.removeAll()
        resolvedInlineImages.removeAll()
        hydratingThreadIDs.removeAll()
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
        await contactsWorker?.value
    }

    func refreshMailbox(loadMore: Bool = false) {
        guard let primary = connection, !primary.requiresSetup, !primary.disconnectPending,
              !signingIn || !primary.needsSignIn else { return }
        if loadMore && !anyConnectionBusy {
            let targetID = selectedAccountId ?? connections.first(where: \.hasMore)?.account.mailboxID ?? primary.account.mailboxID
            if let idx = connections.firstIndex(where: { $0.account.mailboxID == targetID }) {
                if connections[idx].nextPageToken != nil {
                    wantsLoadMore = true
                    loadMoreAccountID = connections[idx].account.id
                } else {
                    connections[idx].limit = min(GmailClient.maximum, connections[idx].limit + GmailClient.pageSize)
                }
            }
        }
        if !loadMore {
            refreshCalendar()
            refreshContacts()
        }
        restoreDueSnoozes()
        wantsRefresh = true
        startWorker()
    }

    /// Syncs Google Contacts for every connected Gmail account quietly in the background.
    /// Declining `contacts.readonly` never blocks Gmail or Calendar.
    func refreshContacts() {
        guard connected, connection?.requiresSetup == false, connection?.disconnectPending != true,
              contactsWorker == nil else { return }
        let generation = UUID()
        contactsGeneration = generation
        let accountsToSync = connections.filter { !$0.disconnectPending }.map(\.account)
        contactsWorker = Task { [weak self] in
            guard let self else { return }
            defer {
                if generation == self.contactsGeneration {
                    self.contactsWorker = nil
                }
            }
            var anyUpdated = false
            for account in accountsToSync {
                if Task.isCancelled || generation != self.contactsGeneration { return }
                do {
                    let token = try await self.services.auth.contactsToken(for: account)
                    try Task.checkCancellation()
                    let fetched = try await self.services.contacts.fetchContacts(token: token, accountID: account.mailboxID)
                    try Task.checkCancellation()
                    guard generation == self.contactsGeneration,
                          let idx = self.connections.firstIndex(where: { $0.account.id == account.id }) else { continue }
                    if self.connections[idx].contacts != fetched {
                        self.connections[idx].contacts = fetched
                        anyUpdated = true
                    }
                    self.noteRequest("Google Contacts", "Synced \(fetched.count) contacts")
                } catch is CancellationError {
                    return
                } catch {
                    // Contacts sync is opportunistic; never block mail or calendar if declined or offline.
                    continue
                }
            }
            if anyUpdated, generation == self.contactsGeneration {
                self.syncedContacts = self.connections.flatMap(\.contacts)
                _ = self.persistMailbox()
            }
        }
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
        for change in nonEmpty {
            let targetIdx: Int
            if let accID = change.accountID,
               let found = connections.firstIndex(where: { $0.account.mailboxID == accID || $0.account.id == accID }) {
                targetIdx = found
            } else {
                targetIdx = 0
            }
            connections[targetIdx].pending.append(change)
        }
        guard persistMailbox() else { return false }
        if connections.contains(where: { !$0.needsSignIn && (!$0.pending.isEmpty) }) {
            startWorker()
        }
        return true
    }

    private func quarantine(_ change: GmailChange, reason: String, forGoogleID googleID: String) {
        mutateConnection(forGoogleID: googleID) { conn in
            let entry = QuarantinedGmailChange(change: change, reason: reason, recordedAt: Date())
            conn.quarantined.insert(entry, at: 0)
            if conn.quarantined.count > 50 {
                conn.quarantined = Array(conn.quarantined.prefix(50))
            }
            conn.updateSyncNotice()
        }
    }

    private func isPermanentQueueError(_ error: ConnectionError) -> Bool {
        error == .missing || error == .rejectedMessage
    }

    private func startWorker() {
        guard !connections.isEmpty, connection?.disconnectPending != true, syncWorker == nil else { return }
        let generation = syncGeneration
        for idx in connections.indices where !connections[idx].disconnectPending {
            if let deadline = connections[idx].retryAfterDeadline {
                if deadline > Date() {
                    connections[idx].problem = .limited
                } else {
                    connections[idx].retryAfterDeadline = nil
                    connections[idx].problem = nil
                }
            } else {
                connections[idx].problem = nil
            }
        }
        let hasRunnable = connections.contains { conn in
            !conn.disconnectPending && (conn.retryAfterDeadline.map { $0 <= Date() } ?? true)
        }
        guard hasRunnable else { return }
        for idx in connections.indices where !connections[idx].disconnectPending {
            connections[idx].busy = true
        }
        syncWorker = Task { [weak self] in
            guard let self else { return }
            defer {
                if generation == self.syncGeneration {
                    for idx in self.connections.indices {
                        self.connections[idx].busy = false
                    }
                    self.syncWorker = nil
                }
            }
            while self.wantsRefresh || self.wantsLoadMore || self.connections.contains(where: {
                !$0.disconnectPending && !$0.pending.isEmpty && $0.problem == nil
            }) {
                if Task.isCancelled || generation != self.syncGeneration { return }
                let doRefresh = self.wantsRefresh
                let doLoadMore = self.wantsLoadMore
                let targetLoadMoreID = self.loadMoreAccountID
                self.wantsRefresh = false
                self.wantsLoadMore = false
                self.loadMoreAccountID = nil

                let accountIDs = self.connections.filter { !$0.disconnectPending && $0.problem == nil }.map(\.account.id)
                if accountIDs.isEmpty { break }
                for googleID in accountIDs {
                    if Task.isCancelled || generation != self.syncGeneration { return }
                    let shouldLoadMoreHere = doLoadMore && (targetLoadMoreID == nil || targetLoadMoreID == googleID)
                    await self.syncAccount(
                        googleID: googleID,
                        generation: generation,
                        refresh: doRefresh,
                        loadMore: shouldLoadMoreHere
                    )
                }
            }
        }
    }

    private func syncAccount(googleID: String, generation: UUID, refresh: Bool, loadMore: Bool) async {
        guard let initial = connection(forGoogleID: googleID), !initial.disconnectPending else { return }
        let account = initial.account
        let hasPending = !initial.pending.isEmpty
        guard refresh || loadMore || hasPending else { return }

        var rateLimitAttempts = 0
        var deferredProblem: ConnectionError?
        var shouldFetch = refresh || loadMore
        var fetchNextPage = loadMore && initial.nextPageToken != nil

        do {
            while shouldFetch || (connection(forGoogleID: googleID)?.pending.isEmpty == false) {
                try Task.checkCancellation()
                guard generation == syncGeneration,
                      let current = connection(forGoogleID: googleID),
                      !current.disconnectPending else { return }
                if let deadline = current.retryAfterDeadline, deadline > Date() {
                    throw ConnectionError.limited
                }
                let token = try await services.auth.accessToken(for: account)
                try Task.checkCancellation()
                guard generation == syncGeneration, connection(forGoogleID: googleID) != nil else { return }

                if let pending = connection(forGoogleID: googleID)?.pending, !pending.isEmpty {
                    var deferredThreadIDs = Set<String>()
                    var deferredMessageIDs = Set<String>()
                    var idx = 0
                    while idx < (connection(forGoogleID: googleID)?.pending.count ?? 0) {
                        try Task.checkCancellation()
                        guard generation == syncGeneration,
                              let change = connection(forGoogleID: googleID)?.pending[idx] else { return }
                        let overlapsDeferred = (change.threadID.map { deferredThreadIDs.contains($0) } == true)
                            || !deferredMessageIDs.isDisjoint(with: change.ids)
                        if overlapsDeferred {
                            if let tid = change.threadID { deferredThreadIDs.insert(tid) }
                            deferredMessageIDs.formUnion(change.ids)
                            idx += 1
                            continue
                        }
                        noteRequest("Gmail", "Sync \(change.label.rawValue.lowercased()) · \(change.ids.count) messages")
                        do {
                            let rejectedIDs = try await services.gmail.apply(change, token: token)
                            try Task.checkCancellation()
                            guard generation == syncGeneration,
                                  let cIdx = connections.firstIndex(where: { $0.account.id == googleID }),
                                  let removeAt = connections[cIdx].pending.firstIndex(where: { $0.id == change.id })
                            else { return }
                            connections[cIdx].pending.remove(at: removeAt)
                            if !rejectedIDs.isEmpty {
                                let skipped = GmailChange(change.label, add: change.add, ids: rejectedIDs, threadID: change.threadID, accountID: change.accountID)
                                quarantine(skipped, reason: ConnectionError.missing.localizedDescription, forGoogleID: googleID)
                            }
                            mutateConnection(forGoogleID: googleID) { $0.retryAfterDeadline = nil }
                            rateLimitAttempts = 0
                            guard persistMailbox() else { return }
                            continue
                        } catch is CancellationError { throw CancellationError() }
                        catch {
                            let failure = error as? ConnectionError ?? .unavailable
                            if isPermanentQueueError(failure) {
                                guard generation == syncGeneration,
                                      let cIdx = connections.firstIndex(where: { $0.account.id == googleID }),
                                      let removeAt = connections[cIdx].pending.firstIndex(where: { $0.id == change.id })
                                else { return }
                                connections[cIdx].pending.remove(at: removeAt)
                                quarantine(change, reason: failure.localizedDescription, forGoogleID: googleID)
                                guard persistMailbox() else { return }
                                continue
                            }
                            if failure == .limited {
                                let serverHint = services.gmail.retryAfterSeconds()
                                let delay = min(300, max(1, serverHint ?? pow(2.0, Double(rateLimitAttempts + 1))))
                                mutateConnection(forGoogleID: googleID) { $0.retryAfterDeadline = Date().addingTimeInterval(delay) }
                                _ = persistMailbox()
                                if serverHint == nil || delay <= 10, rateLimitAttempts < 2 {
                                    rateLimitAttempts += 1
                                    try await services.sleepBackoff(delay)
                                    mutateConnection(forGoogleID: googleID) { $0.retryAfterDeadline = nil }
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

                if shouldFetch {
                    guard let current = connection(forGoogleID: googleID) else { return }
                    let loadNextPage = fetchNextPage && current.nextPageToken != nil
                    let cursor = loadNextPage ? current.nextPageToken : nil
                    let requestedLimit = loadNextPage ? GmailClient.pageSize : current.limit
                    shouldFetch = false
                    fetchNextPage = false
                    if !loadNextPage {
                        mutateConnection(forGoogleID: googleID) { $0.visitedPageTokens.removeAll() }
                    } else if let cursor {
                        mutateConnection(forGoogleID: googleID) { $0.visitedPageTokens.insert(cursor) }
                    }
                    noteRequest("Gmail", loadNextPage ? "Load earlier conversations" : "Refresh inbox and changed conversations")
                    let accountThreads = threads.filter { $0.accountId == account.mailboxID }
                    let page: GmailPage
                    do {
                        page = try await services.gmail.fetch(
                            token: token,
                            accountID: account.mailboxID,
                            limit: requestedLimit,
                            cached: accountThreads,
                            pageToken: cursor,
                            calendar: activeCalendar
                        )
                    } catch ConnectionError.limited {
                        let serverHint = services.gmail.retryAfterSeconds()
                        let delay = min(300, max(1, serverHint ?? pow(2.0, Double(rateLimitAttempts + 1))))
                        mutateConnection(forGoogleID: googleID) { $0.retryAfterDeadline = Date().addingTimeInterval(delay) }
                        _ = persistMailbox()
                        if serverHint == nil || delay <= 10, rateLimitAttempts < 2 {
                            rateLimitAttempts += 1
                            try await services.sleepBackoff(delay)
                            mutateConnection(forGoogleID: googleID) { $0.retryAfterDeadline = nil }
                            shouldFetch = true
                            fetchNextPage = loadNextPage
                            continue
                        }
                        throw ConnectionError.limited
                    }
                    try Task.checkCancellation()
                    guard generation == syncGeneration else { return }
                    mutateConnection(forGoogleID: googleID) { $0.retryAfterDeadline = nil }
                    rateLimitAttempts = 0
                    merge(page, forGoogleID: googleID, append: loadNextPage, previousCursor: cursor)
                    if deferredProblem != nil {
                        mutateConnection(forGoogleID: googleID) { $0.problem = deferredProblem }
                        return
                    }
                } else if let deferredProblem {
                    mutateConnection(forGoogleID: googleID) { $0.problem = deferredProblem }
                    return
                } else {
                    return
                }
            }
        } catch is CancellationError { return }
        catch {
            guard generation == syncGeneration else { return }
            mutateConnection(forGoogleID: googleID) { $0.problem = error as? ConnectionError ?? .unavailable }
        }
    }

    private func reconstructedPrevious(for incoming: MailThread, forGoogleID googleID: String, cached: [String: MailThread]) -> MailThread? {
        if let existing = cached[incoming.id] { return existing }
        guard let saved = connection(forGoogleID: googleID)?.triage[incoming.id] else { return nil }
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
            reply: nil,
            remoteThreadID: incoming.gmail?.remoteThreadID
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

    private func replayPendingOps(onto threads: inout [MailThread], forGoogleID googleID: String) {
        guard let conn = connection(forGoogleID: googleID), !conn.pending.isEmpty else { return }
        let accountMailboxID = conn.account.mailboxID
        for change in conn.pending {
            for idx in threads.indices where threads[idx].accountId == accountMailboxID {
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

    private func merge(_ page: GmailPage, forGoogleID googleID: String, append: Bool = false, previousCursor: String? = nil) {
        guard let conn = connection(forGoogleID: googleID) else { return }
        let accountMailboxID = conn.account.mailboxID
        let otherAccountThreads = threads.filter { $0.accountId != accountMailboxID }
        let otherAccountIDs = Set(otherAccountThreads.map(\.id))
        let accountExisting = threads.filter { $0.accountId == accountMailboxID }

        let prior = Dictionary(accountExisting.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let normalizedIncoming: [MailThread] = page.threads.map { raw in
            var item = raw
            // Avoid ID collisions if two distinct Gmail accounts ever return an identical raw thread ID.
            if otherAccountIDs.contains(item.id) {
                item = MailThread(
                    id: "\(accountMailboxID)::\(raw.id)",
                    accountId: accountMailboxID,
                    senderName: raw.senderName,
                    senderEmail: raw.senderEmail,
                    subject: raw.subject,
                    preview: raw.preview,
                    timestampLabel: raw.timestampLabel,
                    ageDays: raw.ageDays,
                    category: raw.category,
                    defaultCategory: raw.defaultCategory,
                    classificationReason: raw.classificationReason,
                    aiConfidence: raw.aiConfidence,
                    isUnread: raw.isUnread,
                    isStarred: raw.isStarred,
                    needsReply: raw.needsReply,
                    hasDeadline: raw.hasDeadline,
                    isSuspicious: raw.isSuspicious,
                    isSensitiveContent: raw.isSensitiveContent,
                    isUncertain: raw.isUncertain,
                    isArchived: raw.isArchived,
                    snoozedUntil: raw.snoozedUntil,
                    messages: raw.messages
                )
                item.gmail = raw.gmail
            }
            return item
        }
        let updatedIncoming = normalizedIncoming.map {
            updatedThread($0, previous: reconstructedPrevious(for: $0, forGoogleID: googleID, cached: prior))
        }
        let incomingIDs = Set(updatedIncoming.map(\.id))

        var addedNewInboxThread = false
        let combinedInbox: [MailThread]
        if append {
            let existingIDs = Set(accountExisting.filter { !$0.isArchived }.map(\.id))
            addedNewInboxThread = updatedIncoming.contains { !existingIDs.contains($0.id) }
            let existingInbox = accountExisting.filter { !$0.isArchived && $0.snoozedUntil == nil && !incomingIDs.contains($0.id) }
            let merged = Array((existingInbox + updatedIncoming).prefix(GmailClient.maximum))
            combinedInbox = merged
            mutateConnection(forGoogleID: googleID) { $0.limit = max($0.limit, merged.count) }
        } else {
            combinedInbox = Array(updatedIncoming.prefix(GmailClient.maximum))
        }

        let preservedSnoozed = accountExisting.filter { $0.snoozedUntil != nil && !incomingIDs.contains($0.id) }
        let preservedArchived = accountExisting.filter { $0.isArchived && !incomingIDs.contains($0.id) }.prefix(100)
        var accountMerged = combinedInbox + preservedSnoozed + preservedArchived
        replayPendingOps(onto: &accountMerged, forGoogleID: googleID)

        if otherAccountThreads.isEmpty {
            threads = accountMerged
        } else {
            // Interleave multiple Gmail accounts chronologically (newest first) in the unified inbox.
            var unified = otherAccountThreads + accountMerged
            unified.sort { lhs, rhs in
                let lhsDate = lhs.gmail?.received ?? .distantPast
                let rhsDate = rhs.gmail?.received ?? .distantPast
                if lhsDate != rhsDate { return lhsDate > rhsDate }
                return lhs.id < rhs.id
            }
            threads = unified
        }

        recordSeenMessageIDs(forGoogleID: googleID, from: page.threads)

        let nextCursor: String?
        if let token = page.nextPageToken,
           !token.isEmpty,
           token != previousCursor,
           connection(forGoogleID: googleID)?.visitedPageTokens.contains(token) != true,
           (!append || addedNewInboxThread),
           combinedInbox.count < GmailClient.maximum {
            nextCursor = token
        } else {
            nextCursor = nil
        }
        mutateConnection(forGoogleID: googleID) {
            $0.lastSync = Date()
            $0.nextPageToken = nextCursor
            $0.hasMore = nextCursor != nil
        }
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

    /// Returns merged inline `cid:` -> `data:image/...;base64,...` map for a message,
    /// combining any inline parts already embedded in the MIME payload with on-demand
    /// fetched Gmail attachment parts cached in memory.
    func inlineImages(for message: ThreadMessage) -> [String: String] {
        var merged = message.inlineImages
        if let cached = resolvedInlineImages[message.id] {
            for (k, v) in cached where merged[k] == nil {
                merged[k] = v
            }
        }
        return merged
    }

    /// Hydrates full HTML bodies and inline CID metadata on demand when opening a connected
    /// thread cached before `GmailThreadState.currentContentVersion` (e.g. archived or snoozed
    /// threads, or inbox threads opened before the initial background refresh finishes).
    func hydrateThreadHTMLIfNeeded(threadID: String) async {
        guard connected,
              !hydratingThreadIDs.contains(threadID),
              let existing = thread(byId: threadID),
              let meta = existing.gmail,
              meta.contentVersion != GmailThreadState.currentContentVersion,
              let conn = connection(forAccountID: existing.accountId),
              !conn.disconnectPending,
              !conn.needsSignIn else { return }
        let remoteID = meta.remoteThreadID ?? existing.id
        let generation = syncGeneration
        hydratingThreadIDs.insert(threadID)
        defer { hydratingThreadIDs.remove(threadID) }
        do {
            let token = try await services.auth.accessToken(for: conn.account)
            try Task.checkCancellation()
            guard generation == syncGeneration else { return }
            noteRequest("Gmail", "Load conversation HTML")
            guard let hydrated = try await services.gmail.fetchThread(
                remoteID,
                accountID: existing.accountId,
                token: token,
                calendar: activeCalendar,
                includeArchived: true
            ) else { return }
            try Task.checkCancellation()
            guard generation == syncGeneration,
                  let idx = threads.firstIndex(where: { $0.id == threadID }),
                  threads[idx].gmail?.contentVersion != GmailThreadState.currentContentVersion else { return }
            threads[idx].messages = hydrated.messages
            threads[idx].gmail?.contentVersion = GmailThreadState.currentContentVersion
            if threads[idx].gmail?.reply == nil {
                threads[idx].gmail?.reply = hydrated.gmail?.reply
            }
            _ = persistMailbox()
        } catch {
            // Opportunistic hydration; plain text remains readable offline or on transient errors.
        }
    }

    /// Resolves any `cid:` inline image parts whose bytes live behind a Gmail `attachmentId`.
    /// Fetches strictly in-memory via the message's connected Gmail account and caps total bytes.
    func resolveInlineImagesIfNeeded(for message: ThreadMessage, in thread: MailThread) async {
        guard !message.inlineAttachments.isEmpty else { return }
        let existing = inlineImages(for: message)
        let pending = message.inlineAttachments.filter { existing[$0.cid.lowercased()] == nil }
        guard !pending.isEmpty,
              let conn = connection(forAccountID: thread.accountId),
              !conn.disconnectPending else { return }
        do {
            let token = try await services.auth.accessToken(for: conn.account)
            var fetched: [String: String] = resolvedInlineImages[message.id] ?? [:]
            var totalBytes = 0
            for part in pending {
                try Task.checkCancellation()
                guard totalBytes < 4_000_000 else { break }
                if let size = part.sizeBytes, size > 1_500_000 { continue }
                guard let data = try? await services.gmail.fetchAttachmentData(
                    messageID: message.id,
                    attachmentID: part.attachmentId,
                    token: token
                ) else { continue }
                totalBytes += data.count
                let key = HTMLEmailSanitizer.normalizeCID(part.cid).lowercased()
                guard !key.isEmpty else { continue }
                fetched[key] = "data:\(part.mimeType);base64,\(data.base64EncodedString())"
            }
            guard !Task.isCancelled, !fetched.isEmpty else { return }
            resolvedInlineImages[message.id] = fetched
            if resolvedInlineImages.count > 64 {
                // Keep memory cache bounded.
                let overflow = resolvedInlineImages.keys.prefix(resolvedInlineImages.count - 64)
                for key in overflow { resolvedInlineImages.removeValue(forKey: key) }
            }
        } catch {
            // Opportunistic inline image load; message still renders cleanly without unresolved CIDs.
        }
    }
}
