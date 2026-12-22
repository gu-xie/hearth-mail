import Foundation
import SwiftUI

/// Central ObservableObject state store for Hearth Mail iOS.
/// Coordinates Mail, Sweep, Calendar, Compose, Settings, Undo Toast, and deterministic launch args.
@MainActor
public final class HearthAppStore: ObservableObject, MailStoreProtocol, CalendarStoreProtocol {
    // MARK: - Engines
    public let sweepEngine: SweepEngineProtocol
    public let classifier: ClassifierProtocol
    public let draftAssistant: DraftAssistantProtocol

    // These dependencies can be replaced in a hosted XCTest without alternate
    // sign-in paths or a mock-server switch in the shipping application.
    var services = MailServices()
    @Published var connections: [MailConnection] = []
    var connection: MailConnection? {
        get { connections.first }
        set {
            if let value = newValue {
                if connections.isEmpty { connections = [value] }
                else { connections[0] = value }
            } else {
                connections.removeAll()
            }
        }
    }
    @Published var syncedContacts: [SyncedContact] = []
    @Published var resolvedInlineImages: [String: [String: String]] = [:]
    var hydratingThreadIDs: Set<String> = []
    @Published var signInIssue: ConnectionError?
    @Published var signingIn = false
    @Published var storageBlocked = false
    @Published var showingSetup = false
    var syncWorker: Task<Void, Never>?
    var calendarWorker: Task<Void, Never>?
    var contactsWorker: Task<Void, Never>?
    var calendarGeneration = UUID()
    var contactsGeneration = UUID()
    var decisionWorker: Task<Void, Never>?
    var syncGeneration = UUID()
    var modelGeneration = UUID()
    var wantsRefresh = false
    var wantsLoadMore = false
    var loadMoreAccountID: String?
    @Published var delivery: GmailDelivery?
    var sendWorker: Task<GmailSendResult, Never>?
    var sendResumeWaiters: [CheckedContinuation<Void, Never>] = []
    var lastSendFailure: (draftID: UUID, error: ConnectionError)?
    var lastSaved: MailboxSnapshot?

    /// Live connected sessions follow timezone changes automatically while
    /// sample mode stays pinned to the deterministic reference calendar.
    public var activeCalendar: Calendar {
        connected ? .autoupdatingCurrent : SampleData.referenceCalendar
    }

    // MARK: - Navigation & Presentation State
    @Published public var activeTab: RootTab = .inbox
    @Published public var layoutPreference: HearthLayoutPreference = .auto
    @Published public var activeLayoutMode: HearthLayoutMode = .compact
    @Published public var calendarMode: CalendarViewMode = .threeDays
    @Published public var selectedDate: Date = SampleData.referenceToday {
        didSet {
            if !activeCalendar.isDate(oldValue, inSameDayAs: selectedDate) {
                selectedEventId = nil
                loadVisibleCalendar()
            }
        }
    }
    @Published public var selectedInboxFilter: InboxFilter = .all
    @Published public var selectedAccountId: String? = nil // nil = All accounts
    @Published public var selectedThreadId: String? = nil
    @Published public var selectedEventId: String? = nil
    @Published public var presentedSheet: ActiveSheet? = nil
    @Published public var isActionMenuOpen: Bool = false
    @Published public var isScrolling: Bool = false
    @Published public var isHeaderFrosted: Bool = false
    @Published public var undoToast: UndoToastState? = nil

    // MARK: - Core Data
    @Published public var accounts: [MailAccount] = SampleData.accounts
    @Published public var threads: [MailThread] = SampleData.initialThreads()
    @Published public var drafts: [DraftMessage] = []
    @Published public var scheduledDrafts: [DraftMessage] = []
    @Published public var sentDrafts: [DraftMessage] = []
    @Published public var sweepMode: SweepMode = .suggest
    @Published public var sweepRules: [SweepRule] = SampleData.defaultSweepRules
    @Published public var history: [HistoryRecord] = []
    @Published public var calendarEvents: [CalendarEvent] = SampleData.initialCalendarEvents()
    @Published public var settings: AppSettings = AppSettings()
    @Published public var networkLog: [NetworkActivityEntry] = SampleData.initialNetworkLog()

    private var incomingQueue: [MailThread] = SampleData.incomingQueue()
    private var nextEventToneIndex: Int = 0
    private var scrollFadeTask: Task<Void, Never>?
    private var toastDismissTask: Task<Void, Never>?
    private var lastDuoTabBeforeFold: RootTab? = nil
    private var userDidExplicitlyOpenThread: Bool = false

    public init(
        sweepEngine: SweepEngineProtocol = SweepEngine(),
        classifier: ClassifierProtocol = ClassifierEngine(),
        draftAssistant: DraftAssistantProtocol = AISuggester()
    ) {
        self.sweepEngine = sweepEngine
        self.classifier = classifier
        self.draftAssistant = draftAssistant
        self.nextEventToneIndex = calendarEvents.count % CalendarEventTone.allCases.count
    }

    // MARK: - Launch Arguments for Deterministic Simulator QA

    public func applyLaunchArguments(_ args: [String] = ProcessInfo.processInfo.arguments) {
        if let themeIdx = args.firstIndex(of: "--theme"), themeIdx + 1 < args.count {
            switch args[themeIdx + 1].lowercased() {
            case "light": settings.theme = .light
            case "dark": settings.theme = .dark
            case "system": settings.theme = .system
            default: break
            }
        }

        if let layoutIdx = args.firstIndex(of: "--layout"), layoutIdx + 1 < args.count {
            switch args[layoutIdx + 1].lowercased() {
            case "auto": layoutPreference = .auto
            case "duo":
                layoutPreference = .duo
                activeLayoutMode = .duo
            case "compact":
                layoutPreference = .compact
                activeLayoutMode = .compact
            default: break
            }
        }

        if let postureIdx = args.firstIndex(of: "--posture"), postureIdx + 1 < args.count {
            switch args[postureIdx + 1].lowercased() {
            case "open", "unfolded":
                layoutPreference = .duo
                activeLayoutMode = .duo
            case "closed", "folded", "cover":
                layoutPreference = .compact
                activeLayoutMode = .compact
            case "auto":
                layoutPreference = .auto
            default: break
            }
        }

        if let screenIdx = args.firstIndex(of: "--demo-screen"),
           screenIdx + 1 < args.count,
           let demo = DemoScreen(rawValue: args[screenIdx + 1].lowercased()) {
            navigate(to: demo)
        }
    }

