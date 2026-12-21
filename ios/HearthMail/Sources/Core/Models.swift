import Foundation
import SwiftUI

// MARK: - App Navigation & Theme

public enum AppThemePreference: String, CaseIterable, Codable, Sendable, Identifiable {
    case system
    case light
    case dark

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .system: return "System"
        case .light: return "Light"
        case .dark: return "Dark"
        }
    }

    public var preferredColorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

public enum RootTab: String, CaseIterable, Sendable, Identifiable {
    case inbox
    case calendar
    case split

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .inbox: return "Inbox"
        case .calendar: return "Calendar"
        case .split: return "Split"
        }
    }
}

/// Alias for `RootTab` used by Duo split-pane APIs.
public typealias PrimaryTab = RootTab

public enum CalendarViewMode: String, CaseIterable, Codable, Sendable, Identifiable {
    case agenda
    case timeline
    case threeDays

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .agenda: return "Agenda"
        case .timeline: return "Timeline"
        case .threeDays: return "3 Days"
        }
    }
}

public enum DemoScreen: String, Sendable {
    case inbox = "inbox"
    case calendarAgenda = "calendar-agenda"
    case calendarTimeline = "calendar-timeline"
    case calendar3Day = "calendar-3day"
    case compose = "compose"
    case conversation = "conversation"
    case mailboxes = "mailboxes"
    case settings = "settings"
    case pills = "pills"
    case sweep = "sweep"
    case duoMail = "duo-mail"
    case duoSplit = "duo-split"
    case duoCalendar = "duo-calendar"
    case duoCompose = "duo-compose"
    case duoPills = "duo-pills"
}

public enum ActiveSheet: Identifiable, Equatable {
    case mailboxes
    case settings
    case compose(DraftMessage)
    case reviewSweep
    case autoSweep
    case history
    case reclassify(threadId: String)
    case snooze(threadId: String)
    case newEvent(prefillTitle: String? = nil, prefillDate: Date? = nil)
    case eventDetail(eventId: String)

    public var id: String {
        switch self {
        case .mailboxes: return "mailboxes"
        case .settings: return "settings"
        case .compose(let draft): return "compose-\(draft.id)"
        case .reviewSweep: return "reviewSweep"
        case .autoSweep: return "autoSweep"
        case .history: return "history"
        case .reclassify(let tid): return "reclassify-\(tid)"
        case .snooze(let tid): return "snooze-\(tid)"
        case .newEvent: return "newEvent"
        case .eventDetail(let eid): return "eventDetail-\(eid)"
        }
    }
}

// MARK: - Accounts & Categories

public struct MailAccount: Identifiable, Equatable, Codable, Sendable {
    public let id: String
    public let name: String
    public let email: String
    public let provider: String

    public init(id: String, name: String, email: String, provider: String) {
        self.id = id
        self.name = name
        self.email = email
        self.provider = provider
    }
}

public enum MailCategory: String, CaseIterable, Codable, Sendable, Identifiable {
    case primary
    case social
    case promotions
    case newsletters
    case receipts
    case shipping
    case security
    case notifications
    case forums

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .primary: return "Primary"
        case .social: return "Social"
        case .promotions: return "Promotions"
        case .newsletters: return "Newsletters"
        case .receipts: return "Receipts"
        case .shipping: return "Shipping"
        case .security: return "Security"
        case .notifications: return "Notifications"
        case .forums: return "Forums"
        }
    }

    public var isUpdateSubcategory: Bool {
        switch self {
        case .receipts, .shipping, .security, .notifications:
            return true
        default:
            return false
        }
    }

    public var displayPath: String {
        isUpdateSubcategory ? "Updates › \(displayName)" : displayName
    }
}

public enum InboxFilter: String, CaseIterable, Sendable, Identifiable {
    case all
    case needsReply
    case primary
    case updates
    case newsletters
    case receipts
    case promotions
    case social
    case forums

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .all: return "All"
        case .needsReply: return "Needs Reply"
        case .primary: return "Primary"
        case .updates: return "Updates"
        case .newsletters: return "Newsletters"
        case .receipts: return "Receipts"
        case .promotions: return "Promotions"
        case .social: return "Social"
        case .forums: return "Forums"
        }
    }

    public func matches(_ thread: MailThread) -> Bool {
        switch self {
        case .all: return true
        case .needsReply: return thread.needsReply
        case .primary: return thread.category == .primary
        case .updates: return thread.category.isUpdateSubcategory
        case .newsletters: return thread.category == .newsletters
        case .receipts: return thread.category == .receipts
        case .promotions: return thread.category == .promotions
        case .social: return thread.category == .social
        case .forums: return thread.category == .forums
        }
    }
}

