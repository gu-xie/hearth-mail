import Foundation
import Network
import SwiftUI
import XCTest
@testable import HearthMail

/// Bind only to loopback. All requests, including the Gmail ones, go
/// through the production ephemeral URLSession. No Google or AI account.
private final class MailLoopback {
    private let queue = DispatchQueue(label: "mail-fixture")
    private let listener: NWListener
    private var seen: [String] = []
    private var calendar = CalendarFixture()
    var paths: [String] { queue.sync { seen } }

    init() throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: params)
    }

    func open() async throws -> Int {
        try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    guard let port = self?.listener.port else { return }
                    self?.listener.stateUpdateHandler = nil
                    continuation.resume(returning: Int(port.rawValue))
                case .failed(let error):
                    self?.listener.stateUpdateHandler = nil
                    continuation.resume(throwing: error)
                default: break
                }
            }
            listener.newConnectionHandler = { [weak self] conn in
                guard let self else { return }
                conn.start(queue: self.queue)
                self.read(conn, prior: Data())
            }
            listener.start(queue: queue)
        }
    }

    func close() { listener.cancel() }

    private func read(_ conn: NWConnection, prior: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] chunk, _, done, error in
            guard let self, error == nil, let chunk, prior.count < 96_000 else { conn.cancel(); return }
            let data = prior + chunk
            guard let separator = data.range(of: Data("\r\n\r\n".utf8)) else {
                if !done { self.read(conn, prior: data) }
                return
            }
            let headers = String(decoding: data[..<separator.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
            let length = headers.first { $0.lowercased().hasPrefix("content-length:") }
                .flatMap { Int($0.dropFirst(15).trimmingCharacters(in: .whitespaces)) } ?? 0
            let body = data.suffix(from: separator.upperBound)
            if body.count < length && !done { self.read(conn, prior: data); return }
            let path = headers.first?.split(separator: " ").dropFirst().first?
                .split(separator: "?").first.map(String.init) ?? ""
            self.seen.append(path)
            var status = "200 OK"
            var reply = Data()
            var extra = ""
            switch path {
            case "/gmail/v1/users/me/threads":
                reply = Data(#"{"threads":[{"id":"abc","historyId":"1"}],"nextPageToken":"more"}"#.utf8)
            case "/gmail/v1/users/me/threads/abc":
                reply = FixtureMail.thread(labels: ["INBOX", "UNREAD"])
            case "/gmail/v1/users/me/messages/batchModify":
                if body.isEmpty { status = "400 Bad Request" } else { status = "204 No Content" }
            case "/gmail/v1/users/me/messages/send":
                if let object = try? JSONSerialization.jsonObject(with: Data(body)) as? [String: String],
                   object["raw"]?.isEmpty == false && object["threadId"] == "abc" {
                    reply = Data(#"{"id":"sent","threadId":"abc"}"#.utf8)
                } else { status = "400 Bad Request" }
            case let value where value.hasPrefix("/calendar/v3/"):
                let fields = headers[0].split(separator: " ")
                var request = URLRequest(url: URL(string: "http://127.0.0.1" + fields[1])!)
                request.httpMethod = String(fields[0])
                request.httpBody = Data(body)
                do { reply = try self.calendar.data(for: request) }
                catch { status = "400 Bad Request" }
            case "/v1/systemone":
                reply = FixtureMail.decision
            case "/v1/chat/completions":
                reply = FixtureMail.suggestion
            case "/redirect":
                status = "307 Temporary Redirect"
                extra = "Location: /forbidden\r\n"
            case "/rate":
                status = "429 Too Many Requests"
            default: status = "404 Not Found"
            }
            let head = "HTTP/1.1 \(status)\r\nConnection: close\r\nContent-Type: application/json\r\n\(extra)Content-Length: \(reply.count)\r\n\r\n"
            conn.send(content: Data(head.utf8) + reply, completion: .contentProcessed { _ in conn.cancel() })
        }
    }
}

private struct LocalWire: HTTPTransport {
    let port: Int
    func data(for request: URLRequest) async throws -> Data {
        guard let target = request.url,
              var parts = URLComponents(url: target, resolvingAgainstBaseURL: false),
              ["gmail.googleapis.com", "127.0.0.1", "www.googleapis.com"].contains(parts.host ?? "") else { throw ConnectionError.invalidEndpoint }
        parts.scheme = "http"
        parts.host = "127.0.0.1"
        parts.port = port
        var local = request
        local.url = parts.url
        return try await PrivateHTTP.shared.data(for: local)
    }
}

@MainActor
final class MailLoopbackTests: XCTestCase {
    func testFullTransportFromSignInToSyncModelDraftAndUndo() async throws {
        let server = try MailLoopback()
        let port = try await server.open()
        defer { server.close() }
        let fixture = ConnectionFixture()
        let app = fixture.store()
        app.services.transport = LocalWire(port: port)
        await app.connectGoogle()
        let url = "http://127.0.0.1:\(port)"
        for (role, provider) in [(ModelRole.decision, ModelProvider.systemOne), (.drafting, .chat)] {
            var profile = ConnectionFixture.model(provider)
            profile.baseURL = url
            try app.configure(role, profile: profile, key: "")
        }
        app.finishSetup()
        await app.syncWorker?.value
        await app.decisionWorker?.value
        XCTAssertNil(app.connection?.problem)
        XCTAssertNil(app.connection?.modelProblem)
        XCTAssertTrue(app.connection?.hasMore == true)
        XCTAssertEqual(app.inboxThreads.first?.category, .shipping)
        app.toggleStar(threadId: "abc")
        app.markRead(threadId: "abc", isRead: true)
        app.archive(threadIds: ["abc"])
        app.performToastUndo()
        await app.syncWorker?.value
        XCTAssertEqual(app.connection?.pending, [])
        XCTAssertEqual(app.inboxThreads.count, 1)
        let suggestion = try await app.modelRewrite(.friendlier, text: "Meet at ten.", selection: nil)
        XCTAssertEqual(suggestion.proposedText, "See you at ten.")
        XCTAssertTrue(app.drafts.isEmpty)
        XCTAssertTrue(app.sentDrafts.isEmpty)
        XCTAssertEqual(server.paths.filter { $0.hasSuffix("/batchModify") }.count, 4)
        for (suffix, failure) in [("/redirect", ConnectionError.unavailable), ("/rate", .limited)] {
            var request = URLRequest(url: URL(string: url + suffix)!)
            request.httpMethod = "POST"
            request.httpBody = Data("fixture".utf8)
            do {
                _ = try await PrivateHTTP.shared.data(for: request)
                XCTFail("Expected error")
            } catch { XCTAssertEqual(error as? ConnectionError, failure) }
        }
        XCTAssertFalse(server.paths.contains("/forbidden"))
    }

    func testManualSendAndCalendarOverRealLoopbackHTTP() async throws {
        let server = try MailLoopback()
        let port = try await server.open()
        defer { server.close() }
        let fixture = ConnectionFixture()
        let app = fixture.store()
        app.services.transport = LocalWire(port: port)
        await app.connectGoogle()
        app.finishSetup()
        await app.syncWorker?.value
        app.startReply(to: "abc")
        guard case .compose(var letter) = app.presentedSheet else { return XCTFail() }
        letter.plainBody = "Thank you."
        let task = try XCTUnwrap(app.beginGmailSend(XCTUnwrap(UserInitiatedSend(draft: letter, userConfirmedSend: true))))
        let delivery = await task.value
        XCTAssertEqual(delivery, .sent)
        XCTAssertEqual(server.paths.filter { $0.hasSuffix("/messages/send") }.count, 1)
        app.selectedDate = CalendarFixture.day
        app.refreshCalendar(requestAccess: true)
        await app.calendarWorker?.value
        XCTAssertNil(app.connection?.calendarProblem)
        XCTAssertEqual(app.calendarEvents.count, 7)
        let input = GoogleEventInput(title: "Review", start: CalendarFixture.at(18), end: CalendarFixture.at(19),
                                     location: "Gallery", allDay: false)
        let error = await app.applyCalendarEdit(.save(input, creationID: UUID(), replacing: nil), sourceID: "home")
        XCTAssertNil(error)
        let created = try XCTUnwrap(app.calendarEvents.first { $0.title == "Review" })
        await app.refreshAndWait()
        XCTAssertEqual(app.calendarEvents.count, 8)
        let removal = await app.applyCalendarEdit(.delete(created), sourceID: "home")
        XCTAssertNil(removal)
        await app.refreshAndWait()
        XCTAssertEqual(app.calendarEvents.count, 7)
    }

    func testConnectedNativeScreens() async throws {
        let f = ConnectionFixture()
        let store = f.store()
        await store.connectGoogle()
        try await capture(InboxSetup(finish: {}), store, "connected-choices")
        try await capture(NavigationStack { ModelEditor(role: .decision) }, store, "connected-model")
        store.finishSetup()
        await store.syncWorker?.value
        try await capture(RootNavigationView(), store, "connected-inbox")
        try await capture(ConversationView(threadId: "abc"), store, "connected-reader")
        try await capture(SettingsView(), store, "connected-settings")
        store.startReply(to: "abc")
        guard case .compose(var letter) = store.presentedSheet else { return XCTFail() }
        store.presentedSheet = nil
        letter.plainBody = "Hi Maya,\n\nThanks for the receipt. I’ll see you at ten.\n\nAlex"
        try await capture(ComposeView(draft: letter), store, "connected-compose")
        store.services.sendTick = { try await Task.sleep(for: .seconds(1)) }
        var sending: Task<GmailSendResult, Never>?
        try await capture(RootNavigationView(), store, "connected-undo") {
            let intent = try XCTUnwrap(UserInitiatedSend(draft: letter, userConfirmedSend: true))
            sending = try XCTUnwrap(store.beginGmailSend(intent))
        }
        XCTAssertEqual(store.delivery?.draftID, letter.id)
        store.cancelGmailSend()
        let result = await sending?.value
        XCTAssertEqual(result, .cancelled)
        try await capture(CalendarSyncSheet(), store, "connected-opt-in")
        store.selectedDate = CalendarFixture.day
        store.refreshCalendar(requestAccess: true)
        await store.calendarWorker?.value
        XCTAssertEqual(store.calendarEvents.count, 7)
        try await capture(CalendarSyncSheet(), store, "connected-sources")
        store.activeTab = .calendar
        for mode in CalendarViewMode.allCases {
            store.calendarMode = mode
            try await capture(RootNavigationView(), store, "connected-" + mode.rawValue)
        }
        let meeting = try XCTUnwrap(store.calendarEvents.first { $0.google?.eventID == "meeting" })
        try await capture(EventDetailSheet(eventId: meeting.id), store, "connected-invitation")
        try await capture(NewEventSheet(prefillTitle: "Design walk", prefillDate: CalendarFixture.at(12)), store, "connected-event")
    }

    /// Use the same view graph as the app, injecting only the synthetic
    /// services. No sign-in override, test URL, or fixture account in Release.
    private func capture<V: View>(_ view: V, _ store: HearthAppStore, _ name: String,
                                  activate: (() throws -> Void)? = nil) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let root = UIHostingController(rootView: view.environmentObject(store).applyHearthTheme())
        window.rootViewController = root
        window.isHidden = false
        defer { window.isHidden = true }
        root.view.layoutIfNeeded()
        await Task.yield()
        if let activate {
            try await Task.sleep(for: .milliseconds(150))
            try activate()
            try await Task.sleep(for: .milliseconds(200))
        }
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