    public func navigate(to demo: DemoScreen) {
        isActionMenuOpen = false
        presentedSheet = nil
        selectedThreadId = nil
        selectedEventId = nil
        userDidExplicitlyOpenThread = false
        isHeaderFrosted = false

        switch demo {
        case .inbox:
            activeTab = .inbox
        case .calendarAgenda:
            activeTab = .calendar
            calendarMode = .agenda
        case .calendarTimeline:
            activeTab = .calendar
            calendarMode = .timeline
        case .calendar3Day:
            activeTab = .calendar
            calendarMode = .threeDays
        case .compose:
            activeTab = .inbox
            let draft = DraftMessage(
                accountId: settings.defaultAccountId,
                to: "maya@example.com",
                subject: "Re: Saturday at the lake",
                plainBody: "Saturday works for me. I really just wanted to ask if you could meet at the north trail at ten.",
                replyToThreadId: "thread-maya"
            )
            presentedSheet = .compose(draft)
        case .conversation:
            activeTab = .inbox
            userDidExplicitlyOpenThread = true
            selectedThreadId = "thread-maya"
        case .mailboxes:
            activeTab = .inbox
            presentedSheet = .mailboxes
        case .settings:
            activeTab = .inbox
            presentedSheet = .settings
        case .pills:
            activeTab = .inbox
            isActionMenuOpen = true
        case .sweep:
            activeTab = .inbox
            presentedSheet = .reviewSweep
        case .duoMail:
            layoutPreference = .duo
            activeLayoutMode = .duo
            activeTab = .inbox
            selectedThreadId = filteredInboxThreads.first?.id ?? "thread-maya"
        case .duoSplit:
            layoutPreference = .duo
            activeLayoutMode = .duo
            activeTab = .split
            calendarMode = .agenda
        case .duoCalendar:
            layoutPreference = .duo
            activeLayoutMode = .duo
            activeTab = .calendar
            calendarMode = .threeDays
            selectedEventId = events(on: selectedDate).first?.id ?? calendarEvents.first?.id
        case .duoCompose:
            layoutPreference = .duo
            activeLayoutMode = .duo
            activeTab = .inbox
            selectedThreadId = "thread-maya"
            let draft = DraftMessage(
                accountId: settings.defaultAccountId,
                to: "maya@example.com",
                subject: "Re: Saturday at the lake",
                plainBody: "Saturday works for me. I really just wanted to ask if you could meet at the north trail at ten.",
                replyToThreadId: "thread-maya"
            )
            presentedSheet = .compose(draft)
        case .duoPills:
            layoutPreference = .duo
            activeLayoutMode = .duo
            activeTab = .split
            isActionMenuOpen = true
        }
    }

    // MARK: - Adaptive Duo Layout & Fold/Unfold Continuity

    /// Synchronizes navigation state when transitioning between Compact (Closed/cover)
    /// and Duo (Open/unfolded) postures while preserving active thread, date, draft, and event state.
    public func handleLayoutModeChange(to newMode: HearthLayoutMode) {
        let previousMode = activeLayoutMode
        activeLayoutMode = newMode

        guard previousMode != newMode else {
            if newMode == .duo && activeTab == .inbox && selectedThreadId == nil {
                selectNextAvailableThread(after: nil)
            }
            return
        }

        // Dismiss transient floating pill menu across posture transitions so no overlay is stranded.
        if isActionMenuOpen {
            isActionMenuOpen = false
        }

        switch newMode {
        case .compact:
            if activeTab == .split {
                lastDuoTabBeforeFold = .split
                activeTab = .inbox
            }
        case .duo:
            if let priorDuoTab = lastDuoTabBeforeFold, activeTab == .inbox {
                activeTab = priorDuoTab
                lastDuoTabBeforeFold = nil
            }
            if activeTab == .inbox && selectedThreadId == nil {
                selectNextAvailableThread(after: nil)
            }
        }
    }

    /// Explicitly opens a conversation from user interaction so fold/unfold
    /// continuity preserves intentional reading while ignoring Duo auto-selection.
    public func openThread(_ threadId: String) {
        userDidExplicitlyOpenThread = true
        markRead(threadId: threadId, isRead: true)
        selectedThreadId = threadId
    }

    /// Explicitly closes the active conversation reader.
    public func closeThread() {
        userDidExplicitlyOpenThread = false
        selectedThreadId = nil
    }

    /// Selects a primary tab, guarding `.split` to `.duo` mode and clearing fold memory on manual navigation.
    public func selectPrimaryTab(_ tab: RootTab) {
        lastDuoTabBeforeFold = nil
        if tab == .split && activeLayoutMode == .compact {
            activeTab = .inbox
            return
        }
        activeTab = tab
        if tab != .inbox, let link = calendarLink, Date().timeIntervalSince(link.lastSync) > 60 {
            refreshCalendar()
        }
        if tab == .inbox && activeLayoutMode == .duo && selectedThreadId == nil {
            selectNextAvailableThread(after: nil)
        }
    }

    /// Advances `selectedThreadId` to the next available inbox thread after `threadId`
    /// (or previous if `threadId` was last, or first available if `threadId` is nil/not found).
    /// Keeps the Duo reader pane populated without leaving a stale archived/snoozed thread open.
    @discardableResult
    public func selectNextAvailableThread(after threadId: String? = nil) -> String? {
        let candidates = filteredInboxThreads
        let nextId = nextAvailableThreadId(in: candidates, excluding: threadId.map { [$0] } ?? [], relativeTo: threadId)
        selectedThreadId = nextId
        return nextId
    }

    private func nextAvailableThreadId(
        in list: [MailThread],
        excluding removedIds: Set<String>,
        relativeTo currentId: String?
    ) -> String? {
        let remaining = list.filter { !removedIds.contains($0.id) }
        guard !remaining.isEmpty else { return nil }

        guard let currentId,
              let currentIdx = list.firstIndex(where: { $0.id == currentId }) else {
            return remaining.first?.id
        }

        // Prefer the first surviving thread after the removed item.
        if currentIdx + 1 < list.count {
            for candidate in list[(currentIdx + 1)...] where !removedIds.contains(candidate.id) {
                return candidate.id
            }
        }
        // Otherwise fall back to the nearest surviving thread before it.
        if currentIdx > 0 {
            for candidate in list[..<currentIdx].reversed() where !removedIds.contains(candidate.id) {
                return candidate.id
            }
        }
        return remaining.first?.id
    }

