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
        let held = store.unclassifiedForCurrentModel
        XCTAssertEqual(held, ["abc"])
        let old = store.profile(.decision).revision
        try store.configure(.decision, profile: ConnectionFixture.model(.systemOne), key: "")
        store.classifyDownloaded(Set(held), profileID: old)
        let requests = await f.transport.requests
        XCTAssertTrue(requests.allSatisfy { $0.url?.host == "gmail.googleapis.com" })
        store.classifyDownloaded(Set(held), profileID: store.profile(.decision).revision)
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
        XCTAssertTrue(requests.allSatisfy { $0.url?.host == "gmail.googleapis.com" })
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
}
