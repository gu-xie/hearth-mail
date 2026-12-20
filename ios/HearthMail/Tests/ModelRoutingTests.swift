import Foundation
import XCTest
@testable import HearthMail

@MainActor
final class ModelRoutingTests: XCTestCase {
    func testKeychainRolesUpdateAndRemoval() throws {
        let vault = KeychainModels(service: "com.hearthmail.ios.test.\(UUID().uuidString)")
        defer { for role in ModelRole.allCases { try? vault.store(nil, for: role) } }
        let first = ConnectionFixture.model(.jev)
        let second = ConnectionFixture.model(.chat)
        try vault.store(ModelCredential(owner: "example", profile: first, key: "fictional"), for: .decision)
        try vault.store(ModelCredential(owner: "example", profile: second, key: "sample"), for: .drafting)
        XCTAssertEqual(try vault.load(.decision)?.profile, first)
        XCTAssertEqual(try vault.load(.drafting)?.profile, second)
        try vault.store(ModelCredential(owner: "example", profile: first, key: "replacement"), for: .decision)
        XCTAssertEqual(try vault.load(.decision)?.key, "replacement")
        try vault.store(nil, for: .decision)
        XCTAssertNil(try vault.load(.decision))
        XCTAssertEqual(try vault.load(.drafting)?.key, "sample")
    }

    func testEndpointValidationAndRoleIsolation() throws {
        var config = ConnectionFixture.model(.chat)
        let allowed = ["https://example.com", "https://example.com/v1/", "https://example.com/v1/chat/completions"]
        for base in allowed {
            config.baseURL = base
            XCTAssertEqual(try config.endpoint(for: .decision, key: "demo").absoluteString,
                           "https://example.com/v1/chat/completions")
        }
        for invalid in ["http://example.com", "http://192.168.1.10.example.com", "http://127.0.0.1@other.example.com",
                        "https://example.com?query=x", "ftp://example.com", "https://example.com#test",
                        "https://user@example.com", "https://example.com/../foo", "http://192.168.20.999",
                        "https://example.com\n", "file:///var/tmp", "https://example.com/%2e%2e/"] {
            config.baseURL = invalid
            XCTAssertThrowsError(try config.endpoint(for: .drafting, key: ""), "\(invalid)")
        }
        config.baseURL = "http://192.168.1.10:11434"
        XCTAssertThrowsError(try config.endpoint(for: .drafting, key: "example"))
        XCTAssertEqual(try config.endpoint(for: .drafting, key: "").path, "/v1/chat/completions")
        XCTAssertThrowsError(try ConnectionFixture.model(.jev).endpoint(for: .drafting, key: "demo"))
        XCTAssertThrowsError(try ConnectionFixture.model(.jev).endpoint(for: .decision, key: ""))
    }

    func testExplicitConsentFirstSyncSeparateServicesAndNoRepeatedCharges() async throws {
        let f = ConnectionFixture()
        let app = f.store()
        await app.connectGoogle()
        var config = ConnectionFixture.model(.jev)
        config.consent = false
        XCTAssertThrowsError(try app.configure(.decision, profile: config, key: "fictional"))
        config.consent = true
        try app.configure(.decision, profile: config, key: "fictional")
        try app.configure(.drafting, profile: ConnectionFixture.model(.chat), key: "draft-test")
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        await app.decisionWorker?.value
        XCTAssertEqual(app.inboxThreads.first?.category, .shipping)
        let proposal = try await app.modelRewrite(.shorten, text: "Private prefix. Join us at ten please.",
                                                  selection: NSRange(location: 16, length: 22))
        XCTAssertEqual(proposal.originalText, "Join us at ten please.")
        XCTAssertEqual(proposal.proposedText, "See you at ten.")
        let requests = await f.transport.requests
        let sort = try XCTUnwrap(requests.first { $0.url?.path.hasSuffix("/systemone") == true })
        let rewrite = try XCTUnwrap(requests.first { $0.url?.path.hasSuffix("/chat/completions") == true })
        let modelText = String(decoding: try XCTUnwrap(sort.httpBody), as: UTF8.self)
        XCTAssertTrue(modelText.contains("Your order receipt"))
        for privateField in ["example.com", "ATTACHMENT", "previous", "Already filed", "Invisible draft", "fictional-subject"] {
            XCTAssertFalse(modelText.contains(privateField))
        }
        let prompt = String(decoding: try XCTUnwrap(rewrite.httpBody), as: UTF8.self)
        XCTAssertTrue(prompt.contains("Join us at ten please."))
        XCTAssertFalse(prompt.contains("Private prefix"))
        XCTAssertFalse(prompt.contains("Your order"))
        XCTAssertEqual(sort.value(forHTTPHeaderField: "Authorization"), "Bearer fictional")
        XCTAssertEqual(rewrite.value(forHTTPHeaderField: "Authorization"), "Bearer draft-test")
        let log = try JSONEncoder().encode(app.networkLog)
        let text = String(decoding: log, as: UTF8.self)
        XCTAssertFalse(text.contains("Private prefix"))
        XCTAssertFalse(text.contains("Your order"))
        XCTAssertFalse(text.contains("draft-test"))
        let relaunched = f.store()
        relaunched.restoreAccount()
        await relaunched.syncWorker?.value
        await relaunched.decisionWorker?.value
        let count = await f.transport.requests.filter { $0.url?.host == "api.typesafe.ai" }.count
        XCTAssertEqual(count, 1)
        XCTAssertEqual(relaunched.profile(.drafting).provider, .chat)
        var changed = relaunched.profile(.drafting)
        changed.baseURL = "https://other.example.com"
        XCTAssertEqual(try relaunched.savedKey(.drafting, for: changed), "")
        XCTAssertTrue(relaunched.disconnectGoogle())
        XCTAssertTrue(f.storage.items.isEmpty)
    }

    func testChangingProvidersDoesNotSendExistingContentWithoutSeparateConsent() async throws {
        let f = ConnectionFixture()
        let store = await f.ready()
        try store.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
        await store.refreshAndWait()
        await store.decisionWorker?.value
        let heldTargets = store.unclassifiedTargetsForCurrentModel
        XCTAssertEqual(heldTargets, [PendingModelConsentTarget(threadID: "abc", messageID: "current")])
        let old = store.profile(.decision).revision
        try store.configure(.decision, profile: ConnectionFixture.model(.systemOne), key: "")
        store.classifyDownloaded(Set(heldTargets), profileID: old)
        let requests = await f.transport.requests
        let googleHosts: Set<String> = ["gmail.googleapis.com", "www.googleapis.com", "people.googleapis.com"]
        XCTAssertTrue(requests.allSatisfy { googleHosts.contains($0.url?.host ?? "") })
        store.classifyDownloaded(Set(heldTargets), profileID: store.profile(.decision).revision)
        await store.decisionWorker?.value
        XCTAssertEqual(store.inboxThreads.first?.category, .shipping)
        XCTAssertTrue(store.unclassifiedForCurrentModel.isEmpty)
    }

