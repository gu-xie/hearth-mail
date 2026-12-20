import Foundation

struct GoogleCalendarClient: Sendable {
    let transport: any HTTPTransport
    private let root = URL(string: "https://www.googleapis.com/calendar/v3/")!
    private let eventFields = "id,etag,status,summary,description,location,start,end,organizer(self,displayName,email),attendees(self,responseStatus,email),attendeesOmitted,transparency,locked,eventType,recurringEventId,hangoutLink,conferenceData(entryPoints(entryPointType,uri))"

    private func request(_ segments: [String], token: String, query: [URLQueryItem] = [],
                         method: String = "GET", etag: String? = nil) throws -> URLRequest {
        var url = root
        for component in segments {
            guard !component.isEmpty, component != ".", component != "..",
                  component.rangeOfCharacter(from: .controlCharacters) == nil else { throw ConnectionError.invalidResponse }
            url = url.appending(component: component, directoryHint: .notDirectory)
        }
        var req = URLRequest(url: query.isEmpty ? url : url.appending(queryItems: query))
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if method != "GET" { req.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if let etag {
            guard etag.hasPrefix("\""), etag.hasSuffix("\""), !etag.contains(where: \.isNewline),
                  etag.utf8.allSatisfy({ (33...126).contains($0) && $0 != 44 }) else {
                throw ConnectionError.invalidResponse
            }
            req.setValue(etag, forHTTPHeaderField: "If-Match")
        }
        return req
    }

    private struct Page<Element: Decodable>: Decodable {
        let items: [Element]
        let nextPageToken: String?
    }

    private func list<Element: Decodable>(_ type: Element.Type, path: [String], token: String,
                                           query: [URLQueryItem]) async throws -> [Element] {
        var next: String?
        var visited: Set<String> = []
        var results: [Element] = []
        repeat {
            try Task.checkCancellation()
            var params = query
            if let next {
                guard visited.count < 100, visited.insert(next).inserted else { throw ConnectionError.invalidResponse }
                params.append(URLQueryItem(name: "pageToken", value: next))
            }
            let data = try await transport.data(for: request(path, token: token, query: params))
            guard let page = try? JSONDecoder().decode(Page<Element>.self, from: data),
                  results.count + page.items.count <= 20_000 else { throw ConnectionError.invalidResponse }
            results.append(contentsOf: page.items)
            next = page.nextPageToken
        } while next?.isEmpty == false
        return results
    }

    private struct Entry: Decodable {
        let id: String
        let accessRole: String
        let primary: Bool?
        let summary: String?
        let summaryOverride: String?
        let deleted: Bool?
    }

    func sources(token: String, accountID: String? = nil) async throws -> [GoogleCalendarSource] {
        let records = try await list(Entry.self, path: ["users", "me", "calendarList"], token: token, query: [
            URLQueryItem(name: "minAccessRole", value: "reader"),
            URLQueryItem(name: "maxResults", value: "250"),
            URLQueryItem(name: "fields", value: "nextPageToken,items(id,accessRole,primary,summary,summaryOverride,deleted)")
        ])
        var seen: Set<String> = []
        let sorted = records.filter {
            !$0.id.isEmpty && $0.deleted != true && ["owner", "writer", "reader"].contains($0.accessRole) &&
                seen.insert($0.id).inserted
        }.sorted { lhs, rhs in
            if (lhs.primary == true) != (rhs.primary == true) { return lhs.primary == true }
            return (lhs.summaryOverride ?? lhs.summary ?? lhs.id) < (rhs.summaryOverride ?? rhs.summary ?? rhs.id)
        }
        return sorted.enumerated().map { index, entry in
            let tones = CalendarEventTone.allCases
            let name = entry.summaryOverride ?? entry.summary ?? entry.id
            return GoogleCalendarSource(id: entry.id, name: name.isEmpty ? entry.id : name, role: entry.accessRole,
                                        primary: entry.primary == true, tone: tones[index % tones.count], accountID: accountID)
        }
    }

    func events(in source: GoogleCalendarSource, window: DateInterval, token: String,
                calendar: Calendar = .autoupdatingCurrent) async throws -> [CalendarEvent] {
        let items = try await list(GoogleEvent.self, path: ["calendars", source.id, "events"], token: token, query: [
            URLQueryItem(name: "timeMin", value: window.start.ISO8601Format()),
            URLQueryItem(name: "timeMax", value: window.end.ISO8601Format()),
            URLQueryItem(name: "singleEvents", value: "true"),
            URLQueryItem(name: "orderBy", value: "startTime"),
            URLQueryItem(name: "showDeleted", value: "false"),
            URLQueryItem(name: "maxResults", value: "1000"),
            URLQueryItem(name: "fields", value: "nextPageToken,items(\(eventFields))")
        ])
        var events: [String: CalendarEvent] = [:]
        for item in items { events[item.id] = try item.event(in: source, calendar: calendar) }
        return events.values.sorted { $0.startDate == $1.startDate ? $0.id < $1.id : $0.startDate < $1.startDate }
    }

    private struct EventBody: Encodable {
        let id: String?
        let summary: String?
        let location: String?
        let start: GoogleEventDate?
        let end: GoogleEventDate?
    }

    private struct ResponseBody: Encodable {
        struct Attendee: Encodable {
            let email: String
            let responseStatus: String
        }
        let attendees: [Attendee]
        let attendeesOmitted = true
    }

    private func rawReceipt(_ req: URLRequest, source: GoogleCalendarSource, id: String,
                            calendar: Calendar) async throws -> (GoogleEvent, CalendarEvent) {
        let data = try await transport.data(for: req)
        guard let item = try? JSONDecoder().decode(GoogleEvent.self, from: data), item.id == id,
              let event = try item.event(in: source, calendar: calendar) else { throw ConnectionError.invalidResponse }
        return (item, event)
    }

    private func receipt(_ req: URLRequest, source: GoogleCalendarSource, id: String,
                         calendar: Calendar) async throws -> CalendarEvent {
        try await rawReceipt(req, source: source, id: id, calendar: calendar).1
    }

    private func timedDate(_ value: Date, timeZone: String?) -> GoogleEventDate {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone.flatMap(TimeZone.init(identifier:)) ?? .autoupdatingCurrent
        return GoogleEventDate(value, allDay: false, calendar: cal)
    }

    private func datesMatch(_ lhs: Date, _ rhs: Date) -> Bool {
        // Tight serialization-precision tolerance for sub-second ISO 8601 rounding only.
        abs(lhs.timeIntervalSince(rhs)) < 2
    }

    /// Reuse the same UUID for the lifetime of the editor. A network loss
    /// after insertion can be reconciled without creating another event.
    func save(_ input: GoogleEventInput, in source: GoogleCalendarSource, creationID: UUID,
              replacing old: GoogleEventReference?, token: String,
              calendar: Calendar = .autoupdatingCurrent) async throws -> CalendarEvent {
        let trimmedTitle = input.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard source.writable, input.start < input.end,
              input.title.utf8.count <= 8_000, input.location.utf8.count <= 8_000 else {
            throw ConnectionError.calendarRejected
        }
        var path = ["calendars", source.id, "events"]
        let body: EventBody
        let id: String
        let method: String
        if let old {
            guard old.sourceID == source.id, old.editable, old.etag != nil, old.allDay == input.allDay else {
                throw ConnectionError.calendarForbidden
            }
            id = old.eventID
            path.append(id)
            method = "PATCH"

            let explicitDirty = input.dirtyFields
            let hasOriginalTimes = old.originalStart != nil && old.originalEnd != nil

            let summaryPatch: String?
            if let explicitDirty {
                if explicitDirty.contains(.summary) {
                    if trimmedTitle.isEmpty { throw ConnectionError.calendarRejected }
                    summaryPatch = input.title
                } else {
                    summaryPatch = nil
                }
            } else {
                let priorRawSummary = old.rawSummary
                let priorTrimmed = priorRawSummary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let wasUntitled = priorTrimmed.isEmpty
                let summaryUnchanged: Bool
                if let priorRawSummary {
                    summaryUnchanged = wasUntitled
                        ? (trimmedTitle.isEmpty || input.title == "(No title)" || input.title == priorRawSummary)
                        : (input.title == priorRawSummary || input.title == priorTrimmed)
                } else {
                    summaryUnchanged = trimmedTitle.isEmpty || input.title == "(No title)"
                }
                if !summaryUnchanged && trimmedTitle.isEmpty {
                    throw ConnectionError.calendarRejected
                }
                summaryPatch = summaryUnchanged ? nil : input.title
            }

            let locationPatch: String?
            if let explicitDirty {
                locationPatch = explicitDirty.contains(.location) ? input.location : nil
            } else {
                locationPatch = input.location == (old.rawLocation ?? "") ? nil : input.location
            }

            let startUnchanged: Bool
            let endUnchanged: Bool
            if let explicitDirty {
                if (explicitDirty.contains(.start) || explicitDirty.contains(.end)) && !hasOriginalTimes {
                    throw ConnectionError.calendarConflict
                }
                startUnchanged = !explicitDirty.contains(.start)
                endUnchanged = !explicitDirty.contains(.end)
            } else {
                guard hasOriginalTimes else { throw ConnectionError.calendarConflict }
                if input.allDay {
                    let nextStart = GoogleEventDate(input.start, allDay: true, calendar: calendar).date
                    let nextEnd = GoogleEventDate(input.end, allDay: true, calendar: calendar).date
                    startUnchanged = old.originalStart?.date != nil && old.originalStart?.date == nextStart
                    endUnchanged = old.originalEnd?.date != nil && old.originalEnd?.date == nextEnd
                } else {
                    if let origStart = old.originalStartInstant ?? old.originalStart?.instant(calendar: calendar) {
                        startUnchanged = abs(origStart.timeIntervalSince(input.start)) < 1
                    } else {
                        startUnchanged = false
                    }
                    if let origEnd = old.originalEndInstant ?? old.originalEnd?.instant(calendar: calendar) {
                        endUnchanged = abs(origEnd.timeIntervalSince(input.end)) < 1
                    } else {
                        endUnchanged = false
                    }
                }
            }
            let startPatch: GoogleEventDate? = startUnchanged ? nil : (
                input.allDay
                    ? GoogleEventDate(input.start, allDay: true, calendar: calendar)
                    : timedDate(input.start, timeZone: old.originalStart?.timeZone ?? old.originalTimeZone ?? calendar.timeZone.identifier)
            )
            let endPatch: GoogleEventDate? = endUnchanged ? nil : (
                input.allDay
                    ? GoogleEventDate(input.end, allDay: true, calendar: calendar)
                    : timedDate(input.end, timeZone: old.originalEnd?.timeZone ?? old.originalTimeZone ?? calendar.timeZone.identifier)
            )
            if summaryPatch == nil && locationPatch == nil && startPatch == nil && endPatch == nil {
                let get = try request(path, token: token, query: [URLQueryItem(name: "fields", value: eventFields)])
                return try await receipt(get, source: source, id: id, calendar: calendar)
            }
            body = EventBody(id: nil, summary: summaryPatch, location: locationPatch, start: startPatch, end: endPatch)
        } else {
            guard !trimmedTitle.isEmpty else { throw ConnectionError.calendarRejected }
            id = creationID.uuidString.replacingOccurrences(of: "-", with: "").lowercased()
            method = "POST"
            body = EventBody(
                id: id,
                summary: input.title,
                location: input.location,
                start: GoogleEventDate(input.start, allDay: input.allDay, calendar: calendar),
                end: GoogleEventDate(input.end, allDay: input.allDay, calendar: calendar)
            )
        }
        let params = [URLQueryItem(name: "fields", value: eventFields)]
        var req = try request(path, token: token, query: params, method: method, etag: old?.etag)
        req.httpBody = try JSONEncoder().encode(body)
        do { return try await receipt(req, source: source, id: id, calendar: calendar) }
        catch ConnectionError.duplicateEvent where old == nil {
            let get = try request(path + [id], token: token, query: params)
            let (raw, found) = try await rawReceipt(get, source: source, id: id, calendar: calendar)
            let startOK: Bool
            let endOK: Bool
            if input.allDay {
                let expectedStart = GoogleEventDate(input.start, allDay: true, calendar: calendar).date
                let expectedEnd = GoogleEventDate(input.end, allDay: true, calendar: calendar).date
                startOK = expectedStart != nil && raw.start?.date == expectedStart
                endOK = expectedEnd != nil && raw.end?.date == expectedEnd
            } else {
                let exactStart = raw.start?.instant(calendar: calendar) ?? found.startDate
                let exactEnd = raw.end?.instant(calendar: calendar) ?? found.endDate
                startOK = datesMatch(exactStart, input.start)
                endOK = datesMatch(exactEnd, input.end)
            }
            guard found.title == input.title, (found.location ?? "") == input.location,
                  found.isAllDay == input.allDay, startOK, endOK else { throw ConnectionError.calendarConflict }
            return found
        }
    }

    func delete(_ event: GoogleEventReference, in source: GoogleCalendarSource, token: String) async throws {
        guard event.editable, source.writable, event.sourceID == source.id, let etag = event.etag else {
            throw ConnectionError.calendarForbidden
        }
        let req = try request(["calendars", source.id, "events", event.eventID], token: token, method: "DELETE", etag: etag)
        _ = try await transport.data(for: req)
    }

    func respond(_ status: EventInvitationStatus, to event: GoogleEventReference,
                 in source: GoogleCalendarSource, token: String,
                 calendar: Calendar = .autoupdatingCurrent) async throws -> CalendarEvent {
        guard let email = event.responseEmail, let etag = event.etag, source.primary, source.writable,
              event.sourceID == source.id else { throw ConnectionError.calendarForbidden }
        let answer: String
        switch status {
        case .accepted: answer = "accepted"
        case .declined: answer = "declined"
        case .maybe: answer = "tentative"
        case .none, .pending: throw ConnectionError.calendarRejected
        }
        var req = try request(["calendars", source.id, "events", event.eventID], token: token,
            query: [URLQueryItem(name: "fields", value: eventFields)], method: "PATCH", etag: etag)
        req.httpBody = try JSONEncoder().encode(ResponseBody(attendees: [.init(email: email, responseStatus: answer)]))
        return try await receipt(req, source: source, id: event.eventID, calendar: calendar)
    }
}