    /// Returns the previous and next thread IDs around `threadId` in the current filtered inbox list.
    public func neighborThreads(for threadId: String) -> (previous: MailThread?, next: MailThread?) {
        let list = filteredInboxThreads
        guard let idx = list.firstIndex(where: { $0.id == threadId }) else { return (nil, nil) }
        let prev = idx > 0 ? list[idx - 1] : nil
        let next = idx + 1 < list.count ? list[idx + 1] : nil
        return (prev, next)
    }

    /// Returns ranked recipient autocomplete suggestions combining synced Google Contacts
    /// and recent correspondents from downloaded threads, excluding addresses already entered.
    public func contactSuggestions(matching query: String, limit: Int = 6) -> [SyncedContact] {
        let segments = query.split(separator: ",", omittingEmptySubsequences: false)
        let fragment = segments.last
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? ""
        guard !fragment.isEmpty else { return [] }

        var seen = Set<String>()
        if segments.count > 1 {
            for prior in segments.dropLast() {
                for address in GmailOutbound.extractEmails(String(prior)) {
                    seen.insert(address.lowercased())
                }
                let trimmedPrior = String(prior).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if !trimmedPrior.isEmpty {
                    seen.insert(trimmedPrior)
                }
            }
        }
        var matches: [(contact: SyncedContact, score: Int)] = []

        func consider(_ contact: SyncedContact, priorityBonus: Int) {
            let key = contact.email.lowercased()
            guard !seen.contains(key) else { return }
            let nameLower = contact.name.lowercased()
            let score: Int
            if key.hasPrefix(fragment) || nameLower.hasPrefix(fragment) {
                score = 100 + priorityBonus
            } else if nameLower.split(separator: " ").contains(where: { $0.hasPrefix(fragment) }) {
                score = 80 + priorityBonus
            } else if key.contains(fragment) || nameLower.contains(fragment) {
                score = 50 + priorityBonus
            } else {
                return
            }
            seen.insert(key)
            matches.append((contact, score))
        }

        for contact in syncedContacts {
            consider(contact, priorityBonus: 20)
        }
        for thread in threads {
            if GmailOutbound.isAddress(thread.senderEmail) {
                consider(SyncedContact(name: thread.senderName, email: thread.senderEmail, accountID: thread.accountId), priorityBonus: 10)
            }
            for message in thread.messages {
                if GmailOutbound.isAddress(message.senderEmail) {
                    consider(SyncedContact(name: message.senderName, email: message.senderEmail, accountID: thread.accountId), priorityBonus: 5)
                }
            }
        }
        return matches
            .sorted { lhs, rhs in
                if lhs.score != rhs.score { return lhs.score > rhs.score }
                return lhs.contact.name.localizedCaseInsensitiveCompare(rhs.contact.name) == .orderedAscending
            }
            .prefix(limit)
            .map(\.contact)
    }

    // MARK: - Inbox Queries

    public var inboxThreads: [MailThread] {
        threads.filter { thread in
            thread.isInInbox && (selectedAccountId == nil || thread.accountId == selectedAccountId)
        }
    }

    public var filteredInboxThreads: [MailThread] {
        inboxThreads.filter { selectedInboxFilter.matches($0) }
    }

    public func count(for filter: InboxFilter) -> Int {
        inboxThreads.filter { filter.matches($0) }.count
    }

    public func thread(byId id: String) -> MailThread? {
        threads.first { $0.id == id }
    }

    public func threads(in folder: MailboxFolder, accountId: String? = nil) -> [MailThread] {
        let scoped = threads.filter { accountId == nil || $0.accountId == accountId }
        switch folder {
        case .inbox:
            return scoped.filter(\.isInInbox)
        case .starred:
            return scoped.filter(\.isStarred)
        case .needsReply:
            return scoped.filter { $0.isInInbox && $0.needsReply }
        case .snoozed:
            return scoped.filter { $0.snoozedUntil != nil }
        case .archive:
            return scoped.filter(\.isArchived)
        case .drafts, .scheduled, .sent:
            return []
        }
    }

    public func drafts(in folder: MailboxFolder, accountId: String? = nil) -> [DraftMessage] {
        let list: [DraftMessage]
        switch folder {
        case .drafts: list = drafts.filter { $0.id != delivery?.draftID }
        case .scheduled: list = scheduledDrafts
        case .sent: list = sentDrafts
        default: list = []
        }
        return list.filter { accountId == nil || $0.accountId == accountId }
    }

    public func folderCount(_ folder: MailboxFolder, accountId: String? = nil) -> Int {
        switch folder {
        case .drafts, .scheduled, .sent:
            return drafts(in: folder, accountId: accountId).count
        default:
            return threads(in: folder, accountId: accountId).count
        }
    }

    // MARK: - Mail Mutations (Zero Permanent Delete)

    public func archive(threadIds: [String], actionTitle: String = "Archived") {
        archiveThreads(threadIds, actionTitle: actionTitle, kind: .archive)
    }

    @discardableResult
    private func archiveThreads(_ threadIds: [String], actionTitle: String, kind: HistoryActionKind) -> HistoryRecord? {
        let requested = Set(threadIds)
        let validIds = threads.filter { requested.contains($0.id) && !$0.isArchived }.map(\.id)
        guard !validIds.isEmpty else { return nil }

        let removedSet = Set(validIds)
        let nextSelection: String?
        if let openId = selectedThreadId, removedSet.contains(openId) {
            let list = filteredInboxThreads
            nextSelection = nextAvailableThreadId(in: list, excluding: removedSet, relativeTo: openId)
        } else {
            nextSelection = nil
        }

        var senders: [String] = []
        var messageIDs: [String] = []
        var changes: [GmailChange] = []
        for idx in threads.indices where removedSet.contains(threads[idx].id) {
            let threadInboxIDs = threads[idx].gmail?.inboxIDs ?? []
            messageIDs += threadInboxIDs
            if !threadInboxIDs.isEmpty {
                changes.append(GmailChange(.inbox, add: false, ids: threadInboxIDs, threadID: threads[idx].id, accountID: threads[idx].accountId))
                var restorable = threads[idx].gmail?.restorableIDs ?? []
                for id in threadInboxIDs where !restorable.contains(id) { restorable.append(id) }
                threads[idx].gmail?.restorableIDs = restorable
            }
            threads[idx].gmail?.historyID = nil
            threads[idx].gmail?.wakeAt = nil
            threads[idx].isArchived = true
            threads[idx].snoozedUntil = nil
            senders.append(threads[idx].senderName)
        }

        if let openId = selectedThreadId, removedSet.contains(openId) {
            selectedThreadId = activeLayoutMode == .duo ? nextSelection : nil
        }

        var record = HistoryRecord(
            actionTitle: actionTitle,
            kind: kind,
            affectedThreadIds: validIds,
            affectedSenders: senders
        )
        if connected { record.gmailInboxIDs = messageIDs }
        history.insert(record, at: 0)
        if history.count > 200 { history = Array(history.prefix(200)) }
        guard enqueueAll(changes) else { return nil }
        showToast("\(actionTitle) · \(validIds.count)", actionLabel: "Undo", action: .history(record.id))
        return record
    }