    func testInterruptedConfigurationCannotAuthorizeOldMailForADifferentModel() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        let oldSnapshot = f.storage.mailbox
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
        // Simulate a crash after saving a new Keychain item but before the cache write.
        f.storage.mailbox = oldSnapshot
        let restarted = f.store()
        restarted.restoreAccount()
        await restarted.syncWorker?.value
        await restarted.decisionWorker?.value
        let requests = await f.transport.requests
        let googleHosts: Set<String> = ["gmail.googleapis.com", "www.googleapis.com", "people.googleapis.com"]
        XCTAssertTrue(requests.allSatisfy { googleHosts.contains($0.url?.host ?? "") })
        XCTAssertEqual(restarted.unclassifiedForCurrentModel, ["abc"])
        await f.transport.replyArrived()
        await restarted.refreshAndWait()
        await restarted.decisionWorker?.value
        let later = await f.transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertEqual(later.count, 1)
        let requestText = String(decoding: try XCTUnwrap(later.first?.httpBody), as: UTF8.self)
        XCTAssertTrue(requestText.contains("Another delivery"))
        XCTAssertFalse(requestText.contains("Your order total"))
    }

    func testLateDecisionCannotOverrideManualLabelOrRevokedConsent() async throws {
        for revoke in [true, false] {
            let f = ConnectionFixture()
            let app = f.store()
            await app.connectGoogle()
            try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
            await f.transport.pause("/systemone")
            app.finishSetup()
            await f.transport.waitForPause()
            let worker = app.decisionWorker
            if revoke { try app.configure(.decision, profile: ModelProfile(provider: .off), key: "") }
            else { app.reclassify(threadId: "abc", to: .social) }
            await f.transport.resume()
            await worker?.value
            XCTAssertEqual(app.threads.first?.category, revoke ? .primary : .social)
            await app.refreshAndWait()
            await app.decisionWorker?.value
            XCTAssertEqual(app.threads.first?.category, revoke ? .primary : .social)
        }
    }

    func testTestRequestTruncationAndStrictResults() async throws {
        let f = ConnectionFixture()
        let client = ModelClient(transport: f.transport)
        let config = ConnectionFixture.model(.jev)
        _ = try await client.test(config, role: .decision, key: "demo")
        _ = try await client.decide(config, key: "demo", subject: "Receipt",
                                    body: String(repeating: "a", count: 1200) + "SHOULD_BE_EXCLUDED")
        let requests = await f.transport.requests
        let body = String(decoding: try XCTUnwrap(requests.last?.httpBody), as: UTF8.self)
        XCTAssertFalse(body.contains("SHOULD_BE_EXCLUDED"))
        for invalid in [#"{"answers":{"category":{"choice":"archive","confidence":1}}}"#,
                        #"{"answers":{"category":{"choice":"social","confidence":2}}}"#,
                        #"{"answers":{"category":{"choice":"social"}}}"#, "not json"] {
            await f.transport.respond(Data(invalid.utf8))
            do {
                _ = try await client.test(config, role: .decision, key: "demo")
                XCTFail("Must not accept an invalid decision")
            } catch { XCTAssertEqual(error as? ConnectionError, .invalidResponse) }
        }
        await f.transport.respond(FixtureMail.chatDecision)
        let decision = try await client.decide(ConnectionFixture.model(.chat), key: "", subject: "Example", body: "Body")
        XCTAssertEqual(decision.category, .shipping)
    }

    func testAnthropicAndBlankResponse() async throws {
        let f = ConnectionFixture()
        var config = ConnectionFixture.model(.anthropic)
        config.model = "test"
        let client = ModelClient(transport: f.transport)
        await f.transport.respond(Data(#"{"content":[{"type":"text","text":"An edit."}]}"#.utf8))
        let suggestion = try await client.rewrite(config, key: "fixture", action: .friendlier, text: "Hello.", selection: nil)
        XCTAssertEqual(suggestion.proposedText, "An edit.")
        let request = await f.transport.requests.first
        XCTAssertEqual(request?.url?.path, "/v1/messages")
        XCTAssertEqual(request?.value(forHTTPHeaderField: "x-api-key"), "fixture")
        XCTAssertNil(request?.value(forHTTPHeaderField: "Authorization"))
        await f.transport.respond(Data(#"{"content":[{"type":"text","text":"   "}]}"#.utf8))
        do {
            _ = try await client.test(config, role: .drafting, key: "fixture")
            XCTFail("Must reject empty rewrites")
        } catch { XCTAssertEqual(error as? ConnectionError, .invalidResponse) }
    }

    func testDemotedNewestMessageAndEvictedReloadDoNotAuthorizeOldMail() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()
        let app = f.store()
        app.services.transport = transport
        await app.connectGoogle()
        await transport.setInbox(threads: [("abc", "1")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "1", messages: [
                ("older", ["INBOX", "UNREAD"], "Old invoice receipt"),
                ("newer", ["INBOX", "UNREAD"], "Latest reply")
            ])
        ])
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        XCTAssertEqual(app.inboxThreads.first?.gmail?.inboxIDs, ["older", "newer"])

        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
        // (a) Demote newest message externally so "older" becomes inboxIDs.last.
        await transport.setInbox(threads: [("abc", "2")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "2", messages: [
                ("older", ["INBOX", "UNREAD"], "Old invoice receipt"),
                ("newer", ["UNREAD"], "Latest reply")
            ])
        ])
        await app.refreshAndWait()
        await app.decisionWorker?.value
        let afterDemote = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertTrue(afterDemote.isEmpty, "Demoted newest message must not expose previously seen older message")
        XCTAssertEqual(app.unclassifiedForCurrentModel, ["abc"])

        // (b) Evict thread from cache, then reload the same previously seen message.
        await transport.setInbox(threads: [], payloads: [:])
        await app.refreshAndWait()
        XCTAssertTrue(app.threads.isEmpty)
        await transport.setInbox(threads: [("abc", "3")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "3", messages: [
                ("older", ["INBOX", "UNREAD"], "Old invoice receipt")
            ])
        ])
        await app.refreshAndWait()
        await app.decisionWorker?.value
        let afterReload = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertTrue(afterReload.isEmpty, "Reloading an evicted previously seen message must not auto-authorize it")

        // A genuinely unseen new message IS classified automatically.
        await transport.setInbox(threads: [("abc", "4")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "4", messages: [
                ("older", ["INBOX", "UNREAD"], "Old invoice receipt"),
                ("brand-new", ["INBOX", "UNREAD"], "Fresh delivery update")
            ])
        ])
        await app.refreshAndWait()
        await app.decisionWorker?.value
        let afterNew = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertEqual(afterNew.count, 1)
        let body = String(decoding: try XCTUnwrap(afterNew.first?.httpBody), as: UTF8.self)
        XCTAssertTrue(body.contains("Fresh delivery update"))
        XCTAssertFalse(body.contains("Old invoice receipt"))
    }

    func testLocalRewriteRejectionWritesNoNetworkLogEntry() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        try app.configure(.drafting, profile: ConnectionFixture.model(.chat), key: "draft-key")
        let beforeRequests = await f.transport.requests.count
        let beforeLogs = app.networkLog.filter { $0.service == "Drafting model" }.count

        do {
            _ = try await app.modelRewrite(.shorten, text: String(repeating: "a", count: 16_001), selection: nil)
            XCTFail("Expected tooLong")
        } catch {
            XCTAssertEqual(error as? ConnectionError, .tooLong)
        }
        do {
            _ = try await app.modelRewrite(.shorten, text: "Short draft.", selection: NSRange(location: 99, length: 5))
            XCTFail("Expected invalidResponse")
        } catch {
            XCTAssertEqual(error as? ConnectionError, .invalidResponse)
        }

        let afterRejectRequests = await f.transport.requests.count
        XCTAssertEqual(afterRejectRequests, beforeRequests)
        XCTAssertEqual(app.networkLog.filter { $0.service == "Drafting model" }.count, beforeLogs)

        _ = try await app.modelRewrite(.shorten, text: "Private draft line.", selection: nil)
        let draftLogs = app.networkLog.filter { $0.service == "Drafting model" }
        XCTAssertEqual(draftLogs.count, beforeLogs + 1)
        XCTAssertTrue(draftLogs.first?.detail.contains("Sent") == true)
        XCTAssertFalse(draftLogs.first?.detail.contains("Private draft line.") == true)
    }

    func testDecisionJSONFenceStrippingAndResponseFormat() async throws {
        let f = ConnectionFixture()
        let client = ModelClient(transport: f.transport)
        let config = ConnectionFixture.model(.chat)

        let fenced = Data(#"{"choices":[{"message":{"content":"```json\n{\"choice\":\"receipts\",\"confidence\":0.91}\n```"}}]}"#.utf8)
        await f.transport.respond(fenced)
        let parsedFenced = try await client.decide(config, key: "", subject: "Invoice", body: "Paid")
        XCTAssertEqual(parsedFenced.category, .receipts)
        XCTAssertEqual(parsedFenced.confidence, 0.91, accuracy: 0.001)

        let lastReq = await f.transport.requests.last
        let req = try XCTUnwrap(lastReq)
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(req.httpBody)) as? [String: Any])
        XCTAssertEqual(sent["response_format"] as? [String: String], ["type": "json_object"])

        let prose = Data(#"{"choices":[{"message":{"content":"Classification:\n{\"choice\":\"shipping\",\"confidence\":0.88}\nDone."}}]}"#.utf8)
        await f.transport.respond(prose)
        let parsedProse = try await client.decide(config, key: "", subject: "Parcel", body: "Shipped")
        XCTAssertEqual(parsedProse.category, .shipping)

        for bad in [
            "```json\n{\"choice\":\"unknown\",\"confidence\":0.9}\n```",
            "```json\n{\"choice\":\"social\",\"confidence\":1.5}\n```",
            "```json\n{\"choice\":\"social\"}\n```",
            "no json here"
        ] {
            let escaped = try JSONSerialization.data(withJSONObject: ["choices": [["message": ["content": bad]]]])
            await f.transport.respond(escaped)
            do {
                _ = try await client.decide(config, key: "", subject: "Test", body: "Body")
                XCTFail("Expected invalidResponse for \(bad)")
            } catch {
                XCTAssertEqual(error as? ConnectionError, .invalidResponse)
            }
        }
    }

    func testSingleFailingThreadDoesNotStallDecisionWorkerAndRetryClearsFailure() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()
        let app = f.store()
        app.services.transport = transport
        await app.connectGoogle()
        try app.configure(.decision, profile: ConnectionFixture.model(.chat), key: "demo")
        await transport.setInbox(threads: [("bad", "1"), ("good", "1")], payloads: [
            "bad": Self.multiMessageThread(id: "bad", version: "1", messages: [
                ("b1", ["INBOX", "UNREAD"], "Problematic payload")
            ]),
            "good": Self.multiMessageThread(id: "good", version: "1", messages: [
                ("g1", ["INBOX", "UNREAD"], "Healthy payload")
            ])
        ])
        await transport.setChatDecisions([
            "Problematic payload": "not valid json",
            "Healthy payload": #"{"choice":"shipping","confidence":0.92}"#
        ])

        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        await app.decisionWorker?.value

        let revision = app.profile(.decision).revision
        XCTAssertEqual(app.thread(byId: "bad")?.gmail?.failedModelRevision, revision)
        XCTAssertNotNil(app.connection?.modelProblem)
        XCTAssertEqual(app.thread(byId: "good")?.category, .shipping)
        XCTAssertEqual(app.thread(byId: "good")?.gmail?.classifiedBy, revision)

        let callsBefore = await transport.requests.filter { $0.url?.path.hasSuffix("/chat/completions") == true }.count
        app.startDecisions()
        await app.decisionWorker?.value
        let callsAfterSkip = await transport.requests.filter { $0.url?.path.hasSuffix("/chat/completions") == true }.count
        XCTAssertEqual(callsAfterSkip, callsBefore, "Failed thread must not stall or retry automatically")

        await transport.setChatDecisions([
            "Problematic payload": #"{"choice":"newsletters","confidence":0.87}"#
        ])
        app.retryDecisions()
        await app.decisionWorker?.value
        XCTAssertEqual(app.thread(byId: "bad")?.category, .newsletters)
        XCTAssertNil(app.thread(byId: "bad")?.gmail?.failedModelRevision)
        XCTAssertNil(app.connection?.modelProblem)
    }

    func testLANHostsIPv6AndVersionedBasePaths() throws {
        var config = ConnectionFixture.model(.chat)
        for allowedLAN in [
            "http://[::1]:11434",
            "http://[fd00::1]:8080",
            "http://localhost:11434",
            "http://127.0.0.1:11434",
            "http://192.168.1.10:11434"
        ] {
            config.baseURL = allowedLAN
            XCTAssertEqual(try config.endpoint(for: .drafting, key: "").path, "/v1/chat/completions", allowedLAN)
            XCTAssertThrowsError(try config.endpoint(for: .drafting, key: "secret"), "Keyed HTTP must fail: \(allowedLAN)")
        }

        // HTTPS remains allowed for .local Bonjour hostnames, while plaintext HTTP is rejected.
        config.baseURL = "https://macbook.local:11434"
        XCTAssertEqual(try config.endpoint(for: .drafting, key: "").path, "/v1/chat/completions")

        for insecure in [
            "http://macbook.local:11434",
            "http://studio-2.local:8080",
            "http://example.com",
            "http://[2001:db8::1]:11434",
            "http://[::ffff:8.8.8.8]:11434",
            "http://.local:11434",
            "http://-bad.local:11434",
            "http://evil.local.example.com:11434"
        ] {
            config.baseURL = insecure
            XCTAssertThrowsError(try config.endpoint(for: .drafting, key: ""), insecure) { error in
                XCTAssertEqual(error as? ConnectionError, .insecure, insecure)
            }
        }

        for malformed in [
            "http://[not-ipv6]:11434",
            "https://[not-ipv6]:11434"
        ] {
            config.baseURL = malformed
            XCTAssertThrowsError(try config.endpoint(for: .drafting, key: ""), malformed) { error in
                XCTAssertEqual(error as? ConnectionError, .invalidEndpoint, malformed)
            }
        }

        let pathCases: [(String, String)] = [
            ("https://example.com/v1beta/openai", "/v1beta/openai/chat/completions"),
            ("https://example.com/v1beta/openai/", "/v1beta/openai/chat/completions"),
            ("https://example.com/api/v1", "/api/v1/chat/completions"),
            ("https://example.com/v2", "/v2/chat/completions"),
            ("https://example.com/ollama", "/ollama/v1/chat/completions"),
            ("https://example.com", "/v1/chat/completions")
        ]
        for (base, expectedPath) in pathCases {
            config.baseURL = base
            XCTAssertEqual(try config.endpoint(for: .drafting, key: "demo").path, expectedPath, base)
        }
    }

    func testSeenMessageIDsLedgerPersistsBeyond5000WithoutReauthorizingEvictedMail() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()
        let app = f.store()
        app.services.transport = transport
        await app.connectGoogle()

        await transport.setInbox(threads: [("abc", "1")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "1", messages: [
                ("older-5k", ["INBOX", "UNREAD"], "Historical archived receipt")
            ])
        ])
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        // Insert > 5,000 historical message IDs alongside "older-5k".
        let historical = (0..<5_500).map { "hist-\($0)" }
        app.connection?.seenMessageIDs.formUnion(historical)
        XCTAssertTrue(app.persistMailbox())

        // Replace decision model, evict thread, relaunch, and reload "older-5k".
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
        await transport.setInbox(threads: [], payloads: [:])
        await app.refreshAndWait()
        XCTAssertTrue(app.threads.isEmpty)

        let relaunched = f.store()
        relaunched.restoreAccount()
        await relaunched.syncWorker?.value
        await relaunched.decisionWorker?.value
        XCTAssertGreaterThan(relaunched.connection?.seenMessageIDs.count ?? 0, 5_500)
        XCTAssertTrue(relaunched.connection?.seenMessageIDs.contains("older-5k") == true)

        await transport.setInbox(threads: [("abc", "2")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "2", messages: [
                ("older-5k", ["INBOX", "UNREAD"], "Historical archived receipt")
            ])
        ])
        await relaunched.refreshAndWait()
        await relaunched.decisionWorker?.value

        let sentToModel = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertTrue(sentToModel.isEmpty, "Message ID in >5,000 seen ledger must never regain automatic eligibility")
    }

    func testConfirmedDownloadedTargetsRejectDemotedMessageChange() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()
        let app = f.store()
        app.services.transport = transport
        await app.connectGoogle()

        await transport.setInbox(threads: [("abc", "1")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "1", messages: [
                ("older-msg", ["INBOX", "UNREAD"], "Sensitive prior invoice"),
                ("newer-msg", ["INBOX", "UNREAD"], "Latest benign message")
            ])
        ])
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
        let rev = app.profile(.decision).revision
        let snapshot = Set(app.unclassifiedTargetsForCurrentModel)
        XCTAssertEqual(snapshot, [PendingModelConsentTarget(threadID: "abc", messageID: "newer-msg")])

        // Simulate newer message losing INBOX externally while confirmation dialog is open.
        await transport.setInbox(threads: [("abc", "2")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "2", messages: [
                ("older-msg", ["INBOX", "UNREAD"], "Sensitive prior invoice"),
                ("newer-msg", ["UNREAD"], "Latest benign message")
            ])
        ])
        await app.refreshAndWait()
        XCTAssertEqual(app.inboxThreads.first?.gmail?.inboxIDs, ["older-msg"])

        app.classifyDownloaded(snapshot, profileID: rev)
        await app.decisionWorker?.value

        let modelRequests = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertTrue(modelRequests.isEmpty, "Stale confirmation for newer-msg must not authorize older-msg")
    }

    func testSensitiveAuthMailBlockedFromExternalDecisionModel() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()
        let app = f.store()
        app.services.transport = transport
        await app.connectGoogle()
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")

        await transport.setInbox(threads: [("otp", "1"), ("pw", "1"), ("normal", "1")], payloads: [
            "otp": Self.multiMessageThread(id: "otp", version: "1", subject: "Your sign-in code", messages: [
                ("m-otp", ["INBOX", "UNREAD"], "Use code 482910 to finish signing in.")
            ]),
            "pw": Self.multiMessageThread(id: "pw", version: "1", subject: "Account access", messages: [
                ("m-pw", ["INBOX", "UNREAD"], "Your temporary password is ready for first use.")
            ]),
            "normal": Self.multiMessageThread(id: "normal", version: "1", subject: "Weekly package update", messages: [
                ("m-norm", ["INBOX", "UNREAD"], "Your parcel has left the depot.")
            ])
        ])

        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        await app.decisionWorker?.value

        XCTAssertTrue(app.thread(byId: "otp")?.blocksExternalModel == true)
        XCTAssertTrue(app.thread(byId: "pw")?.blocksExternalModel == true)
        XCTAssertTrue(app.unclassifiedTargetsForCurrentModel.isEmpty)

        // Even explicit confirmation must not send sensitive auth threads.
        let forced = Set([
            PendingModelConsentTarget(threadID: "otp", messageID: "m-otp"),
            PendingModelConsentTarget(threadID: "pw", messageID: "m-pw")
        ])
        app.classifyDownloaded(forced, profileID: app.profile(.decision).revision)
        await app.decisionWorker?.value

        let sent = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertEqual(sent.count, 1)
        let body = String(decoding: try XCTUnwrap(sent.first?.httpBody), as: UTF8.self)
        XCTAssertTrue(body.contains("Weekly package update"))
        XCTAssertFalse(body.contains("482910"))
        XCTAssertFalse(body.contains("temporary password"))
    }

    func testPreDispatchCancellationLogsNothingAndInvalid2xxLogsSentInvalidReply() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        try app.configure(.drafting, profile: ConnectionFixture.model(.chat), key: "draft-key")

        // (a) Pre-dispatch cancellation must produce zero transport requests and zero log entries.
        let reqBeforeCancel = await f.transport.requests.count
        let logsBeforeCancel = app.networkLog.filter { $0.service == "Drafting model" }.count
        let preCancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await app.modelRewrite(.shorten, text: "Cancel before dispatch.", selection: nil)
        }
        do {
            _ = try await preCancelled.value
            XCTFail("Expected CancellationError")
        } catch is CancellationError {
            // Expected.
        }
        let reqAfterCancel = await f.transport.requests.count
        XCTAssertEqual(reqAfterCancel, reqBeforeCancel)
        XCTAssertEqual(app.networkLog.filter { $0.service == "Drafting model" }.count, logsBeforeCancel)

        // (b) HTTP 200 with invalid JSON must record "Sent · Invalid reply" because data left the device.
        let config = ConnectionFixture.model(.chat)
        await f.transport.respond(Data("not valid json".utf8))
        do {
            _ = try await app.testModel(.decision, profile: config, key: "demo")
            XCTFail("Expected invalidResponse")
        } catch {
            XCTAssertEqual(error as? ConnectionError, .invalidResponse)
        }
        let testLogs = app.networkLog.filter { $0.service == "Model test" }
        XCTAssertEqual(testLogs.count, 1)
        XCTAssertTrue(testLogs.first?.detail.contains("Sent · Invalid reply") == true,
                      "Expected Sent · Invalid reply, got: \(testLogs.first?.detail ?? "nil")")
    }

    func test41MessageThreadRelabelingAfterProviderReplacementDoesNotExposeOldestMessage() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()
        let app = f.store()
        app.services.transport = transport
        await app.connectGoogle()

        let initialMessages: [(String, [String], String)] = (0..<41).map { idx in
            let labels = idx == 40 ? ["INBOX", "UNREAD"] : []
            return ("m-\(idx)", labels, idx == 0 ? "Oldest trimmed message" : "Message \(idx)")
        }
        await transport.setInbox(threads: [("long", "1")], payloads: [
            "long": Self.multiMessageThread(id: "long", version: "1", messages: initialMessages)
        ])
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value

        // Even though the display list trims to suffix(40), m-0 MUST be captured in seenMessageIDs.
        XCTAssertEqual(app.thread(byId: "long")?.messages.count, 40)
        XCTAssertTrue(app.connection?.seenMessageIDs.contains("m-0") == true)

        // Replace decision provider with an external model (without Sort downloaded mail).
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")

        // Move oldest message (m-0) into INBOX and remove newer message (m-40) from INBOX.
        let relabeledMessages: [(String, [String], String)] = (0..<41).map { idx in
            let labels = idx == 0 ? ["INBOX", "UNREAD"] : []
            return ("m-\(idx)", labels, idx == 0 ? "Oldest trimmed message" : "Message \(idx)")
        }
        await transport.setInbox(threads: [("long", "2")], payloads: [
            "long": Self.multiMessageThread(id: "long", version: "2", messages: relabeledMessages)
        ])
        await app.refreshAndWait()
        await app.decisionWorker?.value

        XCTAssertTrue(app.connection?.seenMessageIDs.contains("m-0") == true)
        let modelRequests = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertTrue(modelRequests.isEmpty, "Oldest message from 41-message thread must not be sent after relabeling")
    }

    func testNeutralSubjectAndUnicodeSensitiveAuthMailBlockedFromTransport() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()
        let app = f.store()
        app.services.transport = transport
        await app.connectGoogle()
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")

        let authCases: [(String, String, String)] = [
            ("auth1", "Account access", "Use code 000000 to finish signing in."),
            ("auth2", "Account notice", "Your code is 000000. Do not share it."),
            ("auth3", "Account recovery", "Use this link to recover your account."),
            ("auth4", "Your sign\u{2011}in code", "Enter 000000 to continue."),
            ("auth5", "Account update", "000000 is your code to sign in. It expires in 10 minutes."),
            ("auth6", "Security check", "Use 000000 to log in. Never share this number."),
            ("auth7", "Access link", "Click here to sign in: https://example.com/login/fictional"),
            ("auth8", "Account prompt", "Use 000000 to complete your login."),
            ("auth9", "Account prompt", "Your login PIN is 000000."),
            ("auth10", "Account prompt", "Use this link to finish your login: https://example.com/login/fictional"),
            ("auth11", "Account prompt", "Enter 000000 to sign\nin."),
            ("auth12", "Account access", "Enter 000000 to sign\u{2003}in."),
            ("auth13", "Account access", "Enter 000000 to sign\u{3000}in.")
        ]
        let benign = ("benign1", "Weekend book club", "Are we still meeting Saturday afternoon?")
        var payloads: [String: Data] = [:]
        var refs: [(String, String)] = []
        for (id, subject, body) in authCases + [benign] {
            refs.append((id, "1"))
            payloads[id] = Self.multiMessageThread(id: id, version: "1", subject: subject, messages: [
                ("msg-\(id)", ["INBOX", "UNREAD"], body)
            ])
        }
        await transport.setInbox(threads: refs, payloads: payloads)

        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        await app.decisionWorker?.value

        // Explicit non-vacuity check: all 14 alphanumeric threads (13 auth + 1 benign) must be synced.
        XCTAssertEqual(app.inboxThreads.count, 14)
        for (id, _, _) in authCases {
            XCTAssertTrue(app.thread(byId: id)?.isSensitiveContent == true, "\(id) must be flagged sensitive")
        }
        XCTAssertFalse(app.thread(byId: "benign1")?.isSensitiveContent ?? true)

        let autoSent = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertEqual(autoSent.count, 1, "Only benign1 may be auto-sent to the external decision model")
        let autoBody = String(decoding: try XCTUnwrap(autoSent.first?.httpBody), as: UTF8.self)
        XCTAssertTrue(autoBody.contains("Weekend book club"))
        for (_, subject, _) in authCases {
            XCTAssertFalse(autoBody.contains(subject), "Sensitive subject leaked: \(subject)")
        }

        // Simulate legacy cached threads where stored isSensitiveContent/isSuspicious were false.
        for (id, _, _) in authCases {
            if let idx = app.threads.firstIndex(where: { $0.id == id }) {
                app.threads[idx].isSensitiveContent = false
                app.threads[idx].isSuspicious = false
            }
        }
        XCTAssertTrue(app.unclassifiedTargetsForCurrentModel.isEmpty)

        let forced = Set(authCases.map { PendingModelConsentTarget(threadID: $0.0, messageID: "msg-\($0.0)") })
        app.classifyDownloaded(forced, profileID: app.profile(.decision).revision)
        app.startDecisions()
        await app.decisionWorker?.value

        let afterForced = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertEqual(afterForced.count, 1, "Dynamic sensitive check must block legacy cached auth mail even on explicit confirm")
    }

    func testDisconnectPendingRelaunchBlocksAllModelTransportCalls() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()
        let app = f.store()
        app.services.transport = transport
        await app.connectGoogle()
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
        try app.configure(.drafting, profile: ConnectionFixture.model(.chat), key: "draft-key")

        await transport.setInbox(threads: [("abc", "1")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "1", messages: [
                ("m1", ["INBOX", "UNREAD"], "Pending message")
            ])
        ])
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        await app.decisionWorker?.value

        // Persist disconnectPending = true to simulate relaunch after a partial Keychain wipe.
        var saved = try XCTUnwrap(f.storage.mailbox)
        saved.disconnectPending = true
        f.storage.mailbox = saved

        let relaunched = f.store()
        relaunched.services.transport = transport
        let requestsBeforeRestore = await transport.requests.count
        relaunched.restoreAccount()
        await relaunched.syncWorker?.value
        await relaunched.decisionWorker?.value
        XCTAssertTrue(relaunched.connection?.disconnectPending == true)

        relaunched.startDecisions()
        XCTAssertNil(relaunched.decisionWorker)

        do {
            _ = try await relaunched.modelRewrite(.shorten, text: "Draft text.", selection: nil)
            XCTFail("modelRewrite must refuse while disconnectPending is true")
        } catch {
            XCTAssertEqual(error as? ConnectionError, .invalidModel)
        }

        do {
            _ = try await relaunched.testModel(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
            XCTFail("testModel must refuse while disconnectPending is true")
        } catch {
            XCTAssertEqual(error as? ConnectionError, .storage)
        }

        let requestsAfter = await transport.requests.count
        XCTAssertEqual(requestsAfter, requestsBeforeRestore, "disconnectPending must prevent all transport calls including during restore")
    }

    func testLegacyBaselineSnapshotStarredIDCannotBypassReplacementProviderConsent() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()

        // Build a 41-message thread snapshot, keeping only m002..m041 in messages
        // and preserving oldest archived+starred m001 only in starredIDs.
        let keptMessages = (2...41).map { idx in
            let id = String(format: "m%03d", idx)
            return ThreadMessage(id: id, senderName: "Sender", senderEmail: "sender@example.com",
                                 recipientSummary: "To reader@example.com", timestampLabel: "9:00",
                                 body: "Message \(idx)", isFromMe: false)
        }
        var legacyThread = MailThread(
            id: "legacy1", accountId: "google", senderName: "Sender", senderEmail: "sender@example.com",
            subject: "Long baseline thread", preview: "Message 41", timestampLabel: "9:00", ageDays: 1,
            category: .primary, classificationReason: "Gmail category", aiConfidence: 0,
            isUnread: true, isStarred: true, isUncertain: true, messages: keptMessages
        )
        legacyThread.gmail = GmailThreadState(
            historyID: "1", received: Date(), inboxIDs: ["m041"],
            unreadIDs: ["m041"], starredIDs: ["m001"]
        )
        let encoded = try JSONEncoder().encode(MailboxSnapshot(
            account: f.identity.user, threads: [legacyThread], requiresSetup: false, lastSync: Date()
        ))

        // Strip post-bd80e7c fields to mirror a genuine baseline snapshot schema.
        var root = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        for key in ["seenMessageIDs", "disconnectPending", "retryAfterDeadline", "triage", "quarantined", "pageCursor"] {
            root.removeValue(forKey: key)
        }
        if var threadsJSON = root["threads"] as? [[String: Any]], !threadsJSON.isEmpty {
            threadsJSON[0].removeValue(forKey: "isSensitiveContent")
            if var gmailJSON = threadsJSON[0]["gmail"] as? [String: Any] {
                for key in ["allMessageIDs", "restorableIDs", "permittedMessageIDs", "failedModelRevision"] {
                    gmailJSON.removeValue(forKey: key)
                }
                threadsJSON[0]["gmail"] = gmailJSON
            }
            root["threads"] = threadsJSON
        }
        let legacyJSON = try JSONSerialization.data(withJSONObject: root)
        let text = String(decoding: legacyJSON, as: UTF8.self)
        XCTAssertFalse(text.contains("allMessageIDs"))
        XCTAssertFalse(text.contains("seenMessageIDs"))
        XCTAssertFalse(text.contains("restorableIDs"))

        f.storage.mailbox = try JSONDecoder().decode(MailboxSnapshot.self, from: legacyJSON)

        let initialPayloads: [(String, [String], String)] = (1...41).map { idx in
            let id = String(format: "m%03d", idx)
            var labels: [String] = []
            if idx == 41 { labels = ["INBOX", "UNREAD"] }
            if idx == 1 { labels = ["STARRED"] }
            return (id, labels, idx == 1 ? "Archived starred legacy message" : "Message \(idx)")
        }
        await transport.setInbox(threads: [("legacy1", "1")], payloads: [
            "legacy1": Self.multiMessageThread(id: "legacy1", version: "1", messages: initialPayloads)
        ])

        let app = f.store()
        app.services.transport = transport
        app.restoreAccount()
        XCTAssertTrue(app.connection?.seenMessageIDs.contains("m001") == true,
                      "Legacy starredIDs must seed seenMessageIDs immediately on restore")
        await app.syncWorker?.value

        // Configure replacement external decision provider without Sort downloaded mail.
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")

        // Move m001 into INBOX and remove m041 from INBOX.
        let relabeled: [(String, [String], String)] = (1...41).map { idx in
            let id = String(format: "m%03d", idx)
            let labels = idx == 1 ? ["INBOX", "STARRED", "UNREAD"] : []
            return (id, labels, idx == 1 ? "Archived starred legacy message" : "Message \(idx)")
        }
        await transport.setInbox(threads: [("legacy1", "2")], payloads: [
            "legacy1": Self.multiMessageThread(id: "legacy1", version: "2", messages: relabeled)
        ])
        await app.refreshAndWait()
        await app.decisionWorker?.value

        XCTAssertTrue(app.connection?.seenMessageIDs.contains("m001") == true)
        let sent = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertTrue(sent.isEmpty, "Legacy starredID m001 must never bypass replacement provider consent")
    }

    func testLegacyHistoryOnlyIDCannotBypassReplacementProviderAfterUndo() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()

        var record = HistoryRecord(
            actionTitle: "Archived",
            kind: .archive,
            affectedThreadIds: ["evicted1"],
            affectedSenders: ["Sender"]
        )
        record.gmailInboxIDs = ["mhist1"]

        let encoded = try JSONEncoder().encode(MailboxSnapshot(
            account: f.identity.user, threads: [], history: [record], requiresSetup: false, lastSync: Date()
        ))

        // Strip post-bd80e7c fields to mirror a baseline snapshot schema.
        var root = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        for key in ["seenMessageIDs", "disconnectPending", "retryAfterDeadline", "triage", "quarantined", "pageCursor"] {
            root.removeValue(forKey: key)
        }
        let legacyJSON = try JSONSerialization.data(withJSONObject: root)
        XCTAssertFalse(String(decoding: legacyJSON, as: UTF8.self).contains("seenMessageIDs"))

        f.storage.mailbox = try JSONDecoder().decode(MailboxSnapshot.self, from: legacyJSON)

        let app = f.store()
        app.services.transport = transport
        app.restoreAccount()
        XCTAssertTrue(app.connection?.seenMessageIDs.contains("mhist1") == true,
                      "Legacy HistoryRecord.gmailInboxIDs must seed seenMessageIDs immediately on restore")
        await app.syncWorker?.value

        // Configure replacement external decision provider without Sort downloaded mail.
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")

        // Undo archived history item and return mhist1 in INBOX on refresh.
        app.undoHistory(id: record.id)
        await transport.setInbox(threads: [("evicted1", "2")], payloads: [
            "evicted1": Self.multiMessageThread(id: "evicted1", version: "2", messages: [
                ("mhist1", ["INBOX", "UNREAD"], "Historical archived message restored")
            ])
        ])
        await app.refreshAndWait()
        await app.decisionWorker?.value
        XCTAssertTrue(app.inboxThreads.contains(where: { $0.id == "evicted1" }))
        let sent = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertTrue(sent.isEmpty, "Legacy history-only ID mhist1 must never bypass replacement provider consent after undo")
    }

    func testEvictedThreadPreservesExternalClassificationAndAllowsNewReply() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()
        let app = f.store()
        app.services.transport = transport
        await app.connectGoogle()
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
        let rev = app.profile(.decision).revision

        await transport.setInbox(threads: [("abc", "1")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "1", messages: [
                ("orig-msg", ["INBOX", "UNREAD"], "Package left the facility")
            ])
        ])
        XCTAssertTrue(app.finishSetup())
        await app.syncWorker?.value
        await app.decisionWorker?.value

        XCTAssertEqual(app.thread(byId: "abc")?.category, .shipping)
        XCTAssertEqual(app.thread(byId: "abc")?.classificationReason, "Sorted by jev-latest")
        XCTAssertEqual(app.thread(byId: "abc")?.aiConfidence ?? 0, 0.94, accuracy: 0.001)
        XCTAssertEqual(app.thread(byId: "abc")?.gmail?.classifiedBy, rev)

        // Evict and reload unchanged -> external classification preserved, no duplicate model call.
        await transport.setInbox(threads: [], payloads: [:])
        await app.refreshAndWait()
        XCTAssertTrue(app.threads.isEmpty)

        await transport.setInbox(threads: [("abc", "2")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "2", messages: [
                ("orig-msg", ["INBOX", "UNREAD"], "Package left the facility")
            ])
        ])
        await app.refreshAndWait()
        await app.decisionWorker?.value

        XCTAssertEqual(app.thread(byId: "abc")?.category, .shipping)
        XCTAssertEqual(app.thread(byId: "abc")?.classificationReason, "Sorted by jev-latest")
        XCTAssertEqual(app.thread(byId: "abc")?.aiConfidence ?? 0, 0.94, accuracy: 0.001)
        XCTAssertEqual(app.thread(byId: "abc")?.gmail?.classifiedBy, rev)
        let afterReload = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }.count
        XCTAssertEqual(afterReload, 1)

        // Evict again and reload with a genuinely new unseen reply -> eligible for external model.
        await transport.setInbox(threads: [], payloads: [:])
        await app.refreshAndWait()
        await transport.setInbox(threads: [("abc", "3")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "3", messages: [
                ("orig-msg", ["INBOX", "UNREAD"], "Package left the facility"),
                ("new-reply-msg", ["INBOX", "UNREAD"], "Delivery rescheduled to tomorrow")
            ])
        ])
        await app.refreshAndWait()
        await app.decisionWorker?.value

        let afterReply = await transport.requests.filter { $0.url?.host == "api.typesafe.ai" }
        XCTAssertEqual(afterReply.count, 2)
        let body = String(decoding: try XCTUnwrap(afterReply.last?.httpBody), as: UTF8.self)
        XCTAssertTrue(body.contains("Delivery rescheduled to tomorrow"))
    }

    func testSingleTerminalPrivacyLogAndSessionIsolationAfterDisconnect() async throws {
        let transport = ScriptedModelTransport()
        let f = ConnectionFixture()
        let app = f.store()
        app.services.transport = transport
        await app.connectGoogle()
        try app.configure(.drafting, profile: ConnectionFixture.model(.chat), key: "draft-key")

        // (a) Mid-flight profile replacement during modelRewrite logs exactly 1 entry.
        await transport.pause("/chat/completions")
        let rewriteTask = Task {
            try await app.modelRewrite(.shorten, text: "A concise draft line.", selection: nil)
        }
        await transport.waitForPause()
        var replacement = ConnectionFixture.model(.anthropic)
        replacement.model = "replacement-model"
        try app.configure(.drafting, profile: replacement, key: "other-key")
        await transport.resume()
        do {
            _ = try await rewriteTask.value
            XCTFail("Expected CancellationError after mid-flight profile replacement")
        } catch is CancellationError {
            // Expected.
        }
        let draftLogs = app.networkLog.filter { $0.service == "Drafting model" }
        XCTAssertEqual(draftLogs.count, 1, "Mid-flight profile change must produce exactly 1 log entry")
        XCTAssertTrue(draftLogs.first?.detail.contains("Sent · Cancelled") == true)

        // (b) Late-completing rewrite & decision after disconnect write 0 entries to the new session.
        try app.configure(.drafting, profile: ConnectionFixture.model(.chat), key: "draft-key")
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
        await transport.setInbox(threads: [("abc", "1")], payloads: [
            "abc": Self.multiMessageThread(id: "abc", version: "1", messages: [
                ("m1", ["INBOX", "UNREAD"], "New mail arriving")
            ])
        ])
        await transport.pause("/chat/completions")
        let staleRewrite = Task {
            try await app.modelRewrite(.shorten, text: "Draft before disconnect.", selection: nil)
        }
        await transport.waitForPause()
        XCTAssertTrue(app.disconnectGoogle())
        await transport.resume()
        _ = try? await staleRewrite.value
        XCTAssertTrue(app.networkLog.filter { $0.service == "Drafting model" }.isEmpty,
                      "Late-completing rewrite after disconnect must not pollute new session log")

        // Repeat for late-completing decision worker after disconnect.
        await app.connectGoogle()
        try app.configure(.decision, profile: ConnectionFixture.model(.jev), key: "demo")
        await transport.pause("/systemone")
        XCTAssertTrue(app.finishSetup())
        await transport.waitForPause()
        let staleDecision = app.decisionWorker
        XCTAssertTrue(app.disconnectGoogle())
        await transport.resume()
        await staleDecision?.value
        XCTAssertTrue(app.networkLog.filter { $0.service == "Decision model" }.isEmpty,
                      "Late-completing decision after disconnect must not pollute new session log")
    }

    private static func multiMessageThread(id: String, version: String, subject: String? = nil,
                                           messages: [(String, [String], String)]) -> Data {
        let baseMillis: Int64 = 1_797_411_600_000
        let items: [[String: Any]] = messages.enumerated().map { offset, entry in
            let (msgID, labels, body) = entry
            let headers = [
                ["name": "From", "value": "Sender <sender@example.com>"],
                ["name": "Subject", "value": subject ?? "Thread \(id)"],
                ["name": "To", "value": "reader@example.com"]
            ]
            return [
                "id": msgID,
                "labelIds": labels,
                "internalDate": String(baseMillis + Int64(offset) * 3_600_000),
                "snippet": body,
                "payload": [
                    "mimeType": "text/plain",
                    "headers": headers,
                    "body": ["data": FixtureMail.encoded(body)]
                ]
            ]
        }
        return try! JSONSerialization.data(withJSONObject: ["id": id, "historyId": version, "messages": items])
    }
}

