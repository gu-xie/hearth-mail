import Foundation

struct GoogleCalendarSource: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let name: String
    let role: String
    let primary: Bool
    let tone: CalendarEventTone

    var writable: Bool { role == "owner" || role == "writer" }
}

struct CalendarLink: Codable, Equatable, Sendable {
    var sources: [GoogleCalendarSource]
    var selectedIDs: Set<String>
    var window: DateInterval
    var lastSync: Date

    var enabled: [GoogleCalendarSource] { sources.filter { selectedIDs.contains($0.id) } }
    var writable: [GoogleCalendarSource] { enabled.filter(\.writable) }

    static func window(around date: Date, calendar: Calendar = SampleData.referenceCalendar) -> DateInterval {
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
}

struct GoogleEventInput: Sendable, Equatable {
    let title: String
    let start: Date
    let end: Date
    let location: String
    let allDay: Bool
}

extension CalendarEvent {
    var isAllDay: Bool { google?.allDay == true }
    var blocksTime: Bool { !isAllDay && google?.free != true && invitationStatus != .declined }

    func intersects(day: Date, calendar: Calendar = SampleData.referenceCalendar) -> Bool {
        guard let range = calendar.dateInterval(of: .day, for: day) else { return false }
        return startDate < range.end && endDate > range.start
    }
}

/// The API uses absolute instants for timed events and floating dates with
/// exclusive end dates for all-day events. Never assume a day lasts 24 hours.
struct GoogleEventDate: Codable, Sendable {
    let date: String?
    let dateTime: String?
    let timeZone: String?

    init(_ value: Date, allDay: Bool, calendar: Calendar = SampleData.referenceCalendar) {
        let parts = calendar.dateComponents([.year, .month, .day], from: value)
        date = allDay ? String(format: "%04d-%02d-%02d", parts.year!, parts.month!, parts.day!) : nil
        dateTime = allDay ? nil : value.ISO8601Format()
        timeZone = allDay ? nil : calendar.timeZone.identifier
    }

    func instant(calendar: Calendar) -> Date? {
        if let date {
            let fields = date.split(separator: "-").compactMap { Int($0) }
            guard fields.count == 3, date.count == 10,
                  let value = calendar.date(from: DateComponents(year: fields[0], month: fields[1], day: fields[2])),
                  GoogleEventDate(value, allDay: true, calendar: calendar).date == date else { return nil }
            return calendar.startOfDay(for: value)
        }
        guard let dateTime else { return nil }
        if let parsed = try? Date(dateTime, strategy: .iso8601) { return parsed }
        if let parsed = try? Date(dateTime, strategy: .iso8601.time(includingFractionalSeconds: true)) { return parsed }
        guard let timeZone, let zone = TimeZone(identifier: timeZone) else { return nil }
        let local = DateFormatter()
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
    let id: String
    let etag: String?
    let status: String?
    let summary: String?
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

    func event(in source: GoogleCalendarSource, calendar: Calendar = SampleData.referenceCalendar) throws -> CalendarEvent? {
        if status == "cancelled" { return nil }
        guard !id.isEmpty, let start, let end, (start.date == nil) == (end.date == nil),
              let begins = start.instant(calendar: calendar), let finishes = end.instant(calendar: calendar),
              finishes >= begins else { throw ConnectionError.invalidResponse }
        let own = attendees?.first { $0.isSelf == true }
        let owner = organizer?.isSelf == true
        let hasGuests = attendeesOmitted == true || attendees?.contains(where: { $0.isSelf != true }) == true
        let ordinary = (eventType ?? "default") == "default" && locked != true && status != "cancelled"
        let mutable = source.writable && ordinary && etag?.isEmpty == false
        let attendee = owner ? nil : own
        let response: EventInvitationStatus = switch attendee?.responseStatus {
        case "accepted": .accepted
        case "tentative": .maybe
        case "declined": .declined
        case "needsAction": .pending
        default: .none
        }
        let meet = hangoutLink.flatMap { URL(string: $0) }.flatMap { url -> URL? in
            guard url.scheme == "https", url.host == "meet.google.com", url.user == nil, url.password == nil,
                  url.port == nil else { return nil }
            return url
        }
        let label = summary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var event = CalendarEvent(
            id: "google-\(source.id.utf8.count)-\(source.id)-\(id)", title: label.isEmpty ? "(No title)" : label,
            startDate: begins, durationMinutes: max(1, Int(ceil(finishes.timeIntervalSince(begins) / 60))),
            location: location, organizer: owner ? "You" : (organizer?.displayName ?? organizer?.email),
            calendarName: source.name, reminderLabel: "Managed in Google Calendar", invitationStatus: response, tone: source.tone
        )
        event.google = GoogleEventReference(sourceID: source.id, eventID: id, etag: etag,
            allDay: start.date != nil, free: transparency == "transparent", editable: mutable && owner && !hasGuests,
            responseEmail: mutable && response != .none && source.primary ? attendee?.email : nil,
            meeting: meet, recurring: recurringEventId != nil)
        return event
    }
}
