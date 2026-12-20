import Foundation
import XCTest
@testable import HearthMail

@MainActor
final class MeetingLinkTests: XCTestCase {
    func testParsesZoomMeetAndTeamsURLs() {
        let validCases: [(String, MeetingProvider, String)] = [
            ("https://meet.google.com/abc-defg-hij", .googleMeet, "Join Meet"),
            ("https://meet.google.com/lookup/team-standup", .googleMeet, "Join Meet"),
            ("https://zoom.us/j/81234567890", .zoom, "Join Zoom"),
            ("https://us02web.zoom.us/j/81234567890?pwd=secretToken123", .zoom, "Join Zoom"),
            ("https://acme.zoom.us/my/alexroom", .zoom, "Join Zoom"),
            ("https://company.zoom.com/w/987654321", .zoom, "Join Zoom"),
            ("https://agency.zoomgov.com/j/1122334455", .zoom, "Join Zoom"),
            ("https://zoom.us/wc/join/81234567890", .zoom, "Join Zoom"),
            ("https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%22Tid%22%3a%22123%22%7d", .teams, "Join Teams"),
            ("https://teams.microsoft.com/meet/212345678901?p=xyz", .teams, "Join Teams"),
            ("https://teams.live.com/meet/931234567890", .teams, "Join Teams"),
            ("https://gov.teams.microsoft.us/l/meetup-join/19%3aabc/0", .teams, "Join Teams"),
        ]

        for (raw, expectedProvider, expectedTitle) in validCases {
            let link = MeetingLink.from(string: raw)
            XCTAssertNotNil(link, "Expected valid meeting link for \(raw)")
            XCTAssertEqual(link?.provider, expectedProvider, raw)
            XCTAssertEqual(link?.provider.joinButtonTitle, expectedTitle, raw)
            XCTAssertEqual(link?.url.absoluteString, raw)
        }
    }

    func testRejectsInsecureSpoofedAndNonMeetingURLs() {
        let invalidCases = [
            "http://meet.google.com/abc-defg-hij",
            "http://us02web.zoom.us/j/81234567890",
            "zoommtg://zoom.us/join?confno=81234567890",
            "msteams://teams.microsoft.com/l/meetup-join/abc",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https://meet.google.com@evil.example.com/abc-defg-hij",
            "https://user:pass@meet.google.com/abc-defg-hij",
            "https://meet.google.com:8443/abc-defg-hij",
            "https://meet.google.com./abc-defg-hij",
            "https://meet.google.com/",
            "https://meet.google.com/landing",
            "https://meet.google.com.evil.com/abc-defg-hij",
            "https://zoom.us/support",
            "https://zoom.us/pricing",
            "https://us02web.zoom.us/u/kc12345",
            "https://zoom.us.evil.com/j/81234567890",
            "https://notzoom.us/j/81234567890",
            "https://teams.microsoft.com/downloads",
            "https://teams.microsoft.com/meetingOptions/123",
            "https://teams.microsoft.com.evil.com/meet/123",
            "https://example.com/meeting/123",
            "https://us02web.zoom.us/j/12345\nEvil",
        ]

        for raw in invalidCases {
            XCTAssertNil(MeetingLink.from(string: raw), "Expected rejection for \(raw)")
        }
    }

    func testExtractsFromHTMLAndBoilerplateDescriptions() {
        let zoomHTML = """
        <p>Find your local number: <a href="https://us02web.zoom.us/u/kc12345">Dial in</a></p>
        <p>Join Zoom Meeting: <a href="https://us06web.zoom.us/j/89912345678?pwd=abc123&amp;from=addon">Click here</a></p>
        """
        let zoom = MeetingLink.extract(from: zoomHTML)
        XCTAssertEqual(zoom?.provider, .zoom)
        XCTAssertEqual(zoom?.url.absoluteString, "https://us06web.zoom.us/j/89912345678?pwd=abc123&from=addon")

        let teamsHTML = """
        <div>Need help? <a href="https://teams.microsoft.com/downloads">Download Teams</a></div>
        <div><a href="https://teams.microsoft.com/meetingOptions/opt123">Meeting options</a></div>
        <div><a href="https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz%40thread.v2/0?context=%7b%22Tid%22%3a%221%22%7d&amp;anon=true">Join the meeting now</a></div>
        """
        let teams = MeetingLink.extract(from: teamsHTML)
        XCTAssertEqual(teams?.provider, .teams)
        XCTAssertEqual(
            teams?.url.absoluteString,
            "https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz%40thread.v2/0?context=%7b%22Tid%22%3a%221%22%7d&anon=true"
        )

        let punctuated = "Please join at (https://meet.google.com/xyz-uvwx-rst)."
        let meet = MeetingLink.extract(from: punctuated)
        XCTAssertEqual(meet?.provider, .googleMeet)
        XCTAssertEqual(meet?.url.absoluteString, "https://meet.google.com/xyz-uvwx-rst")
    }