public enum MailboxFolder: String, CaseIterable, Sendable, Identifiable {
    case inbox
    case starred
    case needsReply
    case snoozed
    case drafts
    case scheduled
    case sent
    case archive

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .inbox: return "Inbox"
        case .starred: return "Starred"
        case .needsReply: return "Needs Reply"
        case .snoozed: return "Snoozed"
        case .drafts: return "Drafts"
        case .scheduled: return "Scheduled"
        case .sent: return "Sent"
        case .archive: return "Archive"
        }
    }

    public var systemImage: String {
        switch self {
        case .inbox: return "tray"
        case .starred: return "star"
        case .needsReply: return "arrowshape.turn.up.left"
        case .snoozed: return "clock"
        case .drafts: return "doc.text"
        case .scheduled: return "calendar.badge.clock"
        case .sent: return "paperplane"
        case .archive: return "archivebox"
        }
    }
}

// MARK: - Mail Threads & Messages

public struct MailAttachment: Identifiable, Equatable, Codable, Sendable {
    public let id: String
    public let filename: String
    public let mimeType: String
    public let sizeDescription: String
    public let previewSummary: String
    public let sizeBytes: Int?
    public let isRemote: Bool

    public init(
        id: String,
        filename: String,
        mimeType: String,
        sizeDescription: String,
        previewSummary: String,
        sizeBytes: Int? = nil,
        isRemote: Bool = false
    ) {
        self.id = id
        self.filename = filename
        self.mimeType = mimeType
        self.sizeDescription = sizeDescription
        self.previewSummary = previewSummary
        self.sizeBytes = sizeBytes
        self.isRemote = isRemote
    }

    enum CodingKeys: String, CodingKey {
        case id, filename, mimeType, sizeDescription, previewSummary, sizeBytes, isRemote
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        filename = try c.decode(String.self, forKey: .filename)
        mimeType = try c.decode(String.self, forKey: .mimeType)
        sizeDescription = try c.decode(String.self, forKey: .sizeDescription)
        previewSummary = try c.decode(String.self, forKey: .previewSummary)
        sizeBytes = try c.decodeIfPresent(Int.self, forKey: .sizeBytes)
        isRemote = try c.decodeIfPresent(Bool.self, forKey: .isRemote) ?? false
    }
}

public struct SuggestedCalendarEvent: Equatable, Codable, Sendable {
    public let title: String
    public let date: Date
    public let durationMinutes: Int
    public let label: String

    public init(title: String, date: Date, durationMinutes: Int, label: String) {
        self.title = title
        self.date = date
        self.durationMinutes = durationMinutes
        self.label = label
    }
}

public struct PendingModelConsentTarget: Hashable, Codable, Sendable {
    public let threadID: String
    public let messageID: String

    public init(threadID: String, messageID: String) {
        self.threadID = threadID
        self.messageID = messageID
    }
}

public struct InlineImageAttachment: Equatable, Codable, Sendable {
    public let cid: String
    public let attachmentId: String
    public let mimeType: String
    public let sizeBytes: Int?

    public init(cid: String, attachmentId: String, mimeType: String, sizeBytes: Int? = nil) {
        self.cid = cid
        self.attachmentId = attachmentId
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
    }
}

public struct ThreadMessage: Identifiable, Equatable, Codable, Sendable {
    public let id: String
    public let senderName: String
    public var senderEmail: String
    public var replyTo: String
    public let recipientSummary: String
    public var toRecipients: [String]
    public var ccRecipients: [String]
    public var messageIDHeader: String?
    public var referencesHeader: String?
    public let timestampLabel: String
    public let body: String
    public let htmlBody: String?
    public let inlineImages: [String: String]
    public let inlineAttachments: [InlineImageAttachment]
    public let isFromMe: Bool
    public let attachments: [MailAttachment]
    public let suggestedEvent: SuggestedCalendarEvent?