    public func snooze(threadId: String, until label: String) {
        snooze(threadId: threadId, until: label, wakeAt: nil)
    }

    func snooze(threadId: String, until label: String, wakeAt: Date?) {
        guard let idx = threads.firstIndex(where: { $0.id == threadId }) else { return }

        let nextDuoSelection: String?
        if activeLayoutMode == .duo && selectedThreadId == threadId {
            let list = filteredInboxThreads
            nextDuoSelection = nextAvailableThreadId(in: list, excluding: [threadId], relativeTo: threadId)
        } else {
            nextDuoSelection = nil
        }

        threads[idx].gmail?.wakeAt = wakeAt
        threads[idx].snoozedUntil = label
        threads[idx].isArchived = false

        if selectedThreadId == threadId {
            selectedThreadId = activeLayoutMode == .duo ? nextDuoSelection : nil
        }

        let record = HistoryRecord(
            actionTitle: "Snoozed · \(label)",
            kind: .snooze(until: label),
            affectedThreadIds: [threadId],
            affectedSenders: [threads[idx].senderName]
        )
        history.insert(record, at: 0)
        if history.count > 200 { history = Array(history.prefix(200)) }
        guard persistMailbox() else { return }
        showToast("Snoozed · \(label)", actionLabel: "Undo", action: .history(record.id))
    }

    public func restoreToInbox(threadId: String) {
        guard let idx = threads.firstIndex(where: { $0.id == threadId }) else { return }
        let ids: [String]
        if threads[idx].isArchived {
            let inboxIDs = threads[idx].gmail?.inboxIDs ?? []
            let restorableIDs = threads[idx].gmail?.restorableIDs ?? []
            if !inboxIDs.isEmpty {
                ids = inboxIDs
            } else if !restorableIDs.isEmpty {
                ids = restorableIDs
            } else {
                let pendingArchiveIDs = (connection?.pending ?? [])
                    .filter { $0.label == .inbox && !$0.add && $0.threadID == threadId }
                    .flatMap(\.ids)
                var unique: [String] = []
                for id in pendingArchiveIDs where !unique.contains(id) { unique.append(id) }
                ids = unique
            }
        } else {
            ids = []
        }
        threads[idx].isArchived = false
        threads[idx].snoozedUntil = nil
        threads[idx].gmail?.wakeAt = nil
        threads[idx].gmail?.historyID = nil
        if !ids.isEmpty {
            var updatedInbox = threads[idx].gmail?.inboxIDs ?? []
            for id in ids where !updatedInbox.contains(id) { updatedInbox.append(id) }
            threads[idx].gmail?.inboxIDs = updatedInbox
            threads[idx].gmail?.restorableIDs.removeAll { ids.contains($0) }
        }
        enqueue(GmailChange(.inbox, add: true, ids: ids, threadID: threadId, accountID: threads[idx].accountId))
    }

    public func toggleStar(threadId: String) {
        guard let idx = threads.firstIndex(where: { $0.id == threadId }) else { return }
        threads[idx].isStarred.toggle()
        guard let meta = threads[idx].gmail else { return }
        let star = threads[idx].isStarred
        let ids = star ? Array(meta.inboxIDs.suffix(1)) : meta.starredIDs
        threads[idx].gmail?.starredIDs = star ? ids : []
        threads[idx].gmail?.historyID = nil
        enqueue(GmailChange(.starred, add: star, ids: ids, threadID: threadId, accountID: threads[idx].accountId))
    }

    public func toggleRead(threadId: String) {
        guard let thread = thread(byId: threadId) else { return }
        markRead(threadId: threadId, isRead: thread.isUnread)
    }

    public func markRead(threadId: String, isRead: Bool) {
        guard let idx = threads.firstIndex(where: { $0.id == threadId }), threads[idx].isUnread == isRead else { return }
        threads[idx].isUnread = !isRead
        guard let meta = threads[idx].gmail else { return }
        let ids = isRead ? meta.unreadIDs : Array(meta.inboxIDs.suffix(1))
        threads[idx].gmail?.unreadIDs = isRead ? [] : ids
        threads[idx].gmail?.historyID = nil
        enqueue(GmailChange(.unread, add: !isRead, ids: ids, threadID: threadId, accountID: threads[idx].accountId))
    }

    public func reclassify(threadId: String, to category: MailCategory, needsReply: Bool? = nil) {
        guard let idx = threads.firstIndex(where: { $0.id == threadId }) else { return }
        // Changing a reply flag alone does not confirm an uncertain classification.
        if category != threads[idx].category {
            threads[idx].category = category
            threads[idx].gmail?.manuallySorted = true
            threads[idx].classificationReason = "Manually sorted"
            threads[idx].isUncertain = false
            threads[idx].aiConfidence = 1.0
        }
        if let nr = needsReply {
            threads[idx].needsReply = nr
            threads[idx].gmail?.replyOverride = nr
        }
        persistMailbox()
    }

    @discardableResult
    public func simulateIncomingMail() -> MailThread? {
        guard !connected else { return nil }
        guard !incomingQueue.isEmpty else {
            showToast("All demo arrivals received", actionLabel: nil, action: .none)
            return nil
        }
        var incoming = incomingQueue.removeFirst()
        if settings.automaticSorting {
            let result = classifier.classify(
                senderName: incoming.senderName,
                senderEmail: incoming.senderEmail,
                subject: incoming.subject,
                body: incoming.preview
            )
            incoming.category = result.category
            incoming.classificationReason = result.reason
            incoming.aiConfidence = result.confidence
            incoming.isUncertain = result.isUncertain
            logLocalActivity(
                service: "Automatic sorting",
                detail: "Sorted \(incoming.senderName) into \(result.category.displayPath)"
            )
        } else {
            incoming.category = .primary
            incoming.classificationReason = "Automatic sorting off"
        }

        threads.insert(incoming, at: 0)
        if selectedAccountId != nil && selectedAccountId != incoming.accountId {
            selectedAccountId = incoming.accountId
        }
        selectedInboxFilter = .all
        selectPrimaryTab(.inbox)
        if activeLayoutMode == .compact { selectedThreadId = nil }
        let message = settings.automaticSorting ? "Sorted into \(incoming.category.displayPath)" : "Sample added to Primary"
        showToast(message, actionLabel: nil)
        return incoming
    }

