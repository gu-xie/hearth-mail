import Foundation

struct GoogleCalendarSource: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let name: String
    let role: String
    let primary: Bool
    let tone: CalendarEventTone
    var accountID: String?

    init(id: String, name: String, role: String, primary: Bool, tone: CalendarEventTone, accountID: String? = nil) {
        self.id = id
        self.name = name
        self.role = role
        self.primary = primary
        self.tone = tone
        self.accountID = accountID
    }

    var writable: Bool { role == "owner" || role == "writer" }
}

struct CalendarLink: Codable, Equatable, Sendable {
    var sources: [GoogleCalendarSource]
    var selectedIDs: Set<String>
    var window: DateInterval
    var lastSync: Date
    var failedSourceIDs: Set<String>?

    var enabled: [GoogleCalendarSource] { sources.filter { selectedIDs.contains($0.id) } }
    var writable: [GoogleCalendarSource] { enabled.filter(\.writable) }

    static func window(around date: Date, calendar: Calendar = .autoupdatingCurrent) -> DateInterval {
        let day = calendar.startOfDay(for: date)
        return DateInterval(start: calendar.date(byAdding: .day, value: -30, to: day)!,
                            end: calendar.date(byAdding: .day, value: 91, to: day)!)
    }

    func covers(_ day: Date) -> Bool {
        let margin: TimeInterval = 7 * 86_400
        return day >= window.start.addingTimeInterval(margin) && day < window.end.addingTimeInterval(-margin)
    }
}

struct GoogleEventReference: Codable, Equatable, Sendable {
    let sourceID: String
    let eventID: String
    let etag: String?
    let allDay: Bool
    let free: Bool
    let editable: Bool
    let responseEmail: String?
    let meeting: URL?
    let recurring: Bool
    var accountID: String?
    var rawSummary: String?
    var rawLocation: String?
    var originalStart: GoogleEventDate?
    var originalEnd: GoogleEventDate?
    var originalTimeZone: String?
    var originalStartInstant: Date?
    var originalEndInstant: Date?

    init(
        sourceID: String,
        eventID: String,
        etag: String?,
        allDay: Bool,
        free: Bool,
        editable: Bool,
        responseEmail: String?,
        meeting: URL?,
        recurring: Bool,
        accountID: String? = nil,
        rawSummary: String? = nil,
        rawLocation: String? = nil,
        originalStart: GoogleEventDate? = nil,
        originalEnd: GoogleEventDate? = nil,
        originalTimeZone: String? = nil,
        originalStartInstant: Date? = nil,
        originalEndInstant: Date? = nil
    ) {
        self.sourceID = sourceID
        self.eventID = eventID
        self.etag = etag
        self.allDay = allDay
        self.free = free
        self.editable = editable
        self.responseEmail = responseEmail
        self.meeting = meeting
        self.recurring = recurring
        self.accountID = accountID
        self.rawSummary = rawSummary
        self.rawLocation = rawLocation
        self.originalStart = originalStart
        self.originalEnd = originalEnd
        self.originalTimeZone = originalTimeZone
        self.originalStartInstant = originalStartInstant
        self.originalEndInstant = originalEndInstant
    }
}

enum GoogleEventField: String, Hashable, Sendable {
    case summary, location, start, end
}

struct GoogleEventInput: Sendable, Equatable {
    let title: String
    let start: Date
    let end: Date
    let location: String
    let allDay: Bool
    var dirtyFields: Set<GoogleEventField>?

    init(
        title: String,
        start: Date,
        end: Date,
        location: String,
        allDay: Bool,
        dirtyFields: Set<GoogleEventField>? = nil
    ) {
        self.title = title
        self.start = start
        self.end = end
        self.location = location
        self.allDay = allDay
        self.dirtyFields = dirtyFields
    }
}

extension CalendarEvent {
    var isAllDay: Bool {
        if let google { return google.allDay }
        return durationMinutes >= 1440
    }
    var blocksTime: Bool { !isAllDay && google?.free != true && invitationStatus != .declined }

    func intersects(day: Date, calendar: Calendar = .autoupdatingCurrent) -> Bool {
        guard let range = calendar.dateInterval(of: .day, for: day) else { return false }
        return startDate < range.end && endDate > range.start
    }
}

/// The API uses absolute instants for timed events and floating dates with
/// exclusive end dates for all-day events. Always encode/decode wire dates with
/// the Gregorian calendar in the supplied time zone.
struct GoogleEventDate: Codable, Equatable, Sendable {
    let date: String?
    let dateTime: String?
    let timeZone: String?

    private static func gregorian(from calendar: Calendar) -> Calendar {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = calendar.timeZone
        return cal
    }

    init(_ value: Date, allDay: Bool, calendar: Calendar = .autoupdatingCurrent) {
        let greg = Self.gregorian(from: calendar)
        let parts = greg.dateComponents([.year, .month, .day], from: value)
        date = allDay ? String(format: "%04d-%02d-%02d", parts.year!, parts.month!, parts.day!) : nil
        dateTime = allDay ? nil : value.ISO8601Format()
        timeZone = allDay ? nil : calendar.timeZone.identifier
    }

