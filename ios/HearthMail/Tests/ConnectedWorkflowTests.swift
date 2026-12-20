import SwiftUI
import XCTest
@testable import HearthMail

/// Exercise the same root and sheets with a fictional account across both
/// workflows. The optional recording pace affects only this hosted test.
@MainActor
final class ConnectedWorkflowTests: XCTestCase {
    func testConnectedWorkflow() async throws {
        let recording = ProcessInfo.processInfo.environment["HEARTH_IOS_RECORD_PREVIEW"] == "1"
        let fixture = ConnectionFixture()
        let store = await fixture.ready()
        if recording { store.services.sendTick = { try await Task.sleep(for: .seconds(1)) } }
        store.selectedDate = CalendarFixture.day
        store.calendarMode = .agenda
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: RootNavigationView().environmentObject(store).applyHearthTheme())
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }

        func show(_ milliseconds: Int) async throws {
            host.view.layoutIfNeeded()
            if recording { try await Task.sleep(for: .milliseconds(milliseconds)) }
            else { await Task.yield() }
        }

        try await show(1200)
        store.startNewDraft()
        guard case .compose(var draft) = store.presentedSheet else { return XCTFail("Composer unavailable") }
        draft.to = "maya@example.com"
        draft.subject = "Saturday at the lake"
        draft.plainBody = "Hi Maya,\n\nSaturday works for me. I’ll bring the trail map. Shall we meet at ten?\n\nAlex"
        draft.htmlBody = "<p>Hi Maya,</p><p>Saturday works for me. I’ll bring the trail map. Shall we meet at <strong>ten</strong>?</p><p>Alex</p>"
        store.presentedSheet = .compose(draft)
        try await show(2200)
        let intent = try XCTUnwrap(UserInitiatedSend(draft: draft, userConfirmedSend: true))
        let cancel = try XCTUnwrap(store.beginGmailSend(intent))
        XCTAssertNil(store.presentedSheet)
        let attempt = try XCTUnwrap(store.delivery?.id)
        if recording { try await show(2050) }
        store.undoGmailSend(attempt: attempt)
        guard case .compose(let restored) = store.presentedSheet else { return XCTFail("Undo should reopen the editor") }
        XCTAssertEqual(restored.id, draft.id)
        XCTAssertEqual(restored.htmlBody, draft.htmlBody)
        let cancelled = await cancel.value
        XCTAssertEqual(cancelled, .cancelled)
        XCTAssertEqual(store.drafts.first?.plainBody, draft.plainBody)
        XCTAssertTrue(store.sentDrafts.isEmpty)
        try await show(1650)

        let confirmed = try XCTUnwrap(store.beginGmailSend(intent))
        XCTAssertNil(store.presentedSheet)
        // Keep navigating while the Undo window is active. A receipt must not
        // move the reader or take the user out of their chosen workspace.
        if recording { try await show(1250) }
        let wide = store.activeLayoutMode == .duo
        withAnimation(.easeInOut(duration: 0.22)) {
            if wide { store.selectPrimaryTab(.split) }
            else { store.selectNextAvailableThread() }
        }
        let selectedThread = store.selectedThreadId
        XCTAssertNotNil(selectedThread)
        let result = await confirmed.value
        XCTAssertEqual(result, .sent)
        XCTAssertEqual(store.activeTab, wide ? .split : .inbox)
        XCTAssertEqual(store.selectedThreadId, selectedThread)
        XCTAssertEqual(store.sentDrafts.first?.to, draft.to)
        XCTAssertTrue(store.drafts.isEmpty)
        XCTAssertNil(store.presentedSheet)
        try await show(1650)
        if !wide {
            store.selectedThreadId = nil
            try await show(700)
        }
        withAnimation(.easeInOut(duration: 0.24)) { store.selectPrimaryTab(.calendar) }
        try await show(850)

        if recording {
            let picker = UIHostingController(rootView: CalendarSyncSheet().environmentObject(store).applyHearthTheme())
            host.present(picker, animated: true)
            try await show(1950)
        }
        store.refreshCalendar(requestAccess: true)
        await store.calendarWorker?.value
        XCTAssertEqual(store.calendarLink?.selectedIDs, ["home"])
        if recording {
            try await show(1700)
            host.dismiss(animated: true)
        }
        try await show(1900)

        let invite = try XCTUnwrap(store.calendarEvents.first { $0.invitationStatus == .pending })
        store.presentedSheet = .eventDetail(eventId: invite.id)
        try await show(2250)
        store.presentedSheet = nil
        try await show(700)
        withAnimation(.easeInOut(duration: 0.18)) { store.calendarMode = .timeline }
        try await show(1750)
        withAnimation(.easeInOut(duration: 0.18)) { store.calendarMode = .threeDays }
        try await show(1900)
        let start = CalendarFixture.at(12)
        let title = "Pick up the trail map"
        store.presentedSheet = .newEvent(prefillTitle: title, prefillDate: start)
        try await show(2100)
        let event = GoogleEventInput(title: title, start: start, end: CalendarFixture.at(12, 30), location: "", allDay: false)
        let error = await store.applyCalendarEdit(.save(event, creationID: UUID(), replacing: nil), sourceID: "home")
        XCTAssertNil(error)
        store.presentedSheet = nil
        try await show(2300)

        await store.refreshAndWait()
        XCTAssertTrue(store.events(on: start).contains { $0.title == title })
        let writes = await fixture.transport.requests.filter { $0.httpMethod != "GET" }
        XCTAssertEqual(writes.compactMap { $0.url?.lastPathComponent }, ["send", "events"])
        XCTAssertTrue(store.connection?.pending.isEmpty == true)
    }
}
