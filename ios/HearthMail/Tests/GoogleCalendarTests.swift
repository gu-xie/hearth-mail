import Foundation
import XCTest
@testable import HearthMail

@MainActor
final class GoogleCalendarTests: XCTestCase {
    private func ready(_ fixture: ConnectionFixture) async -> HearthAppStore {
        let app = await fixture.ready()
        app.selectedDate = CalendarFixture.day
        app.refreshCalendar(requestAccess: true)
        await app.calendarWorker?.value
        return app
    }

    private func change(_ app: HearthAppStore, id: UUID = UUID(), name: String = "At the park",
                        old: CalendarEvent? = nil, sourceID: String = "home") async -> String? {
        let input = GoogleEventInput(title: name, start: CalendarFixture.at(18), end: CalendarFixture.at(19),
                                     location: "West entrance", allDay: false)
        return await app.applyCalendarEdit(.save(input, creationID: id, replacing: old), sourceID: sourceID)
    }

    func testConsentIsSeparateAndNoScopeEscalationOnRefresh() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        app.refreshCalendar()
        XCTAssertNil(app.calendarWorker)
        XCTAssertEqual(f.identity.calendarRequests, [])
        f.identity.calendarFailure = .calendarPermission
        app.refreshCalendar(requestAccess: true)
        await app.calendarWorker?.value
        XCTAssertNil(app.calendarLink)
        XCTAssertEqual(app.connection?.calendarProblem, .calendarPermission)
        XCTAssertEqual(app.inboxThreads.count, 1)
        XCTAssertNil(app.connection?.problem)
        f.identity.calendarFailure = nil
        app.refreshCalendar(requestAccess: true)
        await app.calendarWorker?.value
        XCTAssertEqual(app.calendarLink?.selectedIDs, ["home"])
        XCTAssertEqual(app.calendarLink?.sources.map(\.id), ["home", "studio"])
        XCTAssertEqual(app.calendarLink?.writable.map(\.id), ["home"])
        XCTAssertTrue(app.connection?.calendarProblem == nil)
        f.identity.calendarFailure = .calendarPermission
        await app.refreshAndWait()
        XCTAssertEqual(f.identity.calendarRequests, [true, true, false])
        XCTAssertEqual(app.calendarEvents.count, 7)
        XCTAssertNil(app.connection?.problem)
        XCTAssertFalse(app.networkLog.contains { $0.detail.contains("Design review") || $0.detail.contains("example.com") })
        XCTAssertEqual(Set(GoogleSession.calendarScopes), Set(["https://www.googleapis.com/auth/calendar.calendarlist.readonly",
                                                               "https://www.googleapis.com/auth/calendar.events"]))
    }

    func testPaginatedWindowsMultipleCalendarsAndLocalEventIsolation() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        let link = try XCTUnwrap(app.calendarLink)
        XCTAssertTrue(link.covers(CalendarFixture.day))
        let first = await f.transport.requests.filter { $0.url?.path.hasSuffix("/events") == true }
        XCTAssertEqual(first.count, 2)
        for request in first {
            let url = try XCTUnwrap(request.url)
            XCTAssertEqual(url.host, "www.googleapis.com")
            XCTAssertTrue(url.path.hasSuffix("/home/events"))
            let params = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
            XCTAssertTrue(params.contains(URLQueryItem(name: "timeMin", value: link.window.start.ISO8601Format())))
            XCTAssertTrue(params.contains(URLQueryItem(name: "timeMax", value: link.window.end.ISO8601Format())))
            XCTAssertTrue(params.contains(URLQueryItem(name: "singleEvents", value: "true")))
        }
        XCTAssertNil(app.addEvent(title: "Private notes", startDate: CalendarFixture.at(17)))
        app.refreshCalendar(selecting: ["studio", "home", "absent"])
        await app.calendarWorker?.value
        XCTAssertEqual(app.calendarLink?.selectedIDs, ["home", "studio"])
        XCTAssertEqual(app.calendarEvents.count, 9)
        XCTAssertEqual(Set(app.calendarEvents.map(\.id)).count, 9)
        let readOnly = try XCTUnwrap(app.calendarEvents.first { $0.google?.sourceID == "studio" })
        XCTAssertEqual(readOnly.google?.editable, false)
        let blocked = await change(app, sourceID: "studio")
        XCTAssertNotNil(blocked)
        let restored = f.store()
        restored.restoreAccount()
        await restored.syncWorker?.value
        await restored.calendarWorker?.value
        XCTAssertEqual(restored.calendarLink?.selectedIDs, ["home", "studio"])
        XCTAssertEqual(restored.calendarEvents.count, 9)
        restored.refreshCalendar(selecting: ["home"])
        await restored.calendarWorker?.value
        XCTAssertFalse(restored.calendarEvents.contains { $0.google?.sourceID == "studio" })
        restored.selectedDate = CalendarFixture.at(9, offset: 200)
        await restored.calendarWorker?.value
        XCTAssertTrue(restored.calendarLink?.covers(restored.selectedDate) == true)
        restored.turnOffCalendar()
        XCTAssertNil(restored.calendarLink)
        XCTAssertEqual(restored.calendarEvents.map(\.title), ["Private notes"])
        XCTAssertEqual(f.storage.mailbox?.calendar.count, 1)
        XCTAssertEqual(restored.inboxThreads.count, 1)
        let writes = await f.transport.requests.filter { $0.httpMethod != "GET" }
        XCTAssertTrue(writes.isEmpty)
    }

    func testFailedOrCyclicPagesKeepPreviousSnapshotSuccessfulEmptyPageRemovesStaleEvents() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        let prior = app.calendarEvents
        XCTAssertEqual(prior.count, 7)
        for fault in [CalendarFixture.Fault.pageTwo, .tokenCycle, .malformed] {
            await f.transport.calendarFault(fault)
            app.refreshCalendar()
            await app.calendarWorker?.value
            XCTAssertEqual(app.calendarEvents, prior)
            XCTAssertEqual(f.storage.mailbox?.calendar, prior)
            XCTAssertNotNil(app.connection?.calendarProblem)
        }
        await f.transport.calendarFault(.empty)
        app.selectedEventId = prior.first?.id
        app.refreshCalendar()
        await app.calendarWorker?.value
        XCTAssertTrue(app.calendarEvents.isEmpty)
        XCTAssertNil(app.selectedEventId)
    }

    func testLatePageCannotRestoreDisconnectedOrDisabledData() async throws {
        for disconnect in [false, true] {
            let f = ConnectionFixture()
            let app = await ready(f)
            await f.transport.pause("/home/events")
            app.refreshCalendar()
            let worker = app.calendarWorker
            await f.transport.waitForPause()
            if disconnect { XCTAssertTrue(app.disconnectGoogle()) }
            else { app.turnOffCalendar() }
            await f.transport.resume()
            await worker?.value
            XCTAssertNil(app.calendarLink)
            XCTAssertFalse(app.calendarEvents.contains { $0.google != nil })
            XCTAssertNil(f.storage.mailbox?.calendarLink)
            XCTAssertEqual(app.connected, !disconnect)
        }
    }

    func testInsertReconcilesLostAcknowledgementAndUsesETagsForUpdateAndDelete() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        let id = UUID()
        await f.transport.calendarFault(.lostInsert)
        let first = await change(app, id: id)
        XCTAssertNotNil(first)
        XCTAssertEqual(app.calendarEvents.count, 7)
        await f.transport.calendarFault(.clean)
        let second = await change(app, id: id)
        XCTAssertNil(second)
        let found = try XCTUnwrap(app.calendarEvents.first { $0.title == "At the park" })
        XCTAssertEqual(found.google?.eventID, id.uuidString.lowercased().replacingOccurrences(of: "-", with: ""))
        XCTAssertEqual(app.calendarEvents.count, 8)
        let edited = await change(app, name: "At the gate", old: found)
        XCTAssertNil(edited)
        let latest = try XCTUnwrap(app.calendarEvents.first { $0.title == "At the gate" })
        XCTAssertEqual(latest.google?.etag, "\"v2\"")
        XCTAssertEqual(latest.id, found.id)
        let stale = await change(app, name: "Overwrite", old: found)
        XCTAssertEqual(stale, ConnectionError.calendarConflict.localizedDescription)
        let deleted = await app.applyCalendarEdit(.delete(latest), sourceID: "home")
        XCTAssertNil(deleted)
        XCTAssertEqual(f.storage.mailbox?.calendar.count, 7)
        let writes = await f.transport.requests.filter { $0.httpMethod != "GET" }
        XCTAssertEqual(writes.compactMap(\.httpMethod), ["POST", "POST", "PATCH", "DELETE"])
        XCTAssertEqual(writes.filter { $0.httpMethod == "PATCH" }.first?.value(forHTTPHeaderField: "If-Match"), "\"v1\"")
        XCTAssertEqual(writes.last?.value(forHTTPHeaderField: "If-Match"), "\"v2\"")
        let patch = try XCTUnwrap(writes.first { $0.httpMethod == "PATCH" }?.httpBody)
        let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: patch) as? [String: Any])
        XCTAssertEqual(Set(fields.keys), ["summary", "location", "start", "end"])
    }

    func testInviteOnlySendsOwnResponseAndDoesNotAllowEventModification() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        let invitation = try XCTUnwrap(app.calendarEvents.first { $0.invitationStatus == .pending })
        XCTAssertTrue(invitation.google?.recurring == true)
        XCTAssertFalse(invitation.google?.editable ?? true)
        XCTAssertEqual(invitation.google?.meeting?.host, "meet.google.com")
        app.updateInvitation(eventId: invitation.id, status: .accepted)
        XCTAssertEqual(app.event(byId: invitation.id)?.invitationStatus, .pending)
        let invalid = await app.applyCalendarEdit(.delete(invitation), sourceID: "home")
        XCTAssertNotNil(invalid)
        let error = await app.applyCalendarEdit(.respond(invitation, .maybe), sourceID: "home")
        XCTAssertNil(error)
        XCTAssertEqual(app.event(byId: invitation.id)?.invitationStatus, .maybe)
        let writes = await f.transport.requests.filter { $0.httpMethod != "GET" }
        XCTAssertEqual(writes.count, 1)
        let patch = try XCTUnwrap(writes.first)
        XCTAssertEqual(patch.value(forHTTPHeaderField: "If-Match"), "\"v1\"")
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(patch.httpBody)) as? [String: Any])
        XCTAssertEqual(object["attendeesOmitted"] as? Bool, true)
        XCTAssertEqual(object["attendees"] as? [[String: String]], [["email": "reader@example.com", "responseStatus": "tentative"]])
        XCTAssertEqual(Set(object.keys), ["attendees", "attendeesOmitted"])
    }

    func testConflictAndLostStorageNeverAcknowledgeARejectedWrite() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        let item = try XCTUnwrap(app.calendarEvents.first { $0.google?.eventID == "notes" })
        await f.transport.calendarFault(.conflict)
        let edited = await change(app, name: "New title", old: item)
        XCTAssertEqual(edited, ConnectionError.calendarConflict.localizedDescription)
        await app.calendarWorker?.value
        XCTAssertEqual(app.event(byId: item.id), item)
        await f.transport.calendarFault(.clean)
        await f.transport.pause("/home/events")
        let saving = Task { await self.change(app) }
        await f.transport.waitForPause()
        let duplicate = await change(app)
        XCTAssertNotNil(duplicate)
        XCTAssertFalse(app.disconnectGoogle())
        app.turnOffCalendar()
        XCTAssertNotNil(app.calendarLink)
        await f.transport.resume()
        let saved = await saving.value
        XCTAssertNil(saved)
        XCTAssertEqual(app.calendarEvents.count, 8)
        f.storage.unavailable = true
        app.turnOffCalendar()
        XCTAssertNotNil(app.calendarLink)
        XCTAssertEqual(app.connection?.calendarProblem, .storage)
    }

    func testCachedBuildThreeDraftAndCalendarDecodeAndNeverUpload() async throws {
        let f = ConnectionFixture()
        let local = CalendarEvent(id: "local", title: "Notes", startDate: CalendarFixture.at(6), durationMinutes: 30, tone: .sage)
        let mail = DraftMessage(accountId: "google", plainBody: "Personal note")
        let old = MailboxSnapshot(account: f.identity.user, drafts: [mail], calendar: [local], requiresSetup: false)
        let data = try JSONEncoder().encode(old)
        let text = String(decoding: data, as: UTF8.self)
        XCTAssertFalse(text.contains("calendarLink"))
        XCTAssertFalse(text.contains("googleOwnerID"))
        f.storage.mailbox = try JSONDecoder().decode(MailboxSnapshot.self, from: data)
        let app = f.store()
        app.restoreAccount()
        await app.syncWorker?.value
        XCTAssertEqual(app.drafts.first?.googleOwnerID, f.identity.user.id)
        XCTAssertTrue(app.sentDrafts.isEmpty)
        XCTAssertNil(app.calendarLink)
        app.refreshCalendar(requestAccess: true)
        await app.calendarWorker?.value
        XCTAssertEqual(app.calendarEvents.filter { $0.google == nil }, [local])
        let requests = await f.transport.requests
        XCTAssertTrue(requests.allSatisfy { $0.httpMethod == "GET" })
        let updated = try XCTUnwrap(f.storage.mailbox)
        let roundTrip = try JSONDecoder().decode(MailboxSnapshot.self, from: JSONEncoder().encode(updated))
        XCTAssertEqual(updated.calendarLink, roundTrip.calendarLink)
        XCTAssertEqual(updated.calendar, roundTrip.calendar)
    }

    func testAllDayUsesLocalExclusiveEndAcrossDSTAndTimedEventsHonorOffsets() throws {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Chicago"))
        let source = GoogleCalendarSource(id: "a", name: "Personal", role: "owner", primary: true, tone: .sky)
        let item = try JSONDecoder().decode(GoogleEvent.self, from:
            Data(#"{"id":"a","start":{"date":"2026-03-08"},"end":{"date":"2026-03-09"}}"#.utf8))
        let event = try XCTUnwrap(item.event(in: source, calendar: cal))
        XCTAssertEqual(event.durationMinutes, 23 * 60)
        XCTAssertTrue(event.isAllDay)
        XCTAssertTrue(event.intersects(day: event.startDate, calendar: cal))
        XCTAssertFalse(event.intersects(day: event.endDate, calendar: cal))
        XCTAssertFalse(event.blocksTime)
        let timed = try JSONDecoder().decode(GoogleEvent.self, from:
            Data(#"{"id":"b","start":{"dateTime":"2026-03-08T01:30:00.000-06:00"},"end":{"dateTime":"2026-03-08T03:30:00-05:00"}}"#.utf8))
        XCTAssertEqual(try timed.event(in: source, calendar: cal)?.durationMinutes, 60)
        let invalid = try JSONDecoder().decode(GoogleEvent.self, from:
            Data(#"{"id":"c","start":{"date":"2026-02-31"},"end":{"date":"2026-03-08"}}"#.utf8))
        XCTAssertThrowsError(try invalid.event(in: source, calendar: cal))
    }

    func testAllDayInsertionWritesDateFieldsAndNoAttendees() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        let input = GoogleEventInput(title: "Holiday", start: CalendarFixture.at(0), end: CalendarFixture.at(0, offset: 3),
                                     location: "", allDay: true)
        let error = await app.applyCalendarEdit(.save(input, creationID: UUID(), replacing: nil), sourceID: "home")
        XCTAssertNil(error)
        let posted = await f.transport.requests.last
        let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(posted?.httpBody)) as? [String: Any])
        XCTAssertNil(fields["attendees"])
        XCTAssertEqual(fields["start"] as? [String: String], ["date": "2026-12-16"])
        XCTAssertEqual(fields["end"] as? [String: String], ["date": "2026-12-19"])
        let event = try XCTUnwrap(app.calendarEvents.first { $0.title == "Holiday" })
        XCTAssertTrue(event.isAllDay)
        XCTAssertTrue(app.events(on: CalendarFixture.at(16, offset: 2)).contains(event))
        XCTAssertFalse(app.events(on: CalendarFixture.at(0, offset: 3)).contains(event))
    }

    func testOvernightAndSimultaneousEventsUseSeparateColumnsAndDayBoundaries() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        let night = CalendarEvent(id: "night", title: "Overnight", startDate: CalendarFixture.at(23, 30),
                                  durationMinutes: 120, tone: .plum)
        let events = app.calendarEvents + [night]
        let today = ScheduleLayout(day: CalendarFixture.day, events: events)
        let tomorrow = ScheduleLayout(day: CalendarFixture.at(12, offset: 1), events: events)
        XCTAssertEqual(today.allDay.count, 1)
        XCTAssertEqual(tomorrow.allDay.count, 1)
        XCTAssertEqual(today.blocks.last?.end, 1440)
        XCTAssertEqual(tomorrow.blocks.first?.start, 0)
        XCTAssertEqual(tomorrow.blocks.first?.end, 90)
        XCTAssertEqual(ScheduleLayout.bounds([today, tomorrow]).startHour, 0)
        XCTAssertEqual(ScheduleLayout.bounds([today, tomorrow]).endHour, 24)
        XCTAssertEqual(today.blocks.map(\.lanes), [1, 2, 2, 1, 1])
        let pair = today.blocks.filter { $0.lanes == 2 }
        XCTAssertEqual(Set(pair.map(\.lane)), [0, 1])
    }
}