    init(date: String?, dateTime: String?, timeZone: String?) {
        self.date = date
        self.dateTime = dateTime
        self.timeZone = timeZone
    }

    func instant(calendar: Calendar) -> Date? {
        let greg = Self.gregorian(from: calendar)
        if let date {
            let fields = date.split(separator: "-").compactMap { Int($0) }
            guard fields.count == 3, date.count == 10,
                  let value = greg.date(from: DateComponents(year: fields[0], month: fields[1], day: fields[2])),
                  GoogleEventDate(value, allDay: true, calendar: greg).date == date else { return nil }
            return greg.startOfDay(for: value)
        }
        guard let dateTime else { return nil }
        if let parsed = try? Date(dateTime, strategy: .iso8601) { return parsed }
        if let parsed = try? Date(dateTime, strategy: .iso8601.time(includingFractionalSeconds: true)) { return parsed }
        guard let timeZone, let zone = TimeZone(identifier: timeZone) else { return nil }
        let local = DateFormatter()
        local.calendar = Calendar(identifier: .gregorian)
        local.locale = Locale(identifier: "en_US_POSIX")
        local.timeZone = zone
        local.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
        return local.date(from: dateTime)
    }
}

struct GoogleEvent: Decodable, Sendable {
    struct Participant: Decodable, Sendable {
        let email: String?
        let displayName: String?
        let isSelf: Bool?
        let responseStatus: String?
        enum CodingKeys: String, CodingKey {
            case email, displayName, responseStatus
            case isSelf = "self"
        }
    }
    struct ConferenceData: Decodable, Sendable {
        struct EntryPoint: Decodable, Sendable {
            let entryPointType: String?
            let uri: String?
        }
        let entryPoints: [EntryPoint]?
    }
    let id: String
    let etag: String?
    let status: String?
    let summary: String?
    let description: String?
    let location: String?
    let start: GoogleEventDate?
    let end: GoogleEventDate?
    let organizer: Participant?
    let attendees: [Participant]?
    let attendeesOmitted: Bool?
    let transparency: String?
    let locked: Bool?
    let eventType: String?
    let recurringEventId: String?
    let hangoutLink: String?
    let conferenceData: ConferenceData?

    func event(in source: GoogleCalendarSource, calendar: Calendar = .autoupdatingCurrent) throws -> CalendarEvent? {
        if status == "cancelled" { return nil }
        guard !id.isEmpty, let start, let end, (start.date == nil) == (end.date == nil),
              let begins = start.instant(calendar: calendar), let finishes = end.instant(calendar: calendar),
              finishes >= begins else { throw ConnectionError.invalidResponse }
        let own = attendees?.first { $0.isSelf == true }
        let owner = organizer?.isSelf == true
        let hasGuests = attendeesOmitted == true || attendees?.contains(where: { $0.isSelf != true }) == true
        let ordinary = (eventType ?? "default") == "default" && locked != true && status != "cancelled"
        let mutable = source.writable && ordinary && etag?.isEmpty == false
        let canModify = owner || !source.primary
        let attendee = owner ? nil : own
        let response: EventInvitationStatus = switch attendee?.responseStatus {
        case "accepted": .accepted
        case "tentative": .maybe
        case "declined": .declined
        case "needsAction": .pending
        default: .none
        }
        let conferenceEntries = conferenceData?.entryPoints?.map { (type: $0.entryPointType, uri: $0.uri) } ?? []
        let resolvedMeeting = MeetingLink.resolve(
            conferenceEntryPoints: conferenceEntries,
            hangoutLink: hangoutLink,
            location: location,
            description: description
        )
        let label = summary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let ownerPrefix = source.accountID.map { "\($0)-" } ?? ""
        var event = CalendarEvent(
            id: "google-\(ownerPrefix)\(source.id.utf8.count)-\(source.id)-\(id)", title: label.isEmpty ? "(No title)" : label,
            startDate: begins, durationMinutes: max(1, Int(ceil(finishes.timeIntervalSince(begins) / 60))),
            location: location, organizer: owner ? "You" : (organizer?.displayName ?? organizer?.email),
            calendarName: source.name, reminderLabel: "Managed in Google Calendar", invitationStatus: response,
            tone: source.tone, meetingLink: resolvedMeeting
        )
        event.google = GoogleEventReference(
            sourceID: source.id,
            eventID: id,
            etag: etag,
            allDay: start.date != nil,
            free: transparency == "transparent",
            editable: mutable && canModify && !hasGuests,
            responseEmail: mutable && response != .none && source.primary ? attendee?.email : nil,
            meeting: resolvedMeeting?.url,
            recurring: recurringEventId != nil,
            accountID: source.accountID,
            rawSummary: summary,
            rawLocation: location,
            originalStart: start,
            originalEnd: end,
            originalTimeZone: start.timeZone ?? end.timeZone,
            originalStartInstant: begins,
            originalEndInstant: finishes
        )
        return event
    }
}