    public init(
        id: String,
        senderName: String,
        senderEmail: String = "",
        replyTo: String = "",
        recipientSummary: String,
        toRecipients: [String] = [],
        ccRecipients: [String] = [],
        messageIDHeader: String? = nil,
        referencesHeader: String? = nil,
        timestampLabel: String,
        body: String,
        htmlBody: String? = nil,
        inlineImages: [String: String] = [:],
        inlineAttachments: [InlineImageAttachment] = [],
        isFromMe: Bool = false,
        attachments: [MailAttachment] = [],
        suggestedEvent: SuggestedCalendarEvent? = nil
    ) {
        self.id = id
        self.senderName = senderName
        self.senderEmail = senderEmail
        self.replyTo = replyTo
        self.recipientSummary = recipientSummary
        self.toRecipients = toRecipients
        self.ccRecipients = ccRecipients
        self.messageIDHeader = messageIDHeader
        self.referencesHeader = referencesHeader
        self.timestampLabel = timestampLabel
        self.body = body
        self.htmlBody = htmlBody
        self.inlineImages = inlineImages
        self.inlineAttachments = inlineAttachments
        self.isFromMe = isFromMe
        self.attachments = attachments
        self.suggestedEvent = suggestedEvent
    }

    enum CodingKeys: String, CodingKey {
        case id, senderName, senderEmail, replyTo, recipientSummary, toRecipients, ccRecipients
        case messageIDHeader, referencesHeader, timestampLabel, body, htmlBody, inlineImages, inlineAttachments
        case isFromMe, attachments, suggestedEvent
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        senderName = try c.decode(String.self, forKey: .senderName)
        senderEmail = try c.decodeIfPresent(String.self, forKey: .senderEmail) ?? ""
        replyTo = try c.decodeIfPresent(String.self, forKey: .replyTo) ?? ""
        recipientSummary = try c.decode(String.self, forKey: .recipientSummary)
        toRecipients = try c.decodeIfPresent([String].self, forKey: .toRecipients) ?? []
        ccRecipients = try c.decodeIfPresent([String].self, forKey: .ccRecipients) ?? []
        messageIDHeader = try c.decodeIfPresent(String.self, forKey: .messageIDHeader)
        referencesHeader = try c.decodeIfPresent(String.self, forKey: .referencesHeader)
        timestampLabel = try c.decode(String.self, forKey: .timestampLabel)
        body = try c.decode(String.self, forKey: .body)
        htmlBody = try c.decodeIfPresent(String.self, forKey: .htmlBody)
        inlineImages = try c.decodeIfPresent([String: String].self, forKey: .inlineImages) ?? [:]
        inlineAttachments = try c.decodeIfPresent([InlineImageAttachment].self, forKey: .inlineAttachments) ?? []
        isFromMe = try c.decodeIfPresent(Bool.self, forKey: .isFromMe) ?? false
        attachments = try c.decodeIfPresent([MailAttachment].self, forKey: .attachments) ?? []
        suggestedEvent = try c.decodeIfPresent(SuggestedCalendarEvent.self, forKey: .suggestedEvent)
    }
}

public struct MailThread: Identifiable, Equatable, Codable, Sendable {
    public let id: String
    public var accountId: String
    public let senderName: String
    public let senderEmail: String
    public let subject: String
    public let preview: String
    public var timestampLabel: String
    public var ageDays: Int
    public var category: MailCategory
    public let defaultCategory: MailCategory
    public var classificationReason: String
    public var aiConfidence: Double
    public var isUnread: Bool
    public var isStarred: Bool
    public var needsReply: Bool
    public var hasDeadline: Bool
    public var isSuspicious: Bool
    public var isSensitiveContent: Bool
    public var isUncertain: Bool
    public var isArchived: Bool
    public var snoozedUntil: String?
    public var messages: [ThreadMessage]
    var gmail: GmailThreadState?

    public var blocksExternalModel: Bool {
        isSuspicious || isSensitiveContent
    }

    public var isInInbox: Bool {
        !isArchived && snoozedUntil == nil
    }

