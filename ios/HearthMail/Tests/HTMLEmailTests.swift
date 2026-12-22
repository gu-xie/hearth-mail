import XCTest
@testable import HearthMail

final class HTMLEmailTests: XCTestCase {
    func testMultipartAlternativePreservesBothPlainTextAndRichHTML() throws {
        // Mirrors real transactional emails (e.g., banks/alerts) that include a noisy
        // text/plain markdown-like fallback alongside a full text/html part.
        let plainFallback = """
        How holidays affect transactions
        --
        [
        [Example Bank]
        ](https://notify.example.com/holiday)
        Deposits will be affected by the upcoming holiday.
        """
        let htmlPart = """
        <!doctype html>
        <html>
        <head><style>.hero { background: #003b70; color: #fff; padding: 16px; }</style></head>
        <body>
          <table width="600">
            <tr><td class="hero"><h1>Example Bank</h1></td></tr>
            <tr><td><p>Deposits will be affected by the upcoming holiday.</p></td></tr>
          </table>
        </body>
        </html>
        """
        let payload: [String: Any] = [
            "id": "t-bank",
            "historyId": "900",
            "messages": [[
                "id": "m-bank-1",
                "labelIds": ["INBOX", "UNREAD"],
                "internalDate": "1797412000000",
                "snippet": "How holidays affect transactions",
                "payload": [
                    "mimeType": "multipart/alternative",
                    "headers": [
                        ["name": "From", "value": "Example Bank <notify@example.com>"],
                        ["name": "To", "value": "reader@example.com"],
                        ["name": "Subject", "value": "Holiday schedule"]
                    ],
                    "parts": [
                        [
                            "partId": "0",
                            "mimeType": "text/plain",
                            "body": ["data": FixtureMail.encoded(plainFallback)]
                        ],
                        [
                            "partId": "1",
                            "mimeType": "text/html",
                            "body": ["data": FixtureMail.encoded(htmlPart)]
                        ]
                    ]
                ]
            ]]
        ]

        let data = try JSONSerialization.data(withJSONObject: payload)
        let decoded = try JSONDecoder().decode(GmailThread.self, from: data)
        let thread = try XCTUnwrap(decoded.mail(now: Date(timeIntervalSince1970: 1797413000)))
        let msg = try XCTUnwrap(thread.messages.first)

        XCTAssertTrue(msg.body.contains("How holidays affect transactions"))
        let html = try XCTUnwrap(msg.htmlBody)
        XCTAssertTrue(html.contains("<table width=\"600\">"))
        XCTAssertTrue(html.contains("<h1>Example Bank</h1>"))
        XCTAssertEqual(thread.gmail?.contentVersion, GmailThreadState.currentContentVersion)
    }

    func testMultipartRelatedExtractsInlineCIDImagesAndExcludesFromFileAttachments() throws {
        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        let pngBase64URL = pngBytes.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let htmlPart = "<p>Hello <img src=\"cid:logo@example.com\" alt=\"Logo\"> <img src=\"cid:banner@example.com\"></p>"

        let payload: [String: Any] = [
            "id": "t-cid",
            "historyId": "901",
            "messages": [[
                "id": "m-cid-1",
                "labelIds": ["INBOX"],
                "internalDate": "1797412000000",
                "snippet": "Hello",
                "payload": [
                    "mimeType": "multipart/related",
                    "headers": [
                        ["name": "From", "value": "Sender <sender@example.com>"],
                        ["name": "To", "value": "reader@example.com"],
                        ["name": "Subject", "value": "Inline logo"]
                    ],
                    "parts": [
                        [
                            "partId": "0",
                            "mimeType": "text/html",
                            "body": ["data": FixtureMail.encoded(htmlPart)]
                        ],
                        [
                            "partId": "1",
                            "mimeType": "image/png",
                            "filename": "logo.png",
                            "headers": [
                                ["name": "Content-ID", "value": "<logo@example.com>"],
                                ["name": "Content-Disposition", "value": "inline; filename=\"logo.png\""]
                            ],
                            "body": ["data": pngBase64URL, "size": pngBytes.count]
                        ],
                        [
                            "partId": "2",
                            "mimeType": "image/jpeg",
                            "filename": "banner.jpg",
                            "headers": [
                                ["name": "Content-ID", "value": "<banner@example.com>"],
                                ["name": "Content-Disposition", "value": "inline"]
                            ],
                            "body": ["attachmentId": "att-inline-banner", "size": 2048]
                        ],
                        [
                            "partId": "3",
                            "mimeType": "application/pdf",
                            "filename": "statement.pdf",
                            "headers": [
                                ["name": "Content-Disposition", "value": "attachment; filename=\"statement.pdf\""]
                            ],
                            "body": ["attachmentId": "att-pdf-1", "size": 4096]
                        ]
                    ]
                ]
            ]]
        ]

        let data = try JSONSerialization.data(withJSONObject: payload)
        let decoded = try JSONDecoder().decode(GmailThread.self, from: data)
        let thread = try XCTUnwrap(decoded.mail(now: Date(timeIntervalSince1970: 1797413000)))
        let msg = try XCTUnwrap(thread.messages.first)

        XCTAssertEqual(msg.inlineImages["logo@example.com"], "data:image/png;base64,\(pngBytes.base64EncodedString())")
        XCTAssertEqual(msg.inlineAttachments.count, 1)
        XCTAssertEqual(msg.inlineAttachments.first?.cid, "banner@example.com")
        XCTAssertEqual(msg.inlineAttachments.first?.attachmentId, "att-inline-banner")
        XCTAssertEqual(msg.attachments.map(\.filename), ["statement.pdf"])
    }

