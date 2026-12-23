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

    func testUnifiedConnectSyncsCalendarAutomaticallyWithoutScopeEscalation() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        await app.calendarWorker?.value
        // Unified Gmail sign-in automatically syncs primary calendar without a second click
        // and never escalates scopes (`requestAccess == false`) during automatic refresh.
        XCTAssertEqual(f.identity.calendarRequests, [false])
        XCTAssertEqual(app.calendarLink?.selectedIDs, ["home"])
        XCTAssertEqual(app.calendarLink?.sources.map(\.id), ["home", "studio"])
        XCTAssertEqual(app.calendarLink?.writable.map(\.id), ["home"])
        XCTAssertNil(app.connection?.calendarProblem)
        XCTAssertEqual(app.inboxThreads.count, 1)

        // Turning off Calendar keeps it off across background refreshes until explicitly re-enabled.
        app.turnOffCalendar()
        XCTAssertNil(app.calendarLink)
        await app.refreshAndWait()
        XCTAssertEqual(f.identity.calendarRequests, [false])
        XCTAssertNil(app.calendarLink)

        // Explicit reconnect when user had declined Calendar permission reports calendarProblem without breaking Mail.
        f.identity.calendarFailure = .calendarPermission
        app.refreshCalendar(requestAccess: true)
        await app.calendarWorker?.value
        XCTAssertNil(app.calendarLink)
        XCTAssertEqual(app.connection?.calendarProblem, .calendarPermission)
        XCTAssertEqual(app.inboxThreads.count, 1)
        XCTAssertNil(app.connection?.problem)

        // Restoring permission syncs cleanly, and later revoked permission on refresh preserves cached events without escalating.
        f.identity.calendarFailure = nil
        app.refreshCalendar(requestAccess: true)
        await app.calendarWorker?.value
        XCTAssertEqual(app.calendarLink?.selectedIDs, ["home"])
        f.identity.calendarFailure = .calendarPermission
        await app.refreshAndWait()
        XCTAssertEqual(f.identity.calendarRequests, [false, true, true, false])
        XCTAssertEqual(app.calendarEvents.count, 7)
        XCTAssertNil(app.connection?.problem)
        XCTAssertFalse(app.networkLog.contains { $0.detail.contains("Design review") || $0.detail.contains("example.com") })
        XCTAssertEqual(Set(GoogleSession.calendarScopes), Set(["https://www.googleapis.com/auth/calendar.calendarlist.readonly",
                                                               "https://www.googleapis.com/auth/calendar.events"]))
        XCTAssertTrue(GoogleSession.unifiedScopes.contains(GoogleSession.mailScope))
        XCTAssertTrue(GoogleSession.unifiedScopes.contains(GoogleSession.contactsScope))
        XCTAssertTrue(GoogleSession.calendarScopes.allSatisfy { GoogleSession.unifiedScopes.contains($0) })
    }

    func testPaginatedWindowsMultipleCalendarsAndLocalEventIsolation() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        let link = try XCTUnwrap(app.calendarLink)
        XCTAssertTrue(link.covers(CalendarFixture.day))
        let allEvents = await f.transport.requests.filter { $0.url?.path.hasSuffix("/events") == true }
        let first = Array(allEvents.suffix(2))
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
        XCTAssertEqual(Set(fields.keys), ["summary"])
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
        // Build 3 accounts had Gmail scope only; background refresh must neither link Calendar nor upload local events.
        f.identity.calendarFailure = .calendarPermission
        let app = f.store()
        app.restoreAccount()
        await app.syncWorker?.value
        await app.calendarWorker?.value
        XCTAssertEqual(app.drafts.first?.googleOwnerID, f.identity.user.id)
        XCTAssertTrue(app.sentDrafts.isEmpty)
        XCTAssertNil(app.calendarLink)
        f.identity.calendarFailure = nil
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

    func testMinimalPatchPreservesUntitledEventAndForeignTimeZone() async throws {
        actor PatchRecorder: HTTPTransport {
            var stored: Data
            var requests: [URLRequest] = []
            init(_ stored: Data) { self.stored = stored }
            func data(for request: URLRequest) async throws -> Data {
                requests.append(request)
                if let body = request.httpBody,
                   let patch = try JSONSerialization.jsonObject(with: body) as? [String: Any],
                   var current = try JSONSerialization.jsonObject(with: stored) as? [String: Any] {
                    current.merge(patch) { _, new in new }
                    current["etag"] = "\"v10\""
                    stored = try JSONSerialization.data(withJSONObject: current)
                }
                return stored
            }
        }

        let initial: Data = Data(#"""
        {
            "id": "untitled-london",
            "etag": "\"v9\"",
            "status": "confirmed",
            "start": { "dateTime": "2026-12-16T15:00:00Z", "timeZone": "Europe/London" },
            "end": { "dateTime": "2026-12-16T16:00:00Z", "timeZone": "Europe/London" },
            "organizer": { "self": true }
        }
        """#.utf8)
        let recorder = PatchRecorder(initial)
        let client = GoogleCalendarClient(transport: recorder)
        let source = GoogleCalendarSource(id: "home", name: "Personal", role: "owner", primary: true, tone: .sky)
        let decoded = try JSONDecoder().decode(GoogleEvent.self, from: initial)
        let event = try XCTUnwrap(decoded.event(in: source))
        XCTAssertEqual(event.title, "(No title)")
        XCTAssertNil(event.google?.rawSummary)
        XCTAssertEqual(event.google?.originalTimeZone, "Europe/London")

        // Edit ONLY location -> PATCH omits summary, start, and end and sends If-Match.
        let locOnly = GoogleEventInput(title: "", start: event.startDate, end: event.endDate,
                                       location: "Room 4B", allDay: false)
        let afterLoc = try await client.save(locOnly, in: source, creationID: UUID(),
                                             replacing: event.google, token: "tok")
        let lastLoc = await recorder.requests.last
        let locPatch = try XCTUnwrap(lastLoc)
        XCTAssertEqual(locPatch.httpMethod, "PATCH")
        XCTAssertEqual(locPatch.value(forHTTPHeaderField: "If-Match"), "\"v9\"")
        let locBody = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(locPatch.httpBody)) as? [String: Any])
        XCTAssertEqual(Set(locBody.keys), ["location"])
        XCTAssertEqual(locBody["location"] as? String, "Room 4B")
        XCTAssertEqual(afterLoc.title, "(No title)")
        XCTAssertNil(afterLoc.google?.rawSummary)

        // Edit ONLY title -> PATCH sends only summary.
        let rename = GoogleEventInput(title: "London check-in", start: afterLoc.startDate, end: afterLoc.endDate,
                                      location: "Room 4B", allDay: false)
        let afterRename = try await client.save(rename, in: source, creationID: UUID(),
                                                replacing: afterLoc.google, token: "tok")
        let lastRename = await recorder.requests.last
        let renamePatch = try XCTUnwrap(lastRename)
        let renameBody = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(renamePatch.httpBody)) as? [String: Any])
        XCTAssertEqual(Set(renameBody.keys), ["summary"])
        XCTAssertEqual(renameBody["summary"] as? String, "London check-in")
        XCTAssertEqual(afterRename.title, "London check-in")

        // Edit ONLY time -> PATCH preserves original Europe/London timezone.
        let shifted = GoogleEventInput(title: "London check-in",
                                       start: afterRename.startDate.addingTimeInterval(3600),
                                       end: afterRename.endDate.addingTimeInterval(3600),
                                       location: "Room 4B", allDay: false)
        _ = try await client.save(shifted, in: source, creationID: UUID(),
                                  replacing: afterRename.google, token: "tok")
        let lastTime = await recorder.requests.last
        let timePatch = try XCTUnwrap(lastTime)
        let timeBody = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(timePatch.httpBody)) as? [String: Any])
        XCTAssertEqual(Set(timeBody.keys), ["start", "end"])
        XCTAssertEqual((timeBody["start"] as? [String: String])?["timeZone"], "Europe/London")
        XCTAssertEqual((timeBody["end"] as? [String: String])?["timeZone"], "Europe/London")
    }

    func testPartialCalendarFailureIsolatesHealthyCalendars() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        app.refreshCalendar(selecting: ["home", "studio"])
        await app.calendarWorker?.value
        XCTAssertEqual(app.calendarEvents.count, 8)
        let studioPrior = app.calendarEvents.filter { $0.google?.sourceID == "studio" }
        XCTAssertEqual(studioPrior.count, 1)

        await f.transport.calendarFault(.forbiddenSecondary)
        app.refreshCalendar()
        await app.calendarWorker?.value
        XCTAssertEqual(app.connection?.calendarProblem, .calendarForbidden)
        XCTAssertEqual(app.calendarLink?.failedSourceIDs, ["studio"])
        // Healthy primary events AND cached secondary events both remain present.
        XCTAssertEqual(app.calendarEvents.filter { $0.google?.sourceID == "home" }.count, 7)
        XCTAssertEqual(app.calendarEvents.filter { $0.google?.sourceID == "studio" }, studioPrior)
    }

    func testSubMinuteInsertReconciliationDoesNotFalseConflict() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        let id = UUID()
        let start = CalendarFixture.at(18, 0).addingTimeInterval(37)
        let end = CalendarFixture.at(18, 30).addingTimeInterval(37)
        let input = GoogleEventInput(title: "Quick call", start: start, end: end, location: "Phone", allDay: false)
        await f.transport.calendarFault(.lostInsert)
        let firstError = await app.applyCalendarEdit(.save(input, creationID: id, replacing: nil), sourceID: "home")
        XCTAssertNotNil(firstError)
        await f.transport.calendarFault(.clean)
        let retryError = await app.applyCalendarEdit(.save(input, creationID: id, replacing: nil), sourceID: "home")
        XCTAssertNil(retryError)
        XCTAssertTrue(app.calendarEvents.contains { $0.title == "Quick call" })
    }

    func testLocalAllDayEventAndOverlapOption() throws {
        let store = HearthAppStore()
        let start = SampleData.referenceCalendar.startOfDay(for: CalendarFixture.day)
        XCTAssertNil(store.addEvent(title: "Local holiday", startDate: start, durationMinutes: 1440))
        let localAllDay = try XCTUnwrap(store.calendarEvents.first { $0.title == "Local holiday" })
        XCTAssertTrue(localAllDay.isAllDay)
        XCTAssertFalse(localAllDay.blocksTime)

        // A 24-hour timed Google event must remain timed (not all-day).
        let source = GoogleCalendarSource(id: "home", name: "Personal", role: "owner", primary: true, tone: .sky)
        let timed24h = try JSONDecoder().decode(GoogleEvent.self, from: Data(#"""
        {"id":"shift","start":{"dateTime":"2026-12-16T09:00:00Z"},"end":{"dateTime":"2026-12-17T09:00:00Z"}}
        """#.utf8))
        let googleShift = try XCTUnwrap(timed24h.event(in: source, calendar: store.activeCalendar))
        XCTAssertEqual(googleShift.durationMinutes, 1440)
        XCTAssertFalse(googleShift.isAllDay)

        // Local overlap rejects by default and succeeds when explicitly confirmed.
        let busyStart = CalendarFixture.at(9, 0, offset: 14)
        XCTAssertNil(store.addEvent(title: "First", startDate: busyStart, durationMinutes: 60))
        XCTAssertNotNil(store.addEvent(title: "Second", startDate: busyStart, durationMinutes: 30))
        XCTAssertNil(store.addEvent(title: "Second", startDate: busyStart, durationMinutes: 30, allowOverlap: true))
        XCTAssertTrue(store.calendarEvents.contains { $0.title == "Second" })
    }

    func testThreeDayColumnCountAdaptsToAvailableWidth() {
        XCTAssertEqual(ThreeDayView.dayCount(for: .duo, isSplitPartner: false, availableWidth: 610), 5)
        XCTAssertEqual(ThreeDayView.dayCount(for: .duo, isSplitPartner: false, availableWidth: 554), 3)
        XCTAssertEqual(ThreeDayView.dayCount(for: .duo, isSplitPartner: false, availableWidth: 396), 3)
        XCTAssertEqual(ThreeDayView.dayCount(for: .duo, isSplitPartner: true, availableWidth: 610), 3)
        XCTAssertEqual(ThreeDayView.dayCount(for: .compact, isSplitPartner: false, availableWidth: 466), 3)
    }

    func testBackwardCompatibleCalendarLinkAndReferenceDecode() throws {
        let legacyRef = Data(#"""
        {"sourceID":"home","eventID":"abc","etag":"\"v1\"","allDay":false,"free":false,"editable":true,"recurring":false}
        """#.utf8)
        let ref = try JSONDecoder().decode(GoogleEventReference.self, from: legacyRef)
        XCTAssertNil(ref.rawSummary)
        XCTAssertNil(ref.rawLocation)
        XCTAssertNil(ref.originalStart)
        XCTAssertNil(ref.originalEnd)
        XCTAssertNil(ref.originalTimeZone)
        XCTAssertNil(ref.originalStartInstant)
        XCTAssertNil(ref.originalEndInstant)

        let legacyLink = Data(#"""
        {"sources":[],"selectedIDs":[],"window":{"start":0,"duration":3600},"lastSync":0}
        """#.utf8)
        let link = try JSONDecoder().decode(CalendarLink.self, from: legacyLink)
        XCTAssertNil(link.failedSourceIDs)
    }

    func testTimeZoneAwareEventDateAndWindow() throws {
        var tokyo = Calendar(identifier: .gregorian)
        tokyo.timeZone = try XCTUnwrap(TimeZone(identifier: "Asia/Tokyo"))
        var la = Calendar(identifier: .gregorian)
        la.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        let instant = try Date("2026-12-16T02:00:00Z", strategy: .iso8601)
        XCTAssertEqual(GoogleEventDate(instant, allDay: true, calendar: tokyo).date, "2026-12-16")
        XCTAssertEqual(GoogleEventDate(instant, allDay: true, calendar: la).date, "2026-12-15")
        XCTAssertNotEqual(CalendarLink.window(around: instant, calendar: tokyo).start,
                          CalendarLink.window(around: instant, calendar: la).start)
    }

    func testTitleOnlyEditOnSubMinuteEventWithPaddedLocation() async throws {
        actor SubMinuteRecorder: HTTPTransport {
            var stored: Data
            var requests: [URLRequest] = []
            init(_ stored: Data) { self.stored = stored }
            func data(for request: URLRequest) async throws -> Data {
                requests.append(request)
                if let body = request.httpBody,
                   let patch = try JSONSerialization.jsonObject(with: body) as? [String: Any],
                   var current = try JSONSerialization.jsonObject(with: stored) as? [String: Any] {
                    current.merge(patch) { _, new in new }
                    current["etag"] = "\"v3\""
                    stored = try JSONSerialization.data(withJSONObject: current)
                }
                return stored
            }
        }

        let initial = Data(#"""
        {
            "id": "submin",
            "etag": "\"v2\"",
            "status": "confirmed",
            "summary": "Sync",
            "location": " Room 4 ",
            "start": { "dateTime": "2026-12-16T15:00:00Z", "timeZone": "UTC" },
            "end": { "dateTime": "2026-12-16T15:30:20Z", "timeZone": "UTC" },
            "organizer": { "self": true }
        }
        """#.utf8)
        let recorder = SubMinuteRecorder(initial)
        let client = GoogleCalendarClient(transport: recorder)
        let source = GoogleCalendarSource(id: "home", name: "Personal", role: "owner", primary: true, tone: .sky)
        let decoded = try JSONDecoder().decode(GoogleEvent.self, from: initial)
        let event = try XCTUnwrap(decoded.event(in: source))
        XCTAssertEqual(event.google?.rawLocation, " Room 4 ")
        let exactStart = try XCTUnwrap(event.google?.originalStartInstant)
        let exactEnd = try XCTUnwrap(event.google?.originalEndInstant)
        XCTAssertEqual(exactEnd.timeIntervalSince(exactStart), 30 * 60 + 20, accuracy: 0.001)

        // Title-only edit with explicit dirtyFields (and even without) must PATCH only summary.
        let edit = GoogleEventInput(
            title: "Sync renamed",
            start: exactStart,
            end: exactEnd,
            location: " Room 4 ",
            allDay: false,
            dirtyFields: [.summary]
        )
        let updated = try await client.save(edit, in: source, creationID: UUID(),
                                            replacing: event.google, token: "tok")
        let lastReq = await recorder.requests.last
        let patch = try XCTUnwrap(lastReq)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(patch.httpBody)) as? [String: Any])
        XCTAssertEqual(Set(body.keys), ["summary"])
        XCTAssertEqual(body["summary"] as? String, "Sync renamed")
        XCTAssertEqual(updated.google?.rawLocation, " Room 4 ")
        XCTAssertEqual(updated.google?.originalEndInstant, exactEnd)

        // Also verify implicit diff with exact original instants omits start, end, and location.
        let implicitEdit = GoogleEventInput(
            title: "Sync final",
            start: exactStart,
            end: exactEnd,
            location: " Room 4 ",
            allDay: false
        )
        _ = try await client.save(implicitEdit, in: source, creationID: UUID(),
                                  replacing: updated.google, token: "tok")
        let lastImplicit = await recorder.requests.last
        let implicitPatch = try XCTUnwrap(lastImplicit)
        let implicitBody = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(implicitPatch.httpBody)) as? [String: Any])
        XCTAssertEqual(Set(implicitBody.keys), ["summary"])
    }

    func testDuplicateInsertReconciliationTightTolerance() async throws {
        actor DupTransport: HTTPTransport {
            let existing: Data
            init(_ existing: Data) { self.existing = existing }
            func data(for request: URLRequest) async throws -> Data {
                if request.httpMethod == "POST" { throw ConnectionError.duplicateEvent }
                return existing
            }
        }

        let id = UUID()
        let eventID = id.uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let serverEvent = Data(#"""
        {
            "id": "\#(eventID)",
            "etag": "\"v1\"",
            "status": "confirmed",
            "summary": "Standup",
            "location": "",
            "start": { "dateTime": "2026-12-16T18:00:00Z" },
            "end": { "dateTime": "2026-12-16T18:30:00Z" },
            "organizer": { "self": true }
        }
        """#.utf8)
        let client = GoogleCalendarClient(transport: DupTransport(serverEvent))
        let source = GoogleCalendarSource(id: "home", name: "Personal", role: "owner", primary: true, tone: .sky)
        let start = try Date("2026-12-16T18:00:00Z", strategy: .iso8601)
        let end = try Date("2026-12-16T18:30:00Z", strategy: .iso8601)

        // Sub-second rounding (< 2s) reconciles cleanly.
        let subSecond = GoogleEventInput(title: "Standup", start: start, end: end.addingTimeInterval(0.4),
                                         location: "", allDay: false)
        let reconciled = try await client.save(subSecond, in: source, creationID: id, replacing: nil, token: "tok")
        XCTAssertEqual(reconciled.google?.eventID, eventID)

        // Genuinely different duration (+30s) must fail with calendarConflict.
        let differentDuration = GoogleEventInput(title: "Standup", start: start, end: end.addingTimeInterval(30),
                                                 location: "", allDay: false)
        do {
            _ = try await client.save(differentDuration, in: source, creationID: id, replacing: nil, token: "tok")
            XCTFail("Expected calendarConflict for +30s duration mismatch")
        } catch {
            XCTAssertEqual(error as? ConnectionError, .calendarConflict)
        }
    }

    func testLegacyReferenceWithoutOriginalInstantsAvoidsImplicitTimeRewrite() async throws {
        actor LegacyPatchRecorder: HTTPTransport {
            let response: Data
            var requests: [URLRequest] = []
            init(_ response: Data) { self.response = response }
            func data(for request: URLRequest) async throws -> Data {
                requests.append(request)
                return response
            }
        }

        let response = Data(#"""
        {
            "id": "legacy1",
            "etag": "\"v2\"",
            "status": "confirmed",
            "summary": "Renamed",
            "start": { "dateTime": "2026-12-16T15:00:00Z", "timeZone": "Asia/Tokyo" },
            "end": { "dateTime": "2026-12-16T16:00:00Z", "timeZone": "Asia/Tokyo" },
            "organizer": { "self": true }
        }
        """#.utf8)
        let recorder = LegacyPatchRecorder(response)
        let client = GoogleCalendarClient(transport: recorder)
        let source = GoogleCalendarSource(id: "home", name: "Personal", role: "owner", primary: true, tone: .sky)
        let legacyRef = GoogleEventReference(sourceID: "home", eventID: "legacy1", etag: "\"v1\"",
                                             allDay: false, free: false, editable: true,
                                             responseEmail: nil, meeting: nil, recurring: false)
        let start = try Date("2026-12-16T15:00:00Z", strategy: .iso8601)
        let end = try Date("2026-12-16T16:00:00Z", strategy: .iso8601)

        // Implicit edit without originalStart/originalEnd forces refresh (calendarConflict).
        do {
            _ = try await client.save(
                GoogleEventInput(title: "Renamed", start: start, end: end, location: "", allDay: false),
                in: source, creationID: UUID(), replacing: legacyRef, token: "tok"
            )
            XCTFail("Expected calendarConflict for legacy reference without original instants")
        } catch {
            XCTAssertEqual(error as? ConnectionError, .calendarConflict)
        }

        // Explicit summary-only edit succeeds safely without touching start/end.
        _ = try await client.save(
            GoogleEventInput(title: "Renamed", start: start, end: end, location: "", allDay: false, dirtyFields: [.summary]),
            in: source, creationID: UUID(), replacing: legacyRef, token: "tok"
        )
        let lastReq = await recorder.requests.last
        let patch = try XCTUnwrap(lastReq)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(patch.httpBody)) as? [String: Any])
        XCTAssertEqual(Set(body.keys), ["summary"])
    }

    func testGoogleEventDateUsesGregorianRegardlessOfUserCalendar() throws {
        var buddhist = Calendar(identifier: .buddhist)
        buddhist.timeZone = try XCTUnwrap(TimeZone(identifier: "UTC"))
        let wire = GoogleEventDate(date: "2026-12-20", dateTime: nil, timeZone: nil)
        let instant = try XCTUnwrap(wire.instant(calendar: buddhist))
        XCTAssertEqual(GoogleEventDate(instant, allDay: true, calendar: buddhist).date, "2026-12-20")

        // Verify local-time fallback also parses as Gregorian year 2026.
        let localWire = GoogleEventDate(date: nil, dateTime: "2026-12-20T09:30:00", timeZone: "UTC")
        let localInstant = try XCTUnwrap(localWire.instant(calendar: buddhist))
        XCTAssertEqual(GoogleEventDate(localInstant, allDay: true, calendar: buddhist).date, "2026-12-20")
    }

    func testDisconnectPendingBlocksCalendarReadsAndWrites() async throws {
        let f = ConnectionFixture()
        let app = await ready(f)
        let beforeCount = await f.transport.requests.filter { $0.url?.host == "www.googleapis.com" }.count

        app.connection?.disconnectPending = true
        app.refreshCalendar()
        app.refreshCalendar(requestAccess: true)
        XCTAssertNil(app.calendarWorker)
        XCTAssertEqual(app.connection?.calendarProblem, .storage)

        let input = GoogleEventInput(title: "Blocked", start: CalendarFixture.at(18), end: CalendarFixture.at(19),
                                     location: "", allDay: false)
        let error = await app.applyCalendarEdit(.save(input, creationID: UUID(), replacing: nil), sourceID: "home")
        XCTAssertEqual(error, ConnectionError.storage.localizedDescription)
        XCTAssertEqual(app.connection?.calendarProblem, .storage)

        let afterCount = await f.transport.requests.filter { $0.url?.host == "www.googleapis.com" }.count
        XCTAssertEqual(afterCount, beforeCount)
    }

    func testOAuthScopesExcludeOtherContactsAndSharedWritableCalendarAllowsEditAndDelete() async throws {
        // Exact Google OAuth scope set excludes contacts.other.readonly
        XCTAssertFalse(
            GoogleSession.unifiedScopes.contains("https://www.googleapis.com/auth/contacts.other.readonly")
        )
        XCTAssertEqual(
            Set(GoogleSession.unifiedScopes),
            Set([
                "openid",
                "email",
                "profile",
                "https://www.googleapis.com/auth/gmail.modify",
                "https://www.googleapis.com/auth/contacts.readonly",
                "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
                "https://www.googleapis.com/auth/calendar.events"
            ])
        )

        // Shared writable calendar owned by another Google account (role: "writer", primary: false)
        // marks events without external guests as editable even when organizer.self is false.
        let sharedSource = GoogleCalendarSource(
            id: "colleague@example.com",
            name: "Colleague Shared",
            role: "writer",
            primary: false,
            tone: .sage
        )
        XCTAssertTrue(sharedSource.writable)

        let rawJSON = Data("""
        {
          "id": "shared-ev-1",
          "etag": "\\"etag-shared-1\\"",
          "status": "confirmed",
          "summary": "Team Planning",
          "start": { "dateTime": "2026-12-22T15:00:00Z", "timeZone": "UTC" },
          "end": { "dateTime": "2026-12-22T16:00:00Z", "timeZone": "UTC" },
          "organizer": { "email": "colleague@example.com", "self": false }
        }
        """.utf8)
        let decoded = try JSONDecoder().decode(GoogleEvent.self, from: rawJSON)
        let parsed = try XCTUnwrap(decoded.event(in: sharedSource))
        XCTAssertEqual(parsed.google?.editable, true)

        // Read-only shared calendar rejects edits.
        let readOnlySource = GoogleCalendarSource(
            id: "holidays@group.calendar.google.com",
            name: "Holidays",
            role: "reader",
            primary: false,
            tone: .sky
        )
        XCTAssertFalse(readOnlySource.writable)
        let parsedRO = try XCTUnwrap(decoded.event(in: readOnlySource))
        XCTAssertEqual(parsedRO.google?.editable, false)
    }
}