    public init(
        id: String,
        accountId: String,
        senderName: String,
        senderEmail: String,
        subject: String,
        preview: String,
        timestampLabel: String,
        ageDays: Int,
        category: MailCategory,
        defaultCategory: MailCategory? = nil,
        classificationReason: String,
        aiConfidence: Double = 0.94,
        isUnread: Bool = false,
        isStarred: Bool = false,
        needsReply: Bool = false,
        hasDeadline: Bool = false,
        isSuspicious: Bool = false,
        isSensitiveContent: Bool = false,
        isUncertain: Bool = false,
        isArchived: Bool = false,
        snoozedUntil: String? = nil,
        messages: [ThreadMessage]
    ) {
        self.id = id
        self.accountId = accountId
        self.senderName = senderName
        self.senderEmail = senderEmail
        self.subject = subject
        self.preview = preview
        self.timestampLabel = timestampLabel
        self.ageDays = ageDays
        self.category = category
        self.defaultCategory = defaultCategory ?? category
        self.classificationReason = classificationReason
        self.aiConfidence = aiConfidence
        self.isUnread = isUnread
        self.isStarred = isStarred
        self.needsReply = needsReply
        self.hasDeadline = hasDeadline
        self.isSuspicious = isSuspicious
        self.isSensitiveContent = isSensitiveContent
        self.isUncertain = isUncertain
        self.isArchived = isArchived
        self.snoozedUntil = snoozedUntil
        self.messages = messages
    }

    enum CodingKeys: String, CodingKey {
        case id, accountId, senderName, senderEmail, subject, preview, timestampLabel, ageDays
        case category, defaultCategory, classificationReason, aiConfidence, isUnread, isStarred
        case needsReply, hasDeadline, isSuspicious, isSensitiveContent, isUncertain, isArchived
        case snoozedUntil, messages, gmail
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        accountId = try c.decode(String.self, forKey: .accountId)
        senderName = try c.decode(String.self, forKey: .senderName)
        senderEmail = try c.decode(String.self, forKey: .senderEmail)
        subject = try c.decode(String.self, forKey: .subject)
        preview = try c.decode(String.self, forKey: .preview)
        timestampLabel = try c.decode(String.self, forKey: .timestampLabel)
        ageDays = try c.decode(Int.self, forKey: .ageDays)
        category = try c.decode(MailCategory.self, forKey: .category)
        defaultCategory = try c.decodeIfPresent(MailCategory.self, forKey: .defaultCategory) ?? category
        classificationReason = try c.decode(String.self, forKey: .classificationReason)
        aiConfidence = try c.decodeIfPresent(Double.self, forKey: .aiConfidence) ?? 0.94
        isUnread = try c.decodeIfPresent(Bool.self, forKey: .isUnread) ?? false
        isStarred = try c.decodeIfPresent(Bool.self, forKey: .isStarred) ?? false
        needsReply = try c.decodeIfPresent(Bool.self, forKey: .needsReply) ?? false
        hasDeadline = try c.decodeIfPresent(Bool.self, forKey: .hasDeadline) ?? false
        isSuspicious = try c.decodeIfPresent(Bool.self, forKey: .isSuspicious) ?? false
        isSensitiveContent = try c.decodeIfPresent(Bool.self, forKey: .isSensitiveContent) ?? false
        isUncertain = try c.decodeIfPresent(Bool.self, forKey: .isUncertain) ?? false
        isArchived = try c.decodeIfPresent(Bool.self, forKey: .isArchived) ?? false
        snoozedUntil = try c.decodeIfPresent(String.self, forKey: .snoozedUntil)
        messages = try c.decodeIfPresent([ThreadMessage].self, forKey: .messages) ?? []
        gmail = try c.decodeIfPresent(GmailThreadState.self, forKey: .gmail)
    }
}

// MARK: - Sweep & History

public enum SweepMode: String, CaseIterable, Codable, Sendable, Identifiable {
    case suggest
    case assist
    case automatic

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .suggest: return "Suggest"
        case .assist: return "Assist"
        case .automatic: return "Automatic"
        }
    }

    public var summary: String {
        switch self {
        case .suggest:
            return "Review matching messages whenever you like. You choose which to archive."
        case .assist:
            return "Preview a sample day. Review the batch before anything moves to Archive."
        case .automatic:
            return "Run a sample day to archive matches immediately. Nothing runs in the background."
        }
    }
}

