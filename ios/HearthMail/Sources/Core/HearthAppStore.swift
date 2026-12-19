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

    // MARK: - Navigation & Presentation State
    @Published public var activeTab: RootTab = .inbox
    @Published public var layoutPreference: HearthLayoutPreference = .auto
    @Published public var activeLayoutMode: HearthLayoutMode = .compact
    @Published public var calendarMode: CalendarViewMode = .threeDays
    @Published public var selectedDate: Date = SampleData.referenceToday
    @Published public var selectedInboxFilter: InboxFilter = .all
    @Published public var selectedAccountId: String? = nil // nil = All accounts
    @Published public var selectedThreadId: String? = nil
    @Published public var selectedEventId: String? = nil
    @Published public var presentedSheet: ActiveSheet? = nil
    @Published public var isActionMenuOpen: Bool = false
    @Published public var isScrolling: Bool = false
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

    /// Selects a primary tab, guarding `.split` to `.duo` mode and clearing fold memory on manual navigation.
    public func selectPrimaryTab(_ tab: RootTab) {
        lastDuoTabBeforeFold = nil
        if tab == .split && activeLayoutMode == .compact {
            activeTab = .inbox
            return
        }
        activeTab = tab
        if tab == .inbox && activeLayoutMode == .duo && selectedThreadId == nil {
            selectNextAvailableThread(after: nil)
        }
    }

    /// Advances `selectedThreadId` to the next available inbox thread after `threadId`
    /// (or previous if `threadId` was last, or first available if `threadId` is nil/not found).
    /// Keeps the Duo reader pane populated without leaving a stale archived/snoozed thread open.
    @discardableResult
    public func selectNextAvailableThread(after threadId: String? = nil) -> String? {
        let candidates = filteredInboxThreads.isEmpty ? inboxThreads : filteredInboxThreads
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
        case .drafts: list = drafts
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
        let validIds = threadIds.filter { id in
            threads.contains { $0.id == id && !$0.isArchived }
        }
        guard !validIds.isEmpty else { return }

        let removedSet = Set(validIds)
        let nextDuoSelection: String?
        if activeLayoutMode == .duo, let openId = selectedThreadId, removedSet.contains(openId) {
            let list = filteredInboxThreads.isEmpty ? inboxThreads : filteredInboxThreads
            nextDuoSelection = nextAvailableThreadId(in: list, excluding: removedSet, relativeTo: openId)
        } else {
            nextDuoSelection = nil
        }

        var senders: [String] = []
        for idx in threads.indices where removedSet.contains(threads[idx].id) {
            threads[idx].isArchived = true
            threads[idx].snoozedUntil = nil
            senders.append(threads[idx].senderName)
        }

        if let openId = selectedThreadId, removedSet.contains(openId) {
            selectedThreadId = activeLayoutMode == .duo ? nextDuoSelection : nil
        }

        let record = HistoryRecord(
            actionTitle: actionTitle,
            kind: .archive,
            affectedThreadIds: validIds,
            affectedSenders: senders
        )
        history.insert(record, at: 0)
        showToast("\(actionTitle) · \(validIds.count)", actionLabel: "Undo", action: .history(record.id))
    }

    public func snooze(threadId: String, until label: String) {
        guard let idx = threads.firstIndex(where: { $0.id == threadId }) else { return }

        let nextDuoSelection: String?
        if activeLayoutMode == .duo && selectedThreadId == threadId {
            let list = filteredInboxThreads.isEmpty ? inboxThreads : filteredInboxThreads
            nextDuoSelection = nextAvailableThreadId(in: list, excluding: [threadId], relativeTo: threadId)
        } else {
            nextDuoSelection = nil
        }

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
        showToast("Snoozed · \(label)", actionLabel: "Undo", action: .history(record.id))
    }

    public func restoreToInbox(threadId: String) {
        guard let idx = threads.firstIndex(where: { $0.id == threadId }) else { return }
        threads[idx].isArchived = false
        threads[idx].snoozedUntil = nil
    }

    public func toggleStar(threadId: String) {
        guard let idx = threads.firstIndex(where: { $0.id == threadId }) else { return }
        threads[idx].isStarred.toggle()
    }

    public func markRead(threadId: String, isRead: Bool) {
        guard let idx = threads.firstIndex(where: { $0.id == threadId }) else { return }
        threads[idx].isUnread = !isRead
    }

    public func reclassify(threadId: String, to category: MailCategory, needsReply: Bool? = nil) {
        guard let idx = threads.firstIndex(where: { $0.id == threadId }) else { return }
        threads[idx].category = category
        threads[idx].classificationReason = (category == threads[idx].defaultCategory)
            ? threads[idx].classificationReason
            : "Manually sorted"
        threads[idx].isUncertain = false
        threads[idx].aiConfidence = 1.0
        if let nr = needsReply {
            threads[idx].needsReply = nr
        }
    }

    @discardableResult
    public func simulateIncomingMail() -> MailThread? {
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
        selectedInboxFilter = .all
        showToast("Sorted into \(incoming.category.displayPath)", actionLabel: nil, action: .none)
        return incoming
    }

    // MARK: - Sweep & Reversible Undo

    public var suggestedSweepThreads: [MailThread] {
        sweepEngine.eligibleThreads(from: threads, rules: sweepRules)
    }

    public var protectedSweepThreads: [(thread: MailThread, reason: String)] {
        sweepEngine.protectedInboxThreads(from: threads)
    }

    @discardableResult
    public func applySweep(threadIds: [String], isAutomatic: Bool = false) -> HistoryRecord? {
        // Re-verify protection invariants right before archiving so protected mail can NEVER be swept.
        let safeIds = threadIds.filter { id in
            guard let t = threads.first(where: { $0.id == id }), t.isInInbox else { return false }
            return !sweepEngine.protectionStatus(for: t).isProtected
        }
        guard !safeIds.isEmpty else { return nil }

        let removedSet = Set(safeIds)
        let nextDuoSelection: String?
        if activeLayoutMode == .duo, let openId = selectedThreadId, removedSet.contains(openId) {
            let list = filteredInboxThreads.isEmpty ? inboxThreads : filteredInboxThreads
            nextDuoSelection = nextAvailableThreadId(in: list, excluding: removedSet, relativeTo: openId)
        } else {
            nextDuoSelection = nil
        }

        var senders: [String] = []
        for idx in threads.indices where removedSet.contains(threads[idx].id) {
            threads[idx].isArchived = true
            threads[idx].snoozedUntil = nil
            senders.append(threads[idx].senderName)
        }

        if let openId = selectedThreadId, removedSet.contains(openId) {
            selectedThreadId = activeLayoutMode == .duo ? nextDuoSelection : nil
        }

        let title = isAutomatic ? "Auto-Sweep" : "Swept"
        let record = HistoryRecord(
            actionTitle: title,
            kind: isAutomatic ? .autoSweep : .sweep,
            affectedThreadIds: safeIds,
            affectedSenders: senders
        )
        history.insert(record, at: 0)
        logLocalActivity(
            service: title,
            detail: "Archived \(safeIds.count) eligible messages on device"
        )
        showToast("\(title) · \(safeIds.count)", actionLabel: "Undo", action: .history(record.id))
        return record
    }

    @discardableResult
    public func simulateNextDayAutoSweep() -> HistoryRecord? {
        let nextDay = SampleData.nextDayNewsletter()
        if !threads.contains(where: { $0.id == nextDay.id }) {
            threads.append(nextDay)
        }
        let eligible = suggestedSweepThreads.map(\.id)
        guard !eligible.isEmpty else {
            showToast("No eligible newsletters", actionLabel: nil, action: .none)
            return nil
        }
        return applySweep(threadIds: eligible, isAutomatic: true)
    }

    public func toggleSweepRule(id: String) {
        guard let idx = sweepRules.firstIndex(where: { $0.id == id }) else { return }
        sweepRules[idx].isEnabled.toggle()
    }

    public func undoHistory(id: UUID) {
        guard let idx = history.firstIndex(where: { $0.id == id }), !history[idx].isUndone else { return }
        let record = history[idx]
        for tid in record.affectedThreadIds {
            restoreToInbox(threadId: tid)
        }
        history[idx].isUndone = true
        if case .history(let toastId) = undoToast?.action, toastId == id {
            undoToast = nil
        }
    }

    // MARK: - Compose, Drafts & Manual-Only Send

    public func startNewDraft() {
        let draft = DraftMessage(accountId: selectedAccountId ?? settings.defaultAccountId)
        presentedSheet = .compose(draft)
    }

    public func startReply(to threadId: String) {
        guard let t = thread(byId: threadId) else { return }
        let subject = t.subject.hasPrefix("Re: ") ? t.subject : "Re: \(t.subject)"
        let draft = DraftMessage(
            accountId: t.accountId,
            to: t.senderEmail,
            subject: subject,
            plainBody: "",
            replyToThreadId: t.id
        )
        presentedSheet = .compose(draft)
    }

    public func startForward(of threadId: String) {
        guard let t = thread(byId: threadId) else { return }
        let subject = t.subject.hasPrefix("Fwd: ") ? t.subject : "Fwd: \(t.subject)"
        let lastBody = t.messages.last?.body ?? t.preview
        let draft = DraftMessage(
            accountId: t.accountId,
            to: "",
            subject: subject,
            plainBody: "\n\n---------- Forwarded message ----------\nFrom: \(t.senderName) <\(t.senderEmail)>\n\n\(lastBody)",
            replyToThreadId: nil
        )
        presentedSheet = .compose(draft)
    }

    public func openDraft(_ draft: DraftMessage) {
        presentedSheet = .compose(draft)
    }

    public func saveDraft(_ draft: DraftMessage) {
        var updated = draft
        updated.updatedAt = Date()
        if let idx = drafts.firstIndex(where: { $0.id == updated.id }) {
            drafts[idx] = updated
        } else {
            drafts.insert(updated, at: 0)
        }
    }

    public func discardDraft(id: UUID) {
        drafts.removeAll { $0.id == id }
        scheduledDrafts.removeAll { $0.id == id }
    }

    @discardableResult
    public func send(_ request: UserInitiatedSend) -> Bool {
        guard request.userConfirmedSend else { return false }
        let draft = request.draft
        guard Self.isValidRecipientList(draft.to) else { return false }

        drafts.removeAll { $0.id == draft.id }
        var sentCopy = draft
        sentCopy.scheduledFor = nil
        sentCopy.updatedAt = Date()
        sentDrafts.insert(sentCopy, at: 0)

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
            threads[tIdx].needsReply = false
        }

        logLocalActivity(service: "Manual send (demo)", detail: "Sent draft to \(draft.to)")
        showToast("Message sent", actionLabel: "Undo", action: .cancelSend(draft.id), duration: 5.0)
        return true
    }

    public func scheduleDraft(_ draft: DraftMessage, for when: String) {
        drafts.removeAll { $0.id == draft.id }
        var copy = draft
        copy.scheduledFor = when
        copy.updatedAt = Date()
        scheduledDrafts.insert(copy, at: 0)
        showToast("Scheduled · \(when)", actionLabel: "Undo", action: .cancelSchedule(draft.id), duration: 5.0)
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
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let parts = trimmed.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        return !parts.isEmpty && parts.allSatisfy { part in
            let pieces = part.split(separator: "@")
            return pieces.count == 2 && !pieces[0].isEmpty && pieces[1].contains(".") && !part.contains(" ")
        }
    }

    // MARK: - Calendar

    public func events(on date: Date) -> [CalendarEvent] {
        let cal = SampleData.referenceCalendar
        return calendarEvents
            .filter { cal.isDate($0.startDate, inSameDayAs: date) }
            .sorted { $0.startDate < $1.startDate }
    }

    public func event(byId id: String) -> CalendarEvent? {
        calendarEvents.first { $0.id == id }
    }

    @discardableResult
    public func addEvent(
        title: String,
        startDate: Date,
        durationMinutes: Int = 30,
        location: String? = nil,
        calendarName: String = "Personal"
    ) -> String? {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Enter an event title." }

        let endDate = startDate.addingTimeInterval(TimeInterval(durationMinutes * 60))
        let hasConflict = calendarEvents.contains { existing in
            existing.startDate < endDate && existing.endDate > startDate
        }
        if hasConflict {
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
        selectedDate = startDate
        showToast("Event added", actionLabel: nil, action: .none)
        return nil
    }

    public func updateInvitation(eventId: String, status: EventInvitationStatus) {
        guard let idx = calendarEvents.firstIndex(where: { $0.id == eventId }) else { return }
        calendarEvents[idx].invitationStatus = status
    }

    public func goToToday() {
        selectedDate = SampleData.referenceToday
    }

    public func goToNextWeek() {
        if let next = SampleData.referenceCalendar.date(byAdding: .day, value: 7, to: selectedDate) {
            selectedDate = next
        }
    }

    public func goToPreviousWeek() {
        if let prev = SampleData.referenceCalendar.date(byAdding: .day, value: -7, to: selectedDate) {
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
        duration: Double = 3.5
    ) {
        let state = UndoToastState(message: message, actionLabel: actionLabel, action: action)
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
        case .cancelSend(let draftId):
            if let idx = sentDrafts.firstIndex(where: { $0.id == draftId }) {
                let item = sentDrafts.remove(at: idx)
                if let replyId = item.replyToThreadId,
                   let tIdx = threads.firstIndex(where: { $0.id == replyId }) {
                    threads[tIdx].messages.removeAll { $0.id == "msg-sent-\(draftId.uuidString)" }
                    if replyId == "thread-maya" {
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
        threads = SampleData.initialThreads()
        incomingQueue = SampleData.incomingQueue()
        drafts = []
        scheduledDrafts = []
        sentDrafts = []
        history = []
        sweepMode = .suggest
        sweepRules = SampleData.defaultSweepRules
        calendarEvents = SampleData.initialCalendarEvents()
        selectedDate = SampleData.referenceToday
        selectedInboxFilter = .all
        selectedAccountId = nil
        selectedThreadId = nil
        selectedEventId = nil
        lastDuoTabBeforeFold = nil
        if activeLayoutMode == .compact && activeTab == .split {
            activeTab = .inbox
        }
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
    }
}