    func testGoogleEventExtractionPrecedenceAndRawLocationPreservation() throws {
        let source = GoogleCalendarSource(id: "home", name: "Work", role: "owner", primary: true, tone: .sky)

        // 1. conferenceData video entryPoint takes priority over phone entryPoint and description links.
        let zoomConferenceJSON = Data(#"""
        {
            "id": "ev-zoom-conf",
            "etag": "\"v1\"",
            "status": "confirmed",
            "summary": "Quarterly Sync",
            "location": "https://us02web.zoom.us/j/81122334455?pwd=fromLocation",
            "description": "Backup: https://meet.google.com/aaa-bbbb-ccc",
            "start": { "dateTime": "2026-12-16T15:00:00Z" },
            "end": { "dateTime": "2026-12-16T15:45:00Z" },
            "organizer": { "self": true },
            "conferenceData": {
                "entryPoints": [
                    { "entryPointType": "phone", "uri": "tel:+15551234567" },
                    { "entryPointType": "video", "uri": "https://us04web.zoom.us/j/89988776655?pwd=fromConf" }
                ]
            }
        }
        """#.utf8)
        let zoomEvent = try XCTUnwrap(try JSONDecoder().decode(GoogleEvent.self, from: zoomConferenceJSON).event(in: source))
        XCTAssertEqual(zoomEvent.resolvedMeetingLink?.provider, .zoom)
        XCTAssertEqual(zoomEvent.resolvedMeetingLink?.url.absoluteString, "https://us04web.zoom.us/j/89988776655?pwd=fromConf")
        XCTAssertEqual(zoomEvent.google?.meeting?.absoluteString, "https://us04web.zoom.us/j/89988776655?pwd=fromConf")
        // Raw location stays untouched for safe Google PATCH updates, while displayLocation strips the redundant URL.
        XCTAssertEqual(zoomEvent.location, "https://us02web.zoom.us/j/81122334455?pwd=fromLocation")
        XCTAssertEqual(zoomEvent.google?.rawLocation, "https://us02web.zoom.us/j/81122334455?pwd=fromLocation")
        XCTAssertNil(zoomEvent.displayLocation)

        // 2. Teams link in description with redundant "Microsoft Teams Meeting" location.
        let teamsDescJSON = Data(#"""
        {
            "id": "ev-teams-desc",
            "etag": "\"v1\"",
            "status": "confirmed",
            "summary": "Partner Call",
            "location": "Microsoft Teams Meeting",
            "description": "Join on your computer: <a href=\"https://teams.microsoft.com/meet/212345678901?p=token\">Click here</a>",
            "start": { "dateTime": "2026-12-16T16:00:00Z" },
            "end": { "dateTime": "2026-12-16T16:30:00Z" },
            "organizer": { "self": true }
        }
        """#.utf8)
        let teamsEvent = try XCTUnwrap(try JSONDecoder().decode(GoogleEvent.self, from: teamsDescJSON).event(in: source))
        XCTAssertEqual(teamsEvent.resolvedMeetingLink?.provider, .teams)
        XCTAssertEqual(teamsEvent.resolvedMeetingLink?.url.absoluteString, "https://teams.microsoft.com/meet/212345678901?p=token")
        XCTAssertNil(teamsEvent.displayLocation)

        // 3. Hybrid physical room + Zoom URL keeps the room name cleanly.
        let hybridJSON = Data(#"""
        {
            "id": "ev-hybrid",
            "etag": "\"v1\"",
            "status": "confirmed",
            "summary": "Design Crit",
            "location": "Room 4B · https://us02web.zoom.us/j/81122334455",
            "start": { "dateTime": "2026-12-16T17:00:00Z" },
            "end": { "dateTime": "2026-12-16T17:30:00Z" },
            "organizer": { "self": true }
        }
        """#.utf8)
        let hybridEvent = try XCTUnwrap(try JSONDecoder().decode(GoogleEvent.self, from: hybridJSON).event(in: source))
        XCTAssertEqual(hybridEvent.resolvedMeetingLink?.provider, .zoom)
        XCTAssertEqual(hybridEvent.displayLocation, "Room 4B")
    }

    func testLocationCleanupAndNonVideoPreservation() {
        XCTAssertNil(MeetingLink.cleanedLocation(from: "https://us02web.zoom.us/j/81234567890?pwd=abc", matching: .zoom))
        XCTAssertEqual(MeetingLink.cleanedLocation(from: "Conference Room A (https://meet.google.com/abc-defg-hij)", matching: .googleMeet), "Conference Room A")
        XCTAssertEqual(MeetingLink.cleanedLocation(from: "https://us02web.zoom.us/j/81234567890 - Studio North", matching: .zoom), "Studio North")
        XCTAssertNil(MeetingLink.cleanedLocation(from: "Zoom Meeting", matching: .zoom))
        XCTAssertNil(MeetingLink.cleanedLocation(from: "Google Meet", matching: .googleMeet))
        XCTAssertNil(MeetingLink.cleanedLocation(from: "Microsoft Teams Meeting", matching: .teams))
        XCTAssertEqual(MeetingLink.cleanedLocation(from: "Cedar Roasters", matching: .zoom), "Cedar Roasters")

        // Non-video event keeps plain text location untouched even if it says "Zoom".
        let plain = CalendarEvent(
            id: "plain",
            title: "Camera lens pickup",
            startDate: SampleData.referenceToday,
            durationMinutes: 30,
            location: "Zoom",
            tone: .sky
        )
        XCTAssertNil(plain.resolvedMeetingLink)
        XCTAssertEqual(plain.displayLocation, "Zoom")
    }

    func testLocalEventLocationLinkAndLegacySnapshotCompatibility() throws {
        let store = HearthAppStore()
        let start = SampleData.makeDate(year: 2026, month: 12, day: 20, hour: 10, minute: 0)
        XCTAssertNil(store.addEvent(
            title: "Client Demo",
            startDate: start,
            durationMinutes: 45,
            location: "https://us02web.zoom.us/j/87766554433"
        ))
        let created = try XCTUnwrap(store.calendarEvents.first { $0.title == "Client Demo" })
        XCTAssertEqual(created.resolvedMeetingLink?.provider, .zoom)
        XCTAssertEqual(created.resolvedMeetingLink?.url.absoluteString, "https://us02web.zoom.us/j/87766554433")
        XCTAssertNil(created.displayLocation)

        // Legacy CalendarEvent decoded without `meetingLink` still resolves legacy `google.meeting`.
        let legacyJSON = Data(#"""
        {
            "id": "legacy-evt",
            "title": "Legacy Meet",
            "startDate": 0,
            "durationMinutes": 30,
            "location": "Studio North",
            "calendarName": "Personal",
            "reminderLabel": "Managed in Google Calendar",
            "invitationStatus": "none",
            "tone": "sky",
            "google": {
                "sourceID": "home",
                "eventID": "ev1",
                "allDay": false,
                "free": false,
                "editable": false,
                "meeting": "https://meet.google.com/abc-defg-hij",
                "recurring": false
            }
        }
        """#.utf8)
        let legacyEvent = try JSONDecoder().decode(CalendarEvent.self, from: legacyJSON)
        XCTAssertNil(legacyEvent.meetingLink)
        XCTAssertEqual(legacyEvent.resolvedMeetingLink?.provider, .googleMeet)
        XCTAssertEqual(legacyEvent.resolvedMeetingLink?.url.absoluteString, "https://meet.google.com/abc-defg-hij")
        XCTAssertEqual(legacyEvent.displayLocation, "Studio North")
    }

    func testMeetingLinksNeverLeakToNetworkLog() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        await app.calendarWorker?.value
        XCTAssertFalse(app.networkLog.contains {
            $0.detail.contains("meet.google.com") ||
            $0.detail.contains("zoom.us") ||
            $0.detail.contains("teams.microsoft.com") ||
            $0.detail.contains("abc-defg-hij")
        })
    }
}
