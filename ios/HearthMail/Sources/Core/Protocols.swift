import Foundation

/// Protocol abstractions mirroring `CONTRACTS.md` so a future Rust/UniFFI `hearth-core`
/// bridge can replace the local prototype implementations without changing UI views.

@MainActor
public protocol MailStoreProtocol: AnyObject {
    var accounts: [MailAccount] { get }
    var threads: [MailThread] { get }
    func archive(threadIds: [String], actionTitle: String)
    func snooze(threadId: String, until label: String)
    func restoreToInbox(threadId: String)
    func toggleStar(threadId: String)
    func reclassify(threadId: String, to category: MailCategory, needsReply: Bool?)
    func send(_ request: UserInitiatedSend) -> Bool
}

public protocol SweepEngineProtocol: Sendable {
    /// Returns `(true, reason)` when a thread MUST be excluded from all sweep operations.
    func protectionStatus(for thread: MailThread) -> (isProtected: Bool, reason: String?)
    /// Returns threads eligible for archiving under the provided rules, enforcing all protection invariants.
    func eligibleThreads(from threads: [MailThread], rules: [SweepRule]) -> [MailThread]
    /// Returns inbox threads that were explicitly kept due to protection invariants.
    func protectedInboxThreads(from threads: [MailThread]) -> [(thread: MailThread, reason: String)]
}

public protocol ClassifierProtocol: Sendable {
    var leavesDevice: Bool { get }
    func classify(senderName: String, senderEmail: String, subject: String, body: String) -> ClassificationResult
}

public protocol DraftAssistantProtocol: Sendable {
    var leavesDevice: Bool { get }
    func suggest(
        action: RewriteAction,
        fullText: String,
        selectedRange: NSRange?,
        subject: String
    ) -> RewriteProposal?
    func apply(proposal: RewriteProposal, to fullText: String) -> String
}

@MainActor
public protocol CalendarStoreProtocol: AnyObject {
    var calendarEvents: [CalendarEvent] { get }
    func events(on date: Date) -> [CalendarEvent]
    func addEvent(
        title: String,
        startDate: Date,
        durationMinutes: Int,
        location: String?,
        calendarName: String
    ) -> String?
    func updateInvitation(eventId: String, status: EventInvitationStatus)
}