    // MARK: - Sweep & Reversible Undo

    public var suggestedSweepThreads: [MailThread] {
        sweepEngine.eligibleThreads(from: inboxThreads, rules: sweepRules)
            .filter { !$0.blocksExternalModel }
    }

    public var protectedSweepThreads: [(thread: MailThread, reason: String)] {
        var result = sweepEngine.protectedInboxThreads(from: inboxThreads)
        let seen = Set(result.map(\.thread.id))
        for thread in inboxThreads where !seen.contains(thread.id) && thread.isSensitiveContent {
            result.append((thread, "Sensitive sign-in or security content"))
        }
        return result
    }

    @discardableResult
    public func applySweep(threadIds: [String], isAutomatic: Bool = false) -> HistoryRecord? {
        guard !isAutomatic || (!connected && sweepMode == .automatic) else { return nil }
        // A preview can become stale when the account, rules or a thread changes.
        let requested = Set(threadIds)
        let safeIds = suggestedSweepThreads.map(\.id).filter(requested.contains)
        guard !safeIds.isEmpty else { return nil }

        let title = isAutomatic ? "Auto-Sweep" : "Swept"
        let record = archiveThreads(safeIds, actionTitle: title, kind: isAutomatic ? .autoSweep : .sweep)
        if !connected { logLocalActivity(service: title, detail: "Archived \(safeIds.count) eligible messages on device") }
        return record
    }

    private func addDailySampleIfNeeded() {
        guard !connected else { return }
        let nextDay = SampleData.nextDayNewsletter()
        guard selectedAccountId == nil || selectedAccountId == nextDay.accountId else { return }
        if !threads.contains(where: { $0.id == nextDay.id }) {
            threads.append(nextDay)
        }
    }

    public func reviewSweepMatches() {
        if sweepMode == .assist { addDailySampleIfNeeded() }
        presentedSheet = .reviewSweep
    }

    @discardableResult
    public func simulateNextDayAutoSweep() -> HistoryRecord? {
        guard !connected, sweepMode == .automatic else { return nil }
        addDailySampleIfNeeded()
        let eligible = suggestedSweepThreads.map(\.id)
        guard !eligible.isEmpty else {
            showToast("No matching mail", actionLabel: nil, action: .none)
            return nil
        }
        return applySweep(threadIds: eligible, isAutomatic: true)
    }

    public func toggleSweepRule(id: String) {
        guard let idx = sweepRules.firstIndex(where: { $0.id == id }) else { return }
        sweepRules[idx].isEnabled.toggle()
        persistMailbox()
    }

    public func undoHistory(id: UUID) {
        guard let idx = history.firstIndex(where: { $0.id == id }), !history[idx].isUndone else { return }
        let record = history[idx]
        history[idx].isUndone = true
        var missingLocally = false
        for tid in record.affectedThreadIds {
            guard let index = threads.firstIndex(where: { $0.id == tid }) else {
                missingLocally = true
                continue
            }
            if case .snooze = record.kind, connected && threads[index].isArchived { continue }
            threads[index].isArchived = false
            threads[index].snoozedUntil = nil
            threads[index].gmail?.historyID = nil
            threads[index].gmail?.wakeAt = nil
        }
        let singleThreadID = record.affectedThreadIds.count == 1 ? record.affectedThreadIds.first : nil
        let targetAccountID = singleThreadID.flatMap { thread(byId: $0)?.accountId }
        guard enqueue(GmailChange(.inbox, add: true, ids: record.gmailInboxIDs ?? [], threadID: singleThreadID, accountID: targetAccountID)) else { return }
        if missingLocally && connected && !(record.gmailInboxIDs ?? []).isEmpty {
            refreshMailbox()
        }
        if case .history(let toastId) = undoToast?.action, toastId == id {
            undoToast = nil
        }
    }

    // MARK: - Compose, Drafts & Manual-Only Send

    public func startNewDraft() {
        let accountID = selectedAccountId ?? settings.defaultAccountId
        var draft = DraftMessage(accountId: accountID)
        draft.googleOwnerID = resolveGoogleConnection(forAccountID: accountID)?.account.id
        presentedSheet = .compose(draft)
    }

    private func singleMessageReplyContext(for thread: MailThread, message: ThreadMessage?) -> GmailReply? {
        guard let target = message ?? thread.messages.last else {
            return thread.gmail?.reply
        }
        let isLegacyTarget = target.id == thread.gmail?.inboxIDs.last
        if let msgID = target.messageIDHeader, !msgID.isEmpty {
            let replyToValue = !target.replyTo.isEmpty
                ? target.replyTo
                : (isLegacyTarget ? (thread.gmail?.reply?.address ?? "") : "")
            return GmailReply(
                subject: thread.subject,
                replyTo: replyToValue,
                messageID: msgID,
                references: target.referencesHeader ?? ""
            )
        }
        // Fallback for legacy cached threads decoded before per-message headers were stored.
        if isLegacyTarget {
            return thread.gmail?.reply
        }
        return nil
    }

    private func ownEmails(for thread: MailThread) -> Set<String> {
        var own = Set<String>()
        for session in connections where !session.account.email.isEmpty {
            own.insert(session.account.email.lowercased())
        }
        if let accountEmail = accounts.first(where: { $0.id == thread.accountId })?.email, !accountEmail.isEmpty {
            own.insert(accountEmail.lowercased())
        }
        return own
    }

    private func isSelfAuthored(_ message: ThreadMessage, own: Set<String>) -> Bool {
        if message.isFromMe { return true }
        let email = message.senderEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return !email.isEmpty && own.contains(email)
    }

    private func normalizeRecipients(_ raw: [String], excluding own: Set<String>, seen: inout Set<String>) -> [String] {
        var result: [String] = []
        for entry in raw {
            for addr in GmailOutbound.extractEmails(entry) {
                let key = addr.lowercased()
                guard !own.contains(key), seen.insert(key).inserted else { continue }
                result.append(addr)
            }
        }
        return result
    }

    private func replyPrimaryRecipient(for thread: MailThread, target: ThreadMessage?, context: GmailReply?) -> String {
        let own = ownEmails(for: thread)
        var seen = Set<String>()
        let isLegacyTarget = target != nil && target?.id == thread.gmail?.inboxIDs.last
        let candidates: [String]
        if let target {
            if isSelfAuthored(target, own: own) {
                candidates = !target.toRecipients.isEmpty ? target.toRecipients : [target.recipientSummary]
            } else {
                let effectiveReplyTo = !target.replyTo.isEmpty
                    ? target.replyTo
                    : (isLegacyTarget ? (context?.address ?? "") : "")
                candidates = [effectiveReplyTo, target.senderEmail]
            }
        } else {
            candidates = [context?.address ?? "", thread.senderEmail]
        }
        let filtered = normalizeRecipients(candidates, excluding: own, seen: &seen)
        return filtered.first ?? ""
    }