private actor ScriptedModelTransport: HTTPTransport {
    private(set) var requests: [URLRequest] = []
    private var refs: [(String, String)] = []
    private var payloads: [String: Data] = [:]
    private var chatDecisions: [String: String] = [:]
    private var pauseSuffix: String?
    private var suspended: CheckedContinuation<Void, Never>?
    private var observer: CheckedContinuation<Void, Never>?

    func setInbox(threads: [(String, String)], payloads: [String: Data]) {
        refs = threads
        self.payloads = payloads
    }

    func setChatDecisions(_ map: [String: String]) {
        chatDecisions = map
    }

    func pause(_ suffix: String) {
        pauseSuffix = suffix
    }

    func waitForPause() async {
        if suspended != nil { return }
        await withCheckedContinuation { observer = $0 }
    }

    func resume() {
        suspended?.resume()
        suspended = nil
    }

    func data(for request: URLRequest) async throws -> Data {
        requests.append(request)
        guard let url = request.url else { throw ConnectionError.invalidResponse }
        let path = url.path
        let response: Data
        if path.hasSuffix("/threads") {
            let list = refs.map { ["id": $0.0, "historyId": $0.1] }
            let obj: [String: Any] = list.isEmpty ? ["resultSizeEstimate": 0] : ["threads": list]
            response = try JSONSerialization.data(withJSONObject: obj)
        } else if path.contains("/threads/") {
            let id = String(url.lastPathComponent)
            guard let payload = payloads[id] else { throw ConnectionError.missing }
            response = payload
        } else if path.hasSuffix("/batchModify") {
            response = Data()
        } else if path.hasSuffix("/systemone") {
            response = FixtureMail.decision
        } else if path.hasSuffix("/chat/completions") {
            let body = String(decoding: request.httpBody ?? Data(), as: UTF8.self)
            if let (_, reply) = chatDecisions.first(where: { body.contains($0.key) }) {
                response = try JSONSerialization.data(withJSONObject: ["choices": [["message": ["content": reply]]]])
            } else {
                response = FixtureMail.chatDecision
            }
        } else {
            throw ConnectionError.invalidEndpoint
        }
        if let pauseSuffix, path.hasSuffix(pauseSuffix) {
            self.pauseSuffix = nil
            await withCheckedContinuation { continuation in
                suspended = continuation
                observer?.resume()
                observer = nil
            }
        }
        return response
    }
}