public struct SweepRule: Identifiable, Equatable, Codable, Sendable {
    public let id: String
    public var title: String
    public var description: String
    public var isEnabled: Bool
    public var targetCategory: MailCategory
    public var minAgeDays: Int
    public var requireRead: Bool

    public init(
        id: String,
        title: String,
        description: String,
        isEnabled: Bool,
        targetCategory: MailCategory,
        minAgeDays: Int,
        requireRead: Bool
    ) {
        self.id = id
        self.title = title
        self.description = description
        self.isEnabled = isEnabled
        self.targetCategory = targetCategory
        self.minAgeDays = minAgeDays
        self.requireRead = requireRead
    }
}

public enum HistoryActionKind: Equatable, Codable, Sendable {
    case archive
    case snooze(until: String)
    case sweep
    case autoSweep
}

public struct HistoryRecord: Identifiable, Equatable, Codable, Sendable {
    public let id: UUID
    public let timestamp: Date
    public let actionTitle: String
    public let kind: HistoryActionKind
    public let affectedThreadIds: [String]
    public let affectedSenders: [String]
    public var isUndone: Bool
    var gmailInboxIDs: [String]?

    public init(
        id: UUID = UUID(),
        timestamp: Date = Date(),
        actionTitle: String,
        kind: HistoryActionKind,
        affectedThreadIds: [String],
        affectedSenders: [String],
        isUndone: Bool = false
    ) {
        self.id = id
        self.timestamp = timestamp
        self.actionTitle = actionTitle
        self.kind = kind
        self.affectedThreadIds = affectedThreadIds
        self.affectedSenders = affectedSenders
        self.isUndone = isUndone
    }
}

// MARK: - Compose, Manual-Only Send & AI Suggestions

public struct DraftMessage: Identifiable, Equatable, Codable, Sendable {
    public let id: UUID
    public var accountId: String
    public var to: String
    public var cc: String
    public var bcc: String
    public var subject: String
    public var plainBody: String
    public var htmlBody: String?
    public var replyToThreadId: String?
    public var attachments: [String]
    public var scheduledFor: String?
    public var updatedAt: Date
    var googleOwnerID: String?
    var gmailReply: GmailReply?
    // Persisted before the HTTP request. Relaunch must never replay an attempt.
    var unconfirmedSend: UUID?

    public init(
        id: UUID = UUID(),
        accountId: String = "personal",
        to: String = "",
        cc: String = "",
        bcc: String = "",
        subject: String = "",
        plainBody: String = "",
        htmlBody: String? = nil,
        replyToThreadId: String? = nil,
        attachments: [String] = [],
        scheduledFor: String? = nil,
        updatedAt: Date = Date()
    ) {
        self.id = id
        self.accountId = accountId
        self.to = to
        self.cc = cc
        self.bcc = bcc
        self.subject = subject
        self.plainBody = plainBody
        self.htmlBody = htmlBody
        self.replyToThreadId = replyToThreadId
        self.attachments = attachments
        self.scheduledFor = scheduledFor
        self.updatedAt = updatedAt
    }
}

/// Mirrors `UserInitiatedSend` in `CONTRACTS.md`.
/// Sending is strictly manual-only and cannot be constructed without explicit user confirmation.
public struct UserInitiatedSend: Sendable, Equatable {
    public let draft: DraftMessage
    public let userConfirmedSend: Bool

    public init?(draft: DraftMessage, userConfirmedSend: Bool) {
        guard userConfirmedSend else { return nil }
        self.draft = draft
        self.userConfirmedSend = true
    }
}

public enum RewriteAction: Equatable, Hashable, Sendable {
    case shorten
    case friendlier
    case fixGrammar
    case bulletPoints
    case followUp
    case declinePolitely
    case custom(String)

    public static let quickChips: [RewriteAction] = [
        .shorten,
        .friendlier,
        .fixGrammar,
        .bulletPoints,
        .followUp,
        .declinePolitely
    ]

    public var title: String {
        switch self {
        case .shorten: return "Shorten"
        case .friendlier: return "Friendlier"
        case .fixGrammar: return "Fix grammar"
        case .bulletPoints: return "Bullet points"
        case .followUp: return "Follow-up"
        case .declinePolitely: return "Decline politely"
        case .custom(let prompt): return prompt
        }
    }
}