    public func makeReplyDraft(for thread: MailThread, message: ThreadMessage? = nil) -> DraftMessage {
        let target = message ?? thread.messages.last
        let context = singleMessageReplyContext(for: thread, message: message)
        let subject = thread.subject.lowercased().hasPrefix("re:") ? thread.subject : "Re: \(thread.subject)"
        let toAddress = replyPrimaryRecipient(for: thread, target: target, context: context)
        var draft = DraftMessage(
            accountId: thread.accountId,
            to: toAddress,
            subject: context?.replySubject ?? subject,
            plainBody: "",
            replyToThreadId: context != nil ? thread.id : nil
        )
        draft.googleOwnerID = resolveGoogleConnection(forAccountID: thread.accountId)?.account.id
        draft.gmailReply = context
        return draft
    }

    public func startReply(to threadId: String) {
        guard let t = thread(byId: threadId) else { return }
        presentedSheet = .compose(makeReplyDraft(for: t))
    }

    private func replyAllRecipients(for thread: MailThread, message: ThreadMessage?) -> (to: [String], cc: [String]) {
        let target = message ?? thread.messages.last
        let context = singleMessageReplyContext(for: thread, message: message)
        let own = ownEmails(for: thread)
        var seen = Set<String>()
        let isLegacyTarget = target != nil && target?.id == thread.gmail?.inboxIDs.last

        var rawTo: [String] = []
        if let target {
            let effectiveReplyTo = !target.replyTo.isEmpty
                ? target.replyTo
                : (isLegacyTarget ? (context?.address ?? "") : "")
            if !effectiveReplyTo.isEmpty {
                rawTo.append(effectiveReplyTo)
            } else if !isSelfAuthored(target, own: own), !target.senderEmail.isEmpty {
                rawTo.append(target.senderEmail)
            }
            if !target.toRecipients.isEmpty {
                rawTo.append(contentsOf: target.toRecipients)
            } else if !target.recipientSummary.isEmpty {
                rawTo.append(target.recipientSummary)
            }
        } else {
            rawTo.append(context?.address ?? thread.senderEmail)
        }
        let toList = normalizeRecipients(rawTo, excluding: own, seen: &seen)
        let rawCc = target?.ccRecipients ?? []
        let ccList = normalizeRecipients(rawCc, excluding: own, seen: &seen)
        return (toList, ccList)
    }

    public func canReplyAll(for thread: MailThread, message: ThreadMessage? = nil) -> Bool {
        let recipients = replyAllRecipients(for: thread, message: message)
        return (recipients.to.count + recipients.cc.count) > 1
    }

    public func makeReplyAllDraft(for thread: MailThread, message: ThreadMessage? = nil) -> DraftMessage {
        let context = singleMessageReplyContext(for: thread, message: message)
        let subject = thread.subject.lowercased().hasPrefix("re:") ? thread.subject : "Re: \(thread.subject)"
        let recipients = replyAllRecipients(for: thread, message: message)
        var draft = DraftMessage(
            accountId: thread.accountId,
            to: recipients.to.joined(separator: ", "),
            cc: recipients.cc.joined(separator: ", "),
            subject: context?.replySubject ?? subject,
            plainBody: "",
            replyToThreadId: context != nil ? thread.id : nil
        )
        draft.googleOwnerID = resolveGoogleConnection(forAccountID: thread.accountId)?.account.id
        draft.gmailReply = context
        return draft
    }

    public func startReplyAll(to threadId: String, message: ThreadMessage? = nil) {
        guard let t = thread(byId: threadId) else { return }
        presentedSheet = .compose(makeReplyAllDraft(for: t, message: message))
    }

    /// Quotes strictly one `ThreadMessage` so sender attribution, timestamp, and
    /// body can never be mixed across messages (e.g., after a self-reply).
    public func makeForwardDraft(for thread: MailThread, message: ThreadMessage? = nil) -> DraftMessage {
        let subject = thread.subject.hasPrefix("Fwd: ") ? thread.subject : "Fwd: \(thread.subject)"
        let source = message ?? thread.messages.last
        let bodyText = source?.body ?? thread.preview
        let fromLine: String
        let dateLine: String
        if let source {
            if !source.senderEmail.isEmpty {
                fromLine = "\(source.senderName) <\(source.senderEmail)>"
            } else {
                fromLine = source.senderName
            }
            dateLine = "Date: \(source.timestampLabel)\n"
        } else {
            fromLine = "\(thread.senderName) <\(thread.senderEmail)>"
            dateLine = ""
        }
        var draft = DraftMessage(
            accountId: thread.accountId,
            to: "",
            subject: subject,
            plainBody: "\n\n---------- Forwarded message ----------\nFrom: \(fromLine)\n\(dateLine)Subject: \(thread.subject)\n\n\(bodyText)",
            replyToThreadId: nil
        )
        draft.googleOwnerID = resolveGoogleConnection(forAccountID: thread.accountId)?.account.id
        return draft
    }

    public func startForward(of threadId: String) {
        guard let t = thread(byId: threadId) else { return }
        presentedSheet = .compose(makeForwardDraft(for: t))
    }

    public func openDraft(_ draft: DraftMessage) {
        guard delivery?.draftID != draft.id else { return }
        presentedSheet = .compose(draft)
    }

    @discardableResult
    public func saveDraft(_ draft: DraftMessage) -> Bool {
        if connected {
            guard let resolved = resolveGoogleConnection(forAccountID: draft.accountId, ownerID: draft.googleOwnerID),
                  (draft.googleOwnerID == nil || draft.googleOwnerID == resolved.account.id),
                  delivery?.draftID != draft.id,
                  !sentDrafts.contains(where: { $0.id == draft.id }) else { return false }
            var updated = draft
            if updated.accountId == "google" {
                updated.accountId = resolved.account.mailboxID
            }
            updated.googleOwnerID = resolved.account.id
            updated.unconfirmedSend = drafts.first { $0.id == draft.id }?.unconfirmedSend
            updated.updatedAt = Date()
            if let idx = drafts.firstIndex(where: { $0.id == updated.id }) {
                drafts[idx] = updated
            } else {
                drafts.insert(updated, at: 0)
            }
            return persistMailbox()
        }
        var updated = draft
        updated.updatedAt = Date()
        if let idx = drafts.firstIndex(where: { $0.id == updated.id }) {
            drafts[idx] = updated
        } else {
            drafts.insert(updated, at: 0)
        }
        return persistMailbox()
    }

