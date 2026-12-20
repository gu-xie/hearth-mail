import Foundation
@testable import HearthMail

/// A fictional Google Calendar account shared by the state tests and the
/// socket-level integration tests. The shipping app cannot select this server.
struct CalendarFixture {
    static let day = SampleData.referenceToday
    static func at(_ hour: Int, _ minute: Int = 0, offset: Int = 0) -> Date {
        let cal = SampleData.referenceCalendar
        let date = cal.date(byAdding: .day, value: offset, to: day)!
        return cal.date(bySettingHour: hour, minute: minute, second: 0, of: date)!
    }

    enum Fault { case clean, pageTwo, tokenCycle, conflict, lostInsert, empty, malformed, forbiddenSecondary }
    var fault: Fault = .clean
    var inserts: [String: Data] = [:]
    var removed: Set<String> = []

    static let sources = Data(#"""
    {"items":[{"id":"home","summary":"Personal","accessRole":"owner","primary":true},
              {"id":"studio","summary":"North Studio","accessRole":"reader"},
              {"id":"away","summary":"Private","accessRole":"freeBusyReader"}]}
    """#.utf8)

    static func item(_ id: String, name: String, start: Date, end: Date, allDay: Bool = false) -> [String: Any] {
        func when(_ date: Date) -> [String: String] {
            if allDay { return ["date": GoogleEventDate(date, allDay: true).date!] }
            return ["dateTime": date.ISO8601Format()]
        }
        return ["id": id, "etag": "\"v1\"", "status": "confirmed", "summary": name,
                "start": when(start), "end": when(end), "organizer": ["self": true]]
    }

    static var personal: [[String: Any]] {
        var invite = item("meeting", name: "Design review", start: at(10), end: at(11))
        invite["attendees"] = [["self": true, "email": "reader@example.com", "responseStatus": "needsAction"],
                               ["email": "host@example.com", "responseStatus": "accepted"]]
        invite["organizer"] = ["self": false, "displayName": "Maya Chen"]
        invite["location"] = "Studio North"
        invite["hangoutLink"] = "https://meet.google.com/abc-defg-hij"
        invite["recurringEventId"] = "series"
        return [
            item("day", name: "School break", start: at(0), end: at(0, offset: 2), allDay: true),
            item("notes", name: "Project notes", start: at(9), end: at(9, 45)), invite,
            item("coffee", name: "Coffee with Nora", start: at(10, 30), end: at(11, 15)),
            item("train", name: "Train to the lake", start: at(13), end: at(14, 30)),
            item("prep", name: "Team check-in", start: at(9, offset: 1), end: at(10, offset: 1)),
            item("read", name: "Reading hour", start: at(11, offset: 2), end: at(12, offset: 2)),
            ["id": "cancelled", "status": "cancelled"]
        ]
    }

    mutating func data(for request: URLRequest) throws -> Data {
        guard let url = request.url else { throw ConnectionError.invalidEndpoint }
        let path = url.path
        let method = request.httpMethod ?? "GET"
        let params = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let page = params.first { $0.name == "pageToken" }?.value
        if path.hasSuffix("/calendarList") { return Self.sources }
        if path.hasSuffix("/studio/events") {
            if fault == .forbiddenSecondary { throw ConnectionError.calendarForbidden }
            return try JSONSerialization.data(withJSONObject: ["items": [
                Self.item("notes", name: "Studio showcase", start: Self.at(14), end: Self.at(15))]])
        }
        if path.hasSuffix("/home/events"), method == "GET" {
            if fault == .empty { return Data(#"{"items":[]}"#.utf8) }
            if fault == .malformed { return Data(#"{"items":[{"id":"broken"}]}"#.utf8) }
            if page != nil && fault == .pageTwo { throw ConnectionError.offline }
            let recent = try inserts.values.compactMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let base = Self.personal.filter {
                guard let id = $0["id"] as? String else { return false }
                return !removed.contains(id) && inserts[id] == nil
            }
            let items = base + recent
            let subset = page == nil ? Array(items.prefix(3)) : Array(items.dropFirst(3))
            var list: [String: Any] = ["items": subset]
            if page == nil || fault == .tokenCycle { list["nextPageToken"] = "second" }
            return try JSONSerialization.data(withJSONObject: list)
        }
        if method == "GET", let previous = inserts[url.lastPathComponent] { return previous }
        if fault == .conflict { throw ConnectionError.calendarConflict }
        if method == "DELETE" {
            removed.insert(url.lastPathComponent)
            inserts[url.lastPathComponent] = nil
            return Data()
        }
        guard let payload = request.httpBody,
              let fields = try JSONSerialization.jsonObject(with: payload) as? [String: Any] else {
            throw ConnectionError.invalidResponse
        }
        let id = fields["id"] as? String ?? url.lastPathComponent
        if method == "POST" && inserts[id] != nil { throw ConnectionError.duplicateEvent }
        var output: [String: Any]
        if let data = inserts[id] {
            output = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        } else {
            output = Self.personal.first { $0["id"] as? String == id } ?? ["organizer": ["self": true]]
        }
        output.merge(fields) { _, new in new }
        if var attendees = fields["attendees"] as? [[String: Any]], !attendees.isEmpty {
            attendees[0]["self"] = true
            output["attendees"] = attendees
        }
        output["etag"] = method == "POST" ? "\"v1\"" : "\"v2\""
        let response = try JSONSerialization.data(withJSONObject: output)
        inserts[id] = response
        if method == "POST" && fault == .lostInsert { throw ConnectionError.offline }
        return response
    }
}