public struct RewriteProposal: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let actionTitle: String
    public let scopeLabel: String
    public let selectionRange: NSRange?
    public let originalText: String
    public let proposedText: String

    public init(
        id: UUID = UUID(),
        actionTitle: String,
        scopeLabel: String,
        selectionRange: NSRange?,
        originalText: String,
        proposedText: String
    ) {
        self.id = id
        self.actionTitle = actionTitle
        self.scopeLabel = scopeLabel
        self.selectionRange = selectionRange
        self.originalText = originalText
        self.proposedText = proposedText
    }
}

// MARK: - Calendar

/// Per-event semantic color tone, stored directly on the event so it remains
/// 100% consistent across Agenda, Timeline, and 3-Day views.
public enum CalendarEventTone: String, CaseIterable, Codable, Sendable {
    case sky
    case sage
    case plum
}

public enum EventInvitationStatus: String, CaseIterable, Codable, Sendable {
    case none
    case pending
    case accepted
    case maybe
    case declined

    public var displayName: String {
        switch self {
        case .none: return ""
        case .pending: return "Pending"
        case .accepted: return "Accepted"
        case .maybe: return "Maybe"
        case .declined: return "Declined"
        }
    }
}

public struct CalendarEvent: Identifiable, Equatable, Codable, Sendable {
    public let id: String
    public var title: String
    public var startDate: Date
    public var durationMinutes: Int
    public var location: String?
    public var organizer: String?
    public var calendarName: String
    public var reminderLabel: String
    public var relatedEmailSubject: String?
    public var invitationStatus: EventInvitationStatus
    public var tone: CalendarEventTone
    public var meetingLink: MeetingLink?
    var google: GoogleEventReference?

    public var endDate: Date {
        startDate.addingTimeInterval(TimeInterval(durationMinutes * 60))
    }

    /// Validated video-conferencing link resolved from structured meeting data,
    /// legacy cached Google Meet URLs, or a meeting link pasted in `location`.
    public var resolvedMeetingLink: MeetingLink? {
        if let meetingLink, let validated = MeetingLink.from(url: meetingLink.url) {
            return validated
        }
        if let legacyURL = google?.meeting, let validated = MeetingLink.from(url: legacyURL) {
            return validated
        }
        if let location, let extracted = MeetingLink.extract(from: location) {
            return extracted
        }
        return nil
    }

    /// Human-readable location text with redundant raw video-meeting URLs removed
    /// when a one-click Join action is already surfaced.
    public var displayLocation: String? {
        guard let raw = location?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        guard let meeting = resolvedMeetingLink else {
            return raw
        }
        return MeetingLink.cleanedLocation(from: raw, matching: meeting.provider)
    }

    public init(
        id: String,
        title: String,
        startDate: Date,
        durationMinutes: Int,
        location: String? = nil,
        organizer: String? = nil,
        calendarName: String = "Personal",
        reminderLabel: String = "15 min before",
        relatedEmailSubject: String? = nil,
        invitationStatus: EventInvitationStatus = .none,
        tone: CalendarEventTone,
        meetingLink: MeetingLink? = nil
    ) {
        self.id = id
        self.title = title
        self.startDate = startDate
        self.durationMinutes = durationMinutes
        self.location = location
        self.organizer = organizer
        self.calendarName = calendarName
        self.reminderLabel = reminderLabel
        self.relatedEmailSubject = relatedEmailSubject
        self.invitationStatus = invitationStatus
        self.tone = tone
        self.meetingLink = meetingLink
    }
}

// MARK: - Settings, Privacy Log & Toast

public enum SwipeDirectionSetting: String, CaseIterable, Codable, Sendable, Identifiable {
    case rightArchives
    case leftArchives

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .rightArchives: return "Right archives · Left snoozes"
        case .leftArchives: return "Left archives · Right snoozes"
        }
    }
}

public enum NotificationSetting: String, CaseIterable, Codable, Sendable, Identifiable {
    case peopleOnly
    case allMail
    case off

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .peopleOnly: return "People only"
        case .allMail: return "All mail"
        case .off: return "Off"
        }
    }
}