    public func discardDraft(id: UUID) {
        guard delivery?.draftID != id else { return }
        drafts.removeAll { $0.id == id }
        scheduledDrafts.removeAll { $0.id == id }
        persistMailbox()
    }

    public func validationError(for draft: DraftMessage) -> String? {
        if connected, let error = GmailOutbound.validate(draft) { return error }
        if !Self.isValidRecipientList(draft.to) { return "Enter a valid address in To, such as maya@example.com." }
        for (field, address) in [("Cc", draft.cc), ("Bcc", draft.bcc)] {
            if !address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !Self.isValidRecipientList(address) {
                return "Enter a valid address in \(field)."
            }
        }
        if draft.plainBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draft.attachments.isEmpty {
            return "Add a message or attachment before sending."
        }
        if sentDrafts.contains(where: { $0.id == draft.id }) || scheduledDrafts.contains(where: { $0.id == draft.id }) {
            return "This draft was already sent or scheduled."
        }
        return nil
    }

    @discardableResult
    public func send(_ request: UserInitiatedSend) -> Bool {
        guard !connected, request.userConfirmedSend, validationError(for: request.draft) == nil else { return false }
        let draft = request.draft

        drafts.removeAll { $0.id == draft.id }
        var sentCopy = draft
        sentCopy.scheduledFor = nil
        sentCopy.updatedAt = Date()
        sentDrafts.insert(sentCopy, at: 0)

        var restoreNeedsReply = false
        if let replyId = draft.replyToThreadId,
           let tIdx = threads.firstIndex(where: { $0.id == replyId }) {
            let sentMsg = ThreadMessage(
                id: "msg-sent-\(draft.id.uuidString)",
                senderName: "You",
                senderEmail: accounts.first(where: { $0.id == draft.accountId })?.email ?? "alex@example.com",
                recipientSummary: "To \(draft.to)",
                timestampLabel: "Just now",
                body: draft.plainBody,
                isFromMe: true
            )
            threads[tIdx].messages.append(sentMsg)
            restoreNeedsReply = threads[tIdx].needsReply
            threads[tIdx].needsReply = false
        }

        logLocalActivity(service: "Manual send (demo)", detail: "Added a message to Sent")
        showToast("Sent in demo", actionLabel: "Undo", action: .cancelSend(draft.id, restoreNeedsReply: restoreNeedsReply), duration: 5.0)
        return true
    }

    @discardableResult
    public func scheduleDraft(_ draft: DraftMessage, for when: String) -> Bool {
        guard !connected, validationError(for: draft) == nil, !when.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        drafts.removeAll { $0.id == draft.id }
        var copy = draft
        copy.scheduledFor = when
        copy.updatedAt = Date()
        scheduledDrafts.insert(copy, at: 0)
        showToast("Demo schedule · \(when)", actionLabel: "Undo", action: .cancelSchedule(draft.id), duration: 5.0)
        return true
    }

    public func unscheduleDraft(id: UUID) {
        guard let idx = scheduledDrafts.firstIndex(where: { $0.id == id }) else { return }
        var item = scheduledDrafts.remove(at: idx)
        item.scheduledFor = nil
        saveDraft(item)
        presentedSheet = .compose(item)
    }

    public func suggestRewrite(
        action: RewriteAction,
        fullText: String,
        selectedRange: NSRange?,
        subject: String
    ) -> RewriteProposal? {
        let proposal = draftAssistant.suggest(
            action: action,
            fullText: fullText,
            selectedRange: selectedRange,
            subject: subject
        )
        if proposal != nil {
            logLocalActivity(service: "Writing suggestions", detail: "\(action.title) previewed on device")
        }
        return proposal
    }

    public static func isValidRecipientList(_ raw: String) -> Bool {
        GmailOutbound.addresses(raw) != nil
    }

    // MARK: - Calendar

    public func events(on date: Date) -> [CalendarEvent] {
        guard let day = activeCalendar.dateInterval(of: .day, for: date) else { return [] }
        return calendarEvents.filter { $0.startDate < day.end && $0.endDate > day.start }.sorted {
            if $0.isAllDay != $1.isAllDay { return $0.isAllDay }
            return $0.startDate < $1.startDate
        }
    }

    public func event(byId id: String) -> CalendarEvent? {
        calendarEvents.first { $0.id == id }
    }

    /// Pick an available half hour on the visible day. Dates proposed by a message
    /// go directly to the editor and keep their explicit start time.
    public var suggestedEventStart: Date {
        let cal = activeCalendar
        let day = cal.startOfDay(for: selectedDate)
        let preferred = cal.date(bySettingHour: 9, minute: 0, second: 0, of: day) ?? day
        for offset in 0..<24 {
            guard let start = cal.date(byAdding: .minute, value: offset * 30, to: preferred) else { continue }
            if !hasConflict(start: start, minutes: 30) { return start }
        }
        return preferred
    }

    private func hasConflict(start: Date, minutes: Int, excluding eventId: String? = nil) -> Bool {
        let end = start.addingTimeInterval(TimeInterval(minutes * 60))
        return calendarEvents.contains {
            $0.id != eventId && $0.blocksTime && $0.startDate < end && $0.endDate > start
        }
    }

    @discardableResult
    public func addEvent(
        title: String,
        startDate: Date,
        durationMinutes: Int = 30,
        location: String? = nil,
        calendarName: String = "Personal"
    ) -> String? {
        addEvent(
            title: title,
            startDate: startDate,
            durationMinutes: durationMinutes,
            location: location,
            calendarName: calendarName,
            allowOverlap: false
        )
    }

    @discardableResult
    public func addEvent(
        title: String,
        startDate: Date,
        durationMinutes: Int = 30,
        location: String? = nil,
        calendarName: String = "Personal",
        allowOverlap: Bool
    ) -> String? {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Enter an event title." }

        guard (1...1440).contains(durationMinutes) else { return "Choose a valid duration." }
        // All-day local events (duration >= 1440) never block or conflict with timed events,
        // matching Google Calendar all-day behavior.
        if !allowOverlap && durationMinutes < 1440 && hasConflict(start: startDate, minutes: durationMinutes) {
            return "Time already booked. Choose another start."
        }

        let tones = CalendarEventTone.allCases
        let tone = tones[nextEventToneIndex % tones.count]
        nextEventToneIndex += 1

        let newEvent = CalendarEvent(
            id: "evt-\(UUID().uuidString.prefix(8))",
            title: trimmed,
            startDate: startDate,
            durationMinutes: durationMinutes,
            location: location,
            organizer: "You",
            calendarName: calendarName,
            tone: tone
        )
        calendarEvents.append(newEvent)
        guard persistMailbox() else { return ConnectionError.storage.localizedDescription }
        selectedDate = startDate
        selectedEventId = newEvent.id
        showToast("Event added", actionLabel: nil, action: .none)
        return nil
    }