    func testSanitizerStripsScriptsEventHandlersFormsAndUnsafeURLs() {
        let dirty = """
        <html>
        <head>
          <meta http-equiv="refresh" content="0;url=https://evil.example.com">
          <link rel="stylesheet" href="https://evil.example.com/track.css">
          <base href="https://evil.example.com/">
          <script>alert('xss')</script>
          <style>
            @import url('https://evil.example.com/font.css');
            .panel { position: fixed; min-height: 100vh; color: #222; }
          </style>
        </head>
        <body onload="steal()" bgcolor="#ffffff">
          <div onclick="bad()" onmouseover="bad2()">
            <a href="javascript:alert(1)" target="_blank" ping="https://evil.example.com/p">Bad JS</a>
            <a href="https://safe.example.com/ok" target="_blank">Safe Link</a>
            <a href="mailto:help@example.com">Mail</a>
            <iframe src="https://evil.example.com/frame">secret</iframe>
            <form action="https://evil.example.com/phish"><input type="password"></form>
            <img src="data:image/svg+xml;base64,PHN2Zy8+" onerror="xss()">
          </div>
        </body>
        </html>
        """

        let prepared = HTMLEmailSanitizer.prepare(rawHTML: dirty, allowRemoteImages: true, palette: .light)
        let doc = prepared.documentHTML

        XCTAssertFalse(doc.contains("alert('xss')"))
        XCTAssertFalse(doc.contains("<script"))
        XCTAssertFalse(doc.contains("<iframe"))
        XCTAssertFalse(doc.contains("<form"))
        XCTAssertFalse(doc.contains("<input"))
        XCTAssertFalse(doc.contains("<base "))
        XCTAssertFalse(doc.contains("<link "))
        XCTAssertFalse(doc.contains("http-equiv=\"refresh\""))
        XCTAssertFalse(doc.contains("onclick"))
        XCTAssertFalse(doc.contains("onmouseover"))
        XCTAssertFalse(doc.contains("onload"))
        XCTAssertFalse(doc.contains("onerror"))
        XCTAssertFalse(doc.contains("javascript:"))
        XCTAssertFalse(doc.contains("data:image/svg+xml"))
        XCTAssertFalse(doc.contains("@import"))
        XCTAssertFalse(doc.contains("100vh"))
        XCTAssertFalse(doc.contains("position: fixed"))
        XCTAssertTrue(doc.contains("position: static"))
        XCTAssertTrue(doc.contains("min-height: 0"))
        XCTAssertTrue(doc.contains("href=\"https://safe.example.com/ok\""))
        XCTAssertTrue(doc.contains("href=\"mailto:help@example.com\""))
        XCTAssertTrue(doc.contains("script-src 'none'"))
        XCTAssertTrue(doc.contains("referrer\" content=\"no-referrer\""))
    }