public enum ReadingTextSize: String, CaseIterable, Codable, Sendable, Identifiable {
    case standard
    case large

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .standard: return "Standard"
        case .large: return "Large"
        }
    }
}

public struct AppSettings: Equatable, Codable, Sendable {
    public var defaultAccountId: String
    public var swipeDirection: SwipeDirectionSetting
    public var notifications: NotificationSetting
    public var readingTextSize: ReadingTextSize
    public var defaultCalendarMode: CalendarViewMode
    public var automaticSorting: Bool
    public var theme: AppThemePreference
    public var loadRemoteImages: Bool

    public init(
        defaultAccountId: String = "personal",
        swipeDirection: SwipeDirectionSetting = .rightArchives,
        notifications: NotificationSetting = .peopleOnly,
        readingTextSize: ReadingTextSize = .standard,
        defaultCalendarMode: CalendarViewMode = .threeDays,
        automaticSorting: Bool = true,
        theme: AppThemePreference = .system,
        loadRemoteImages: Bool = true
    ) {
        self.defaultAccountId = defaultAccountId
        self.swipeDirection = swipeDirection
        self.notifications = notifications
        self.readingTextSize = readingTextSize
        self.defaultCalendarMode = defaultCalendarMode
        self.automaticSorting = automaticSorting
        self.theme = theme
        self.loadRemoteImages = loadRemoteImages
    }

    enum CodingKeys: String, CodingKey {
        case defaultAccountId, swipeDirection, notifications, readingTextSize
        case defaultCalendarMode, automaticSorting, theme, loadRemoteImages
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        defaultAccountId = try c.decodeIfPresent(String.self, forKey: .defaultAccountId) ?? "personal"
        swipeDirection = try c.decodeIfPresent(SwipeDirectionSetting.self, forKey: .swipeDirection) ?? .rightArchives
        notifications = try c.decodeIfPresent(NotificationSetting.self, forKey: .notifications) ?? .peopleOnly
        readingTextSize = try c.decodeIfPresent(ReadingTextSize.self, forKey: .readingTextSize) ?? .standard
        defaultCalendarMode = try c.decodeIfPresent(CalendarViewMode.self, forKey: .defaultCalendarMode) ?? .threeDays
        automaticSorting = try c.decodeIfPresent(Bool.self, forKey: .automaticSorting) ?? true
        theme = try c.decodeIfPresent(AppThemePreference.self, forKey: .theme) ?? .system
        loadRemoteImages = try c.decodeIfPresent(Bool.self, forKey: .loadRemoteImages) ?? true
    }
}

public struct NetworkActivityEntry: Identifiable, Equatable, Codable, Sendable {
    public let id: UUID
    public let timestampLabel: String
    public let service: String
    public let detail: String
    public let stayedOnDevice: Bool

    public init(
        id: UUID = UUID(),
        timestampLabel: String,
        service: String,
        detail: String,
        stayedOnDevice: Bool
    ) {
        self.id = id
        self.timestampLabel = timestampLabel
        self.service = service
        self.detail = detail
        self.stayedOnDevice = stayedOnDevice
    }
}

public enum UndoToastAction: Equatable, Sendable {
    case history(UUID)
    case reviewDraft(UUID)
    case cancelSend(UUID, restoreNeedsReply: Bool)
    case cancelSchedule(UUID)
    case none
}

public struct UndoToastState: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let message: String
    public let actionLabel: String?
    public let action: UndoToastAction
    public let confirmationIcon: String?

    public init(
        id: UUID = UUID(),
        message: String,
        actionLabel: String? = "Undo",
        action: UndoToastAction = .none,
        confirmationIcon: String? = nil
    ) {
        self.id = id
        self.message = message
        self.actionLabel = actionLabel
        self.action = action
        self.confirmationIcon = confirmationIcon
    }
}

public struct ClassificationResult: Equatable, Sendable {
    public let category: MailCategory
    public let confidence: Double
    public let reason: String
    public let isUncertain: Bool
    public let leavesDevice: Bool

    public init(
        category: MailCategory,
        confidence: Double,
        reason: String,
        isUncertain: Bool,
        leavesDevice: Bool = false
    ) {
        self.category = category
        self.confidence = confidence
        self.reason = reason
        self.isUncertain = isUncertain
        self.leavesDevice = leavesDevice
    }
}