    public func updateInvitation(eventId: String, status: EventInvitationStatus) {
        guard let idx = calendarEvents.firstIndex(where: { $0.id == eventId }), calendarEvents[idx].google == nil else { return }
        calendarEvents[idx].invitationStatus = status
        persistMailbox()
    }

    @discardableResult
    public func updateLocalEvent(
        id: String,
        title: String,
        startDate: Date,
        durationMinutes: Int,
        location: String?,
        calendarName: String,
        allowOverlap: Bool = false
    ) -> String? {
        guard let idx = calendarEvents.firstIndex(where: { $0.id == id }), calendarEvents[idx].google == nil else {
            return "Event cannot be edited here."
        }
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Enter an event title." }
        guard (1...1440).contains(durationMinutes) else { return "Choose a valid duration." }
        if !allowOverlap && durationMinutes < 1440 && hasConflict(start: startDate, minutes: durationMinutes, excluding: id) {
            return "Time already booked. Choose another start."
        }
        calendarEvents[idx].title = trimmed
        calendarEvents[idx].startDate = startDate
        calendarEvents[idx].durationMinutes = durationMinutes
        calendarEvents[idx].location = location
        calendarEvents[idx].calendarName = calendarName
        guard persistMailbox() else { return ConnectionError.storage.localizedDescription }
        selectedDate = startDate
        selectedEventId = id
        showToast("Event updated", actionLabel: nil, action: .none)
        return nil
    }

    public func deleteLocalEvent(id: String) {
        guard let idx = calendarEvents.firstIndex(where: { $0.id == id }), calendarEvents[idx].google == nil else { return }
        calendarEvents.remove(at: idx)
        if selectedEventId == id {
            selectedEventId = nil
        }
        persistMailbox()
        showToast("Event deleted", actionLabel: nil, action: .none)
    }

    public func goToToday() {
        selectedDate = today
    }

    public func goToNextWeek() {
        if let next = activeCalendar.date(byAdding: .day, value: 7, to: selectedDate) {
            selectedDate = next
        }
    }

    public func goToPreviousWeek() {
        if let prev = activeCalendar.date(byAdding: .day, value: -7, to: selectedDate) {
            selectedDate = prev
        }
    }

    // MARK: - Scroll Activity & Toast

    public func reportScrollActivity() {
        if !isScrolling {
            withAnimation(.easeOut(duration: 0.15)) {
                isScrolling = true
            }
        }
        scrollFadeTask?.cancel()
        scrollFadeTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 550_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(.easeInOut(duration: 0.2)) {
                self?.isScrolling = false
            }
        }
    }

    public func showToast(
        _ message: String,
        actionLabel: String? = "Undo",
        action: UndoToastAction = .none,
        duration: Double = 5,
        confirmationIcon: String? = nil
    ) {
        let state = UndoToastState(message: message, actionLabel: actionLabel, action: action, confirmationIcon: confirmationIcon)
        withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
            undoToast = state
        }
        toastDismissTask?.cancel()
        toastDismissTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(duration * 1_000_000_000))
            guard !Task.isCancelled else { return }
            if self?.undoToast?.id == state.id {
                withAnimation(.easeOut(duration: 0.2)) {
                    self?.undoToast = nil
                }
            }
        }
    }

    public func performToastUndo() {
        guard let toast = undoToast else { return }
        undoToast = nil
        switch toast.action {
        case .history(let id):
            undoHistory(id: id)
        case .reviewDraft(let id):
            if presentedSheet == nil, let draft = drafts.first(where: { $0.id == id }) {
                openDraft(draft)
            }
        case .cancelSend(let draftId, let restoreNeedsReply):
            if let idx = sentDrafts.firstIndex(where: { $0.id == draftId }) {
                let item = sentDrafts.remove(at: idx)
                if let replyId = item.replyToThreadId,
                   let tIdx = threads.firstIndex(where: { $0.id == replyId }) {
                    threads[tIdx].messages.removeAll { $0.id == "msg-sent-\(draftId.uuidString)" }
                    if restoreNeedsReply {
                        threads[tIdx].needsReply = true
                    }
                }
                saveDraft(item)
                presentedSheet = .compose(item)
            }
        case .cancelSchedule(let draftId):
            unscheduleDraft(id: draftId)
        case .none:
            break
        }
    }

    // MARK: - Reset & Logging

    public func resetDemo() {
        guard !connected else { return }
        toastDismissTask?.cancel()
        scrollFadeTask?.cancel()
        isScrolling = false
        isHeaderFrosted = false
        activeTab = .inbox
        calendarMode = settings.defaultCalendarMode
        threads = SampleData.initialThreads()
        incomingQueue = SampleData.incomingQueue()
        drafts = []
        scheduledDrafts = []
        sentDrafts = []
        lastSendFailure = nil
        history = []
        sweepMode = .suggest
        sweepRules = SampleData.defaultSweepRules
        calendarEvents = SampleData.initialCalendarEvents()
        nextEventToneIndex = calendarEvents.count % CalendarEventTone.allCases.count
        selectedDate = SampleData.referenceToday
        selectedInboxFilter = .all
        selectedAccountId = nil
        selectedThreadId = nil
        selectedEventId = nil
        lastDuoTabBeforeFold = nil
        userDidExplicitlyOpenThread = false
        if activeLayoutMode == .duo { selectNextAvailableThread() }
        presentedSheet = nil
        isActionMenuOpen = false
        undoToast = nil
        networkLog = SampleData.initialNetworkLog()
    }

    private func logLocalActivity(service: String, detail: String) {
        let formatter = DateFormatter()
        formatter.dateFormat = "h:mm"
        let entry = NetworkActivityEntry(
            timestampLabel: formatter.string(from: Date()),
            service: service,
            detail: detail,
            stayedOnDevice: true
        )
        networkLog.insert(entry, at: 0)
        if networkLog.count > 100 { networkLog = Array(networkLog.prefix(100)) }
    }
}