    func testSanitizerBlocksAndCountsRemoteImagesAndResolvesCID() {
        let pngDataURI = "data:image/png;base64,iVBORw0KGgo="
        let html = """
        <p>
          <img src="https://cdn.example.com/hero.png" style="display:block">
          <img src="https://track.example.com/pixel.gif" width="1" height="1">
          <img src="cid:logo@example.com">
          <img src="cid:missing@example.com">
        </p>
        """

        let blocked = HTMLEmailSanitizer.prepare(
            rawHTML: html,
            allowRemoteImages: false,
            inlineImages: ["<logo@example.com>": pngDataURI],
            palette: .light
        )
        XCTAssertEqual(blocked.blockedRemoteImages, 2)
        XCTAssertFalse(blocked.documentHTML.contains("cdn.example.com"))
        XCTAssertFalse(blocked.documentHTML.contains("track.example.com"))
        XCTAssertTrue(blocked.documentHTML.contains("img-src data:;"))
        XCTAssertTrue(blocked.documentHTML.contains(pngDataURI))

        let allowed = HTMLEmailSanitizer.prepare(
            rawHTML: html,
            allowRemoteImages: true,
            inlineImages: ["logo@example.com": pngDataURI],
            palette: .light
        )
        XCTAssertEqual(allowed.blockedRemoteImages, 0)
        XCTAssertTrue(allowed.documentHTML.contains("https://cdn.example.com/hero.png"))
        XCTAssertTrue(allowed.documentHTML.contains("referrerpolicy=\"no-referrer\""))
        XCTAssertTrue(allowed.documentHTML.contains("img-src data: https: http:;"))
    }

    func testDarkModeFramingDistinguishesSimpleDarkAwareAndRichLightHTML() {
        let simpleHTML = "<p>Hi there, see you at <b>3pm</b>.</p>"
        let simplePrepared = HTMLEmailSanitizer.prepare(rawHTML: simpleHTML, allowRemoteImages: true, palette: .dark)
        XCTAssertFalse(simplePrepared.usesLightPaperInDarkMode)

        let richLightHTML = "<table bgcolor=\"#ffffff\"><tr><td style=\"color:#222\">Statement</td></tr></table>"
        let richLightPrepared = HTMLEmailSanitizer.prepare(rawHTML: richLightHTML, allowRemoteImages: true, palette: .dark)
        XCTAssertTrue(richLightPrepared.usesLightPaperInDarkMode)

        let darkAwareHTML = """
        <meta name="color-scheme" content="light dark">
        <style>@media (prefers-color-scheme: dark) { body { background: #111; color: #eee; } }</style>
        <table><tr><td>Dark aware</td></tr></table>
        """
        let darkAwarePrepared = HTMLEmailSanitizer.prepare(rawHTML: darkAwareHTML, allowRemoteImages: true, palette: .dark)
        XCTAssertFalse(darkAwarePrepared.usesLightPaperInDarkMode)
    }

    func testLegacyCacheWithoutContentVersionRefetchesHTMLOnNextSync() async throws {
        actor UpgradeTransport: HTTPTransport {
            var threadGetCount = 0
            func data(for request: URLRequest) async throws -> Data {
                guard let url = request.url else { throw ConnectionError.invalidResponse }
                if url.path.hasSuffix("/threads") {
                    return Data(#"{"threads":[{"id":"t1","historyId":"10"}]}"#.utf8)
                }
                if url.path.hasSuffix("/threads/t1") {
                    threadGetCount += 1
                    let msg: [String: Any] = [
                        "id": "m1",
                        "labelIds": ["INBOX"],
                        "internalDate": "1797411600000",
                        "snippet": "Receipt",
                        "payload": [
                            "mimeType": "multipart/alternative",
                            "headers": [
                                ["name": "From", "value": "Shop <shop@example.com>"],
                                ["name": "Subject", "value": "Receipt"]
                            ],
                            "parts": [
                                ["partId": "0", "mimeType": "text/plain", "body": ["data": FixtureMail.encoded("Plain")]],
                                ["partId": "1", "mimeType": "text/html", "body": ["data": FixtureMail.encoded("<p><b>HTML Receipt</b></p>")]]
                            ]
                        ]
                    ]
                    return try JSONSerialization.data(withJSONObject: ["id": "t1", "historyId": "10", "messages": [msg]])
                }
                throw ConnectionError.invalidEndpoint
            }
        }

        // Simulate a thread cached by build 9 (same historyID "10", reply present, contentVersion == nil, htmlBody == nil).
        var legacy = MailThread(
            id: "t1",
            accountId: "google",
            senderName: "Shop",
            senderEmail: "shop@example.com",
            subject: "Receipt",
            preview: "Receipt",
            timestampLabel: "9:00",
            ageDays: 0,
            category: .receipts,
            classificationReason: "Gmail category",
            messages: [
                ThreadMessage(id: "m1", senderName: "Shop", recipientSummary: "", timestampLabel: "9:00", body: "Plain")
            ]
        )
        legacy.gmail = GmailThreadState(
            historyID: "10",
            received: Date(timeIntervalSince1970: 1797411600),
            inboxIDs: ["m1"],
            unreadIDs: [],
            starredIDs: [],
            reply: GmailReply(subject: "Receipt", replyTo: "", messageID: "", references: ""),
            remoteThreadID: "t1",
            contentVersion: nil
        )

        let transport = UpgradeTransport()
        let client = GmailClient(transport: transport)

        // First fetch must bypass legacy cache to populate htmlBody.
        let upgradedPage = try await client.fetch(token: "tok", limit: 25, cached: [legacy])
        let upgraded = try XCTUnwrap(upgradedPage.threads.first)
        XCTAssertEqual(upgraded.messages.first?.htmlBody, "<p><b>HTML Receipt</b></p>")
        XCTAssertEqual(upgraded.gmail?.contentVersion, GmailThreadState.currentContentVersion)
        let fetchesAfterUpgrade = await transport.threadGetCount
        XCTAssertEqual(fetchesAfterUpgrade, 1)

        // Second fetch with the upgraded thread must hit cache cleanly.
        _ = try await client.fetch(token: "tok", limit: 25, cached: [upgraded])
        let fetchesAfterSecond = await transport.threadGetCount
        XCTAssertEqual(fetchesAfterSecond, 1)
    }

    func testBackwardCompatibleCodableDefaultsForSettingsAndMessages() throws {
        let legacySettingsJSON = Data("""
        {
          "defaultAccountId": "personal",
          "swipeDirection": "rightArchives",
          "notifications": "peopleOnly",
          "readingTextSize": "standard",
          "defaultCalendarMode": "threeDays",
          "automaticSorting": true,
          "theme": "dark"
        }
        """.utf8)
        let decodedSettings = try JSONDecoder().decode(AppSettings.self, from: legacySettingsJSON)
        XCTAssertEqual(decodedSettings.theme, .dark)
        XCTAssertTrue(decodedSettings.loadRemoteImages)

        let legacyMessageJSON = Data("""
        {
          "id": "m-old",
          "senderName": "Maya",
          "recipientSummary": "To you",
          "timestampLabel": "9:00",
          "body": "Hello"
        }
        """.utf8)
        let decodedMessage = try JSONDecoder().decode(ThreadMessage.self, from: legacyMessageJSON)
        XCTAssertNil(decodedMessage.htmlBody)
        XCTAssertTrue(decodedMessage.inlineImages.isEmpty)
        XCTAssertTrue(decodedMessage.inlineAttachments.isEmpty)
    }

    func testInlineNamedAndMultipartMixedHTMLPartsAreExtractedWhileExplicitAttachmentsStayExcluded() throws {
        let payload: [String: Any] = [
            "id": "t-apple-mail",
            "historyId": "902",
            "messages": [[
                "id": "m-apple-1",
                "labelIds": ["INBOX"],
                "internalDate": "1797412000000",
                "snippet": "Part one Part two",
                "payload": [
                    "mimeType": "multipart/mixed",
                    "headers": [
                        ["name": "From", "value": "Sender <sender@example.com>"],
                        ["name": "To", "value": "reader@example.com"],
                        ["name": "Subject", "value": "Split HTML"]
                    ],
                    "parts": [
                        [
                            "partId": "0",
                            "filename": "message.html",
                            "mimeType": "text/html; charset=utf-8",
                            "headers": [
                                ["name": "Content-Disposition", "value": "inline; filename=\"message.html\""]
                            ],
                            "body": ["data": FixtureMail.encoded("<p>Part one</p>")]
                        ],
                        [
                            "partId": "1",
                            "mimeType": "text/html",
                            "body": ["data": FixtureMail.encoded("<p>Part two</p>")]
                        ],
                        [
                            "partId": "2",
                            "filename": "report.html",
                            "mimeType": "text/html",
                            "headers": [
                                ["name": "Content-Disposition", "value": "attachment; filename=\"report.html\""]
                            ],
                            "body": ["data": FixtureMail.encoded("<p>Attached report should not render inline</p>")]
                        ]
                    ]
                ]
            ]]
        ]

        let data = try JSONSerialization.data(withJSONObject: payload)
        let decoded = try JSONDecoder().decode(GmailThread.self, from: data)
        let thread = try XCTUnwrap(decoded.mail(now: Date(timeIntervalSince1970: 1797413000)))
        let html = try XCTUnwrap(thread.messages.first?.htmlBody)

        XCTAssertTrue(html.contains("<p>Part one</p>"))
        XCTAssertTrue(html.contains("<p>Part two</p>"))
        XCTAssertFalse(html.contains("Attached report should not render inline"))
        XCTAssertEqual(thread.messages.first?.attachments.map(\.filename), ["report.html"])
    }

    func testSanitizerUnwrapsFormAndButtonContainersWhileKeepingContentAndNeutralizingBodyClip() {
        let html = """
        <html>
        <body style="height: 100% !important; overflow: hidden !important; background-color: #ffffff;">
          <form action="https://evil.example.com/submit">
            <p>Confirm your appointment</p>
            <input type="hidden" name="token" value="secret">
            <a href="https://safe.example.com/confirm"><button type="submit">Confirm now</button></a>
          </form>
        </body>
        </html>
        """

        let prepared = HTMLEmailSanitizer.prepare(rawHTML: html, allowRemoteImages: false, palette: .light)
        let doc = prepared.documentHTML

        XCTAssertFalse(doc.contains("<form"))
        XCTAssertFalse(doc.contains("<button"))
        XCTAssertFalse(doc.contains("<input"))
        XCTAssertFalse(doc.contains("evil.example.com"))
        XCTAssertTrue(doc.contains("Confirm your appointment"))
        XCTAssertTrue(doc.contains("Confirm now"))
        XCTAssertTrue(doc.contains("href=\"https://safe.example.com/confirm\""))
        XCTAssertTrue(doc.contains("#hearth-root"))
        XCTAssertTrue(doc.contains("overflow: visible !important"))
        XCTAssertFalse(doc.contains("overflow: hidden !important"))
        XCTAssertFalse(doc.contains("height: 100% !important"))
        XCTAssertTrue(doc.contains("background-color: #ffffff"))
    }

    @MainActor
    func testOnDemandHydrationUpgradesArchivedLegacyThreadToHTMLWithoutUnarchiving() async throws {
        let f = ConnectionFixture()
        let app = await f.ready()
        await app.calendarWorker?.value

        var archivedLegacy = MailThread(
            id: "archived1",
            accountId: f.identity.user.mailboxID,
            senderName: "Billing",
            senderEmail: "billing@example.com",
            subject: "Old invoice",
            preview: "Invoice #12",
            timestampLabel: "Dec 10",
            ageDays: 6,
            category: .receipts,
            classificationReason: "Gmail category",
            isArchived: true,
            messages: [
                ThreadMessage(id: "m-arch-1", senderName: "Billing", recipientSummary: "To you", timestampLabel: "Dec 10", body: "Plain invoice")
            ]
        )
        archivedLegacy.gmail = GmailThreadState(
            historyID: "55",
            received: Date(timeIntervalSince1970: 1797000000),
            inboxIDs: [],
            unreadIDs: [],
            starredIDs: [],
            remoteThreadID: "archived1",
            contentVersion: nil
        )
        app.threads.append(archivedLegacy)

        let hydratedPayload: [String: Any] = [
            "id": "archived1",
            "historyId": "55",
            "messages": [[
                "id": "m-arch-1",
                "labelIds": [],
                "internalDate": "1797000000000",
                "snippet": "Invoice #12",
                "payload": [
                    "mimeType": "multipart/alternative",
                    "headers": [
                        ["name": "From", "value": "Billing <billing@example.com>"],
                        ["name": "Subject", "value": "Old invoice"]
                    ],
                    "parts": [
                        ["partId": "0", "mimeType": "text/plain", "body": ["data": FixtureMail.encoded("Plain invoice")]],
                        ["partId": "1", "mimeType": "text/html", "body": ["data": FixtureMail.encoded("<table><tr><td><b>HTML Invoice #12</b></td></tr></table>")]]
                    ]
                ]
            ]]
        ]
        await f.transport.respond(try JSONSerialization.data(withJSONObject: hydratedPayload))

        await app.hydrateThreadHTMLIfNeeded(threadID: "archived1")

        let upgraded = try XCTUnwrap(app.thread(byId: "archived1"))
        XCTAssertTrue(upgraded.isArchived)
        XCTAssertEqual(upgraded.gmail?.contentVersion, GmailThreadState.currentContentVersion)
        XCTAssertEqual(upgraded.messages.first?.htmlBody, "<table><tr><td><b>HTML Invoice #12</b></td></tr></table>")
    }
}
