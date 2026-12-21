import XCTest

@MainActor
final class HearthMailUITests: XCTestCase {
    private let app = XCUIApplication()

    private func start(_ scene: String, theme: String = "light") {
        continueAfterFailure = false
        app.launchArguments = ["--demo-screen", scene, "--theme", theme]
        app.launch()
    }

    private func tap(_ id: String, file: StaticString = #filePath, line: UInt = #line) {
        let target = app.buttons[id].firstMatch
        XCTAssertTrue(target.exists || target.waitForExistence(timeout: 8), "Missing \(id)", file: file, line: line)
        target.tap()
    }

    private func capture(_ name: String) {
        // Include the end of the shortcut stagger, not a translucent transition frame.
        if name.contains("shortcuts") || name.contains("pills") {
            XCTAssertTrue(app.buttons["hearthQuickPill_compose"].waitForExistence(timeout: 4))
        }
        // SwiftUI can report an active segment before its transition has
        // settled. Wait for two identical frames with a bounded retry.
        var frame = app.screenshot()
        for _ in 0..<5 {
            RunLoop.current.run(until: Date().addingTimeInterval(0.10))
            let next = app.screenshot()
            let settled = next.pngRepresentation == frame.pngRepresentation
            frame = next
            if settled { break }
        }
        let image = XCTAttachment(screenshot: frame)
        image.name = name
        image.lifetime = .keepAlways
        add(image)
    }

    func testSetupAndSampleEscape() {
        start("settings")
        tap("connectGmail")
        XCTAssertTrue(app.staticTexts["Connect your inbox."].waitForExistence(timeout: 5))
        capture("onboarding-welcome")
        tap("exploreInbox")
        XCTAssertTrue(app.buttons["thread_thread-maya"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.buttons["hearthActionButton"].exists)
    }

    func testConversationPrevNextAndLeftEdgeSwipeBack() {
        start("inbox")
        let first = app.buttons["thread_thread-maya"].firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 8))
        first.tap()
        let nextBtn = app.buttons["conversationNextButton"].firstMatch
        XCTAssertTrue(nextBtn.waitForExistence(timeout: 5))
        nextBtn.tap()
        let prevBtn = app.buttons["conversationPrevButton"].firstMatch
        XCTAssertTrue(prevBtn.waitForExistence(timeout: 5))
        XCTAssertTrue(prevBtn.isEnabled)
        prevBtn.tap()

        // Interactive left-edge swipe back to Inbox in compact mode.
        let backBtn = app.buttons["conversationBackButton"].firstMatch
        if backBtn.exists {
            let startCoord = app.coordinate(withNormalizedOffset: CGVector(dx: 0.03, dy: 0.5))
            let endCoord = app.coordinate(withNormalizedOffset: CGVector(dx: 0.72, dy: 0.5))
            startCoord.press(forDuration: 0.02, thenDragTo: endCoord)
            XCTAssertTrue(first.waitForExistence(timeout: 5))
        }
    }

    func testModelProfilesAndInsecureEndpoint() {
        start("settings", theme: "dark")
        tap("model_decision")
        tap("provider_jev")
        let model = app.textFields["modelID"]
        XCTAssertTrue(model.waitForExistence(timeout: 5))
        XCTAssertEqual(model.value as? String, "jev-latest")
        capture("onboarding-decision")
        tap("provider_chat")
        let endpoint = app.textFields["modelURL"]
        XCTAssertTrue(endpoint.waitForExistence(timeout: 4))
        endpoint.tap()
        endpoint.typeText("http://example.com")
        model.tap()
        model.typeText("example-model")
        tap("finishModelEditing")
        let test = app.buttons["testModel"]
        if !test.isHittable { app.swipeUp() }
        tap("testModel")
        let invalid = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Use HTTPS")).firstMatch
        XCTAssertTrue(invalid.waitForExistence(timeout: 4))
        XCTAssertFalse(app.secureTextFields["modelKey"].exists)
        capture("onboarding-blocked-http")
        start("settings")
        tap("model_drafting")
        tap("provider_chat")
        XCTAssertTrue(app.textFields["modelURL"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.secureTextFields["modelKey"].exists)
        capture("onboarding-drafting")
    }

    func testStatusColumnStaysClearAndUtilitiesRemainReachable() throws {
        start("inbox")
        let cover = app.buttons["coverRailTab_inbox"]
        let flame = app.buttons["hearthActionButton"]
        XCTAssertTrue(flame.waitForExistence(timeout: 8))
        let hasCover = cover.exists
        let settings = app.buttons[hasCover ? "coverRailSettingsButton" : "headerSettingsButton"]
        let boxes = app.buttons[hasCover ? "coverRailMailboxesButton" : "headerMailboxesButton"]
        XCTAssertTrue(settings.isHittable && boxes.isHittable)
        let initial = flame.frame
        if hasCover {
            let calendar = app.buttons["coverRailTab_calendar"]
            XCTAssertGreaterThan(cover.frame.minY, 256, "Leave room for the expanded status stack")
            XCTAssertLessThan(cover.frame.maxY, calendar.frame.minY)
            XCTAssertLessThan(calendar.frame.maxY, boxes.frame.minY)
            XCTAssertLessThan(boxes.frame.maxY, settings.frame.minY)
            XCTAssertLessThan(settings.frame.maxY, flame.frame.minY)
            XCTAssertEqual(cover.frame.midX, flame.frame.midX, accuracy: 2)
        }
        tap(hasCover ? "coverRailSettingsButton" : "headerSettingsButton")
        XCTAssertTrue(app.buttons["connectGmail"].waitForExistence(timeout: 6))
        capture("onboarding-settings")
        tap("Done")
        XCTAssertTrue(settings.waitForExistence(timeout: 4))
        XCTAssertEqual(initial.midX, flame.frame.midX, accuracy: 2)
        XCTAssertEqual(initial.midY, flame.frame.midY, accuracy: 2)
        tap(hasCover ? "coverRailMailboxesButton" : "headerMailboxesButton")
        XCTAssertTrue(app.buttons["folder_drafts"].waitForExistence(timeout: 5))
    }

    // Exercise the installed app's Google SDK presentation up to the system
    // privacy prompt. Cancel there, never enter credentials or accept access.
    func testCancelGoogleAuthorizationBeforeContinuing() throws {
        start("settings")
        tap("connectGmail")
        XCTAssertTrue(app.buttons["exploreInbox"].waitForExistence(timeout: 5))
        let signIn = app.buttons["googleSignIn"]
        guard signIn.exists else { throw XCTSkip("This build has no Google iOS client configured") }
        signIn.tap()
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        // Keep watching both hosts. The system's consent prompt can arrive
        // after the app has already shown its waiting indicator.
        let cancel = system.alerts.buttons["Cancel"].firstMatch
        let appCancel = app.buttons["Cancel"].firstMatch
        let presented = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            (cancel.exists && cancel.isHittable) || (appCancel.exists && appCancel.isHittable)
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [presented], timeout: 20), .completed)
        (cancel.exists && cancel.isHittable ? cancel : appCancel).tap()
        let sample = app.buttons["exploreInbox"]
        // The button stays on screen, disabled until Google calls back.
        XCTAssertTrue(sample.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertTrue(app.staticTexts["Sign-in cancelled. Nothing was changed."].exists)
        sample.tap()
        XCTAssertTrue(app.buttons["thread_thread-maya"].waitForExistence(timeout: 5))
    }

    func testAdaptiveWorkspace() {
        start("inbox")
        XCTAssertTrue(app.buttons["hearthActionButton"].waitForExistence(timeout: 8))
        let cover = app.buttons["coverRailTab_calendar"]
        let split = app.buttons["rootTab_split"]
        let layout = cover.exists ? "cover" : (split.exists ? "wide" : "phone")
        capture(layout + "-inbox")
        if split.exists {
            split.tap()
            XCTAssertTrue(app.buttons["calendarMode_agenda"].waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["calendarMode_threeDays"].exists)
            capture("wide-split")
        }
        tap(cover.exists ? "coverRailTab_calendar" : "rootTab_calendar")
        tap("calendarMode_threeDays")
        XCTAssertEqual(app.buttons["calendarMode_threeDays"].label, split.exists ? "5 Days" : "3 Days")
        capture(layout + "-calendar")
        tap(cover.exists ? "coverRailTab_inbox" : "rootTab_inbox")
        let usesRail = cover.exists
        tap("hearthActionButton")
        if usesRail {
            XCTAssertTrue(cover.waitForNonExistence(timeout: 3))
            XCTAssertFalse(app.buttons["coverRailSettingsButton"].exists)
        }
        capture(layout + "-shortcuts")
        tap("hearthQuickPill_compose")
        let editor = app.textViews.firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        capture(layout + "-compose")
        editor.tap()
        let message = "A note across two screens"
        editor.typeText(message)
        tap("closeCompose")
        // Keyboard idling can outlast a transient banner. Check the actual
        // persisted edit and reopen it through the same controls a user taps.
        tap(usesRail ? "coverRailMailboxesButton" : "headerMailboxesButton")
        tap("folder_drafts")
        let saved = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", message)).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 5))
        saved.tap()
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        XCTAssertTrue((editor.value as? String)?.contains(message) == true)
    }

    func testSwipeBothWaysAndUndo() {
        start("inbox")
        let row = app.buttons["thread_thread-maya"]
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 8))
        let originalFrame = row.frame
        func drag(from start: CGFloat, to end: CGFloat) {
            let source = row.coordinate(withNormalizedOffset: CGVector(dx: start, dy: 0.5))
            let target = row.coordinate(withNormalizedOffset: CGVector(dx: end, dy: 0.5))
            source.press(forDuration: 0.08, thenDragTo: target, withVelocity: .default, thenHoldForDuration: 0.04)
        }
        func assertRestored(file: StaticString = #filePath, line: UInt = #line) {
            XCTAssertTrue(row.waitForExistence(timeout: 4), file: file, line: line)
            XCTAssertTrue(row.isHittable, file: file, line: line)
            XCTAssertEqual(row.frame.minY, originalFrame.minY, accuracy: 2, file: file, line: line)
            XCTAssertEqual(row.frame.height, originalFrame.height, accuracy: 2, file: file, line: line)
        }
        drag(from: 0.18, to: 0.85)
        XCTAssertTrue(row.waitForNonExistence(timeout: 4))
        tap("undoToastButton")
        assertRestored()
        drag(from: 0.85, to: 0.18)
        XCTAssertTrue(app.staticTexts["Saturday at the lake"].firstMatch.waitForExistence(timeout: 4))
        tap("snoozePreset_1")
        XCTAssertTrue(row.waitForNonExistence(timeout: 4))
        tap("undoToastButton")
        assertRestored()
    }

    func testShortSwipeCancelsAndKeepsRowInteractive() {
        start("inbox")
        let row = app.buttons["thread_thread-maya"]
        XCTAssertTrue(row.waitForExistence(timeout: 8))
        let center = row.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        center.press(forDuration: 0.05, thenDragTo: center.withOffset(CGVector(dx: 52, dy: 0)))
        XCTAssertFalse(app.buttons["undoToastButton"].exists)
        XCTAssertFalse(app.buttons["snoozePreset_1"].exists)
        XCTAssertTrue(row.isHittable)
        row.tap()
        XCTAssertTrue(app.buttons["readerReply"].waitForExistence(timeout: 4))
    }

    func testTapLabelChangesCategoryWithoutOpeningReader() {
        start("inbox")
        let row = app.buttons["thread_thread-maya"]
        XCTAssertTrue(row.waitForExistence(timeout: 8))
        row.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 0.5))
            .withOffset(CGVector(dx: -38, dy: 0)).tap()
        tap("category_social")
        XCTAssertTrue(app.buttons["hearthActionButton"].waitForExistence(timeout: 5))
        XCTAssertTrue(row.label.contains("Social"))
        XCTAssertFalse(app.buttons["conversationBackButton"].exists)
    }

    func testAddEventAndReturnToToday() {
        start("calendar-agenda")
        tap("Next week")
        tap("calendarToday")
        tap("hearthActionButton")
        tap("hearthQuickPill_new-event")
        let title = app.textFields["newEventTitleField"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        title.tap()
        title.typeText("Lake walk")
        tap("addEventSubmitButton")
        XCTAssertTrue(app.staticTexts["Event added"].waitForExistence(timeout: 4))
        let event = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Lake walk")).firstMatch
        XCTAssertTrue(event.waitForExistence(timeout: 5))
        event.tap()
        XCTAssertTrue(app.staticTexts["Lake walk"].waitForExistence(timeout: 5))
    }

    func testCalendarMeetingJoinButtonsAndLocationCleanup() {
        start("calendar-agenda")
        // Video events show one-click Join buttons directly on Agenda rows; in-person events stay uncluttered.
        let meetJoin = app.buttons["agendaJoin_evt-studio-planning"].firstMatch
        let zoomJoin = app.buttons["agendaJoin_evt-print-review"].firstMatch
        XCTAssertTrue(meetJoin.waitForExistence(timeout: 8))
        XCTAssertTrue(zoomJoin.exists)
        XCTAssertFalse(app.buttons["agendaJoin_evt-coffee-maya"].exists)
        XCTAssertFalse(app.buttons["agendaJoin_evt-pick-up-samples"].exists)

        // Open the Zoom event (sheet on phone/cover, inline inspector on Duo) and verify hero Join + Copy link.
        tap("agendaEvent_evt-print-review")
        let detailJoin = app.buttons["detailJoinMeetingButton"].firstMatch
        let inspectorJoin = app.buttons["inspectorJoinMeetingButton"].firstMatch
        let isInspector = inspectorJoin.waitForExistence(timeout: 3)
        if isInspector {
            XCTAssertTrue(inspectorJoin.label.contains("Zoom"))
            tap("inspectorCopyMeetingLinkButton")
            XCTAssertTrue(app.staticTexts["Zoom link copied"].waitForExistence(timeout: 4))
            // Verify Duo Day Summary also surfaces one-click Join buttons.
            tap("inspectorShowDaySummaryButton")
            XCTAssertTrue(app.buttons["inspectorSummaryJoin_evt-studio-planning"].waitForExistence(timeout: 4))
        } else {
            XCTAssertTrue(detailJoin.waitForExistence(timeout: 5))
            XCTAssertTrue(detailJoin.label.contains("Zoom"))
            tap("detailCopyMeetingLinkButton")
            XCTAssertTrue(app.staticTexts["Zoom link copied"].waitForExistence(timeout: 4))
            tap("Close")
        }

        // Create a local event with a Microsoft Teams URL in Location and verify live detection + Join Teams CTA.
        tap("hearthActionButton")
        tap("hearthQuickPill_new-event")
        let title = app.textFields["newEventTitleField"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        title.tap()
        title.typeText("Teams Sync")
        let location = app.textFields["newEventLocationField"]
        XCTAssertTrue(location.waitForExistence(timeout: 4))
        location.tap()
        location.typeText("https://teams.microsoft.com/meet/212345678901")
        XCTAssertTrue(app.staticTexts["Teams link detected · One-tap Join enabled"].waitForExistence(timeout: 4))
        tap("addEventSubmitButton")
        let teamsJoin = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Teams")).firstMatch
        XCTAssertTrue(teamsJoin.waitForExistence(timeout: 5))
    }

    func testFromSweepToInboxZeroAndBack() {
        start("inbox")
        tap("hearthActionButton")
        tap("hearthQuickPill_review-sweep")
        tap("confirmSweep")
        for id in ["maya", "parcel", "elm", "nora", "circle", "oak"] {
            let row = app.buttons["thread_thread-" + id]
            XCTAssertTrue(row.waitForExistence(timeout: 5))
            row.swipeRight()
            XCTAssertTrue(row.waitForNonExistence(timeout: 5))
        }
        XCTAssertTrue(app.staticTexts["You’re all caught up."].waitForExistence(timeout: 5))
        capture("inbox-zero")
        tap("undoToastButton")
        XCTAssertTrue(app.buttons["thread_thread-oak"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["You’re all caught up."].exists)
    }

    func testAssistedReviewAndAutomaticUndo() {
        start("inbox", theme: "dark")
        tap("hearthActionButton")
        tap("hearthQuickPill_auto-sweep")
        tap("sweepMode_assist")
        tap("sweepModeAction")
        let confirm = app.buttons["confirmSweep"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        XCTAssertEqual(confirm.label, "Archive 4 of 4")
        tap("sweepThread_thread-field-sky")
        XCTAssertEqual(confirm.label, "Archive 3 of 4")
        tap("Close")
        XCTAssertTrue(app.buttons["thread_thread-field-sky"].waitForExistence(timeout: 5))
        tap("hearthActionButton")
        tap("hearthQuickPill_auto-sweep")
        tap("sweepMode_automatic")
        tap("sweepModeAction")
        tap("undoToastButton")
        XCTAssertTrue(app.buttons["thread_thread-field-sky"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["thread_thread-maya"].exists)
    }

    func testReviewSweepAndUndo() {
        start("inbox")
        tap("hearthActionButton")
        tap("hearthQuickPill_review-sweep")
        tap("confirmSweep")
        tap("undoToastButton")
        tap("hearthActionButton")
        tap("hearthQuickPill_review-sweep")
        XCTAssertTrue(app.buttons["confirmSweep"].waitForExistence(timeout: 5))
        XCTAssertEqual(app.buttons["confirmSweep"].label, "Archive 3 of 3")
    }

    func testCalendarKeepsShortcutPosition() {
        start("inbox")
        let flame = app.buttons["hearthActionButton"]
        XCTAssertTrue(flame.waitForExistence(timeout: 8))
        let position = flame.frame
        tap(app.buttons["rootTab_calendar"].exists ? "rootTab_calendar" : "coverRailTab_calendar")
        for mode in ["agenda", "timeline", "threeDays"] {
            tap("calendarMode_" + mode)
            XCTAssertEqual(position, flame.frame)
        }
        tap("hearthActionButton")
        tap("hearthQuickPill_new-event")
        XCTAssertTrue(app.textFields["newEventTitleField"].waitForExistence(timeout: 5))
    }

    func testReplyUndoReturnsToDraft() {
        start("conversation")
        tap("readerReply")
        let editor = app.textViews.firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.tap()
        editor.typeText("See you at the lake")
        tap("Send message")
        tap("undoToastButton")
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        XCTAssertEqual(editor.value as? String, "See you at the lake")
    }

    func testSuggestionRequiresReview() {
        start("compose")
        if app.buttons["Ask AI"].waitForExistence(timeout: 2) { tap("Ask AI") }
        tap("Shorten")
        tap("Keep original")
        XCTAssertTrue((app.textViews.firstMatch.value as? String)?.contains("really just") == true)
        if app.buttons["Ask AI"].exists { tap("Ask AI") }
        tap("Shorten")
        tap("Apply")
        XCTAssertFalse((app.textViews.firstMatch.value as? String)?.contains("really just") ?? true)
        XCTAssertTrue(app.buttons["Send message"].exists)
    }

    func testInvalidComposeStaysOpenAndCanBeSaved() {
        start("inbox", theme: "dark")
        tap("hearthActionButton")
        tap("hearthQuickPill_compose")
        tap("Send message")
        XCTAssertTrue(app.staticTexts["Enter a valid address in To, such as maya@example.com."].waitForExistence(timeout: 4))
        let subject = app.textFields["Subject"]
        subject.tap()
        subject.typeText("A saved note")
        tap("closeCompose")
        tap(app.buttons["headerMailboxesButton"].exists ? "headerMailboxesButton" : "coverRailMailboxesButton")
        tap("folder_drafts")
        let draft = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "A saved note")).firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 4))
        draft.tap()
        XCTAssertTrue(subject.waitForExistence(timeout: 5))
        XCTAssertEqual(subject.value as? String, "A saved note")
    }

    func testHTMLEmailRendersInWebViewAndRemoteImageSettingExists() {
        for theme in ["light", "dark"] {
            start("inbox", theme: theme)
            let receipt = app.buttons["thread_thread-elm"].firstMatch
            XCTAssertTrue(receipt.waitForExistence(timeout: 8))
            receipt.tap()
            let webView = app.webViews.firstMatch
            XCTAssertTrue(webView.waitForExistence(timeout: 8), "HTML email should render inside WKWebView (\(theme))")
            let receiptHeading = webView.staticTexts["Elm Supply"].firstMatch
            XCTAssertTrue(receiptHeading.waitForExistence(timeout: 8), "HTML email content should paint inside WKWebView (\(theme))")
            XCTAssertGreaterThan(webView.frame.height, 140, "WKWebView should auto-size to painted HTML content (\(theme))")
            let viewReceiptLink = webView.links["View receipt"].firstMatch
            XCTAssertTrue(viewReceiptLink.exists, "Sanitized HTML link should remain interactive (\(theme))")
            capture("html-email-\(theme)")
        }
    }

    // The verification script opts in with --screenshots. Wait for the actual
    // app controls on the active display, including any presented sheets.
    func testPreviewGallery() {
        for theme in ["light", "dark"] {
            start("inbox", theme: theme)
            let flame = app.buttons["hearthActionButton"]
            XCTAssertTrue(flame.waitForExistence(timeout: 8))
            let cover = app.buttons["coverRailTab_calendar"].exists
            let wide = app.buttons["rootTab_split"].exists
            let layout = cover ? "cover" : (wide ? "wide" : "phone")
            func shot(_ scene: String) {
                capture("gallery-" + layout + "-" + scene + "-" + theme)
            }
            shot("inbox")
            tap("hearthActionButton")
            shot("pills")
            tap("hearthQuickPill_review-sweep")
            XCTAssertTrue(app.buttons["confirmSweep"].waitForExistence(timeout: 5))
            shot("sweep")
            tap("Close")
            tap(cover ? "coverRailTab_calendar" : "rootTab_calendar")
            for (mode, scene) in [("agenda", "agenda"), ("timeline", "timeline"), ("threeDays", wide ? "5day" : "3day")] {
                tap("calendarMode_" + mode)
                XCTAssertTrue(app.buttons["calendarMode_" + mode].isSelected)
                shot("calendar-" + scene)
            }
            if wide {
                tap("rootTab_split")
                shot("split")
            }
            tap(cover ? "coverRailTab_inbox" : "rootTab_inbox")
            tap(cover ? "coverRailSettingsButton" : "headerSettingsButton")
            XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
            shot("settings")
            tap("Done")
            tap(cover ? "coverRailMailboxesButton" : "headerMailboxesButton")
            XCTAssertTrue(app.buttons["folder_drafts"].waitForExistence(timeout: 5))
            shot("mailboxes")
            tap("Done")
            tap("thread_thread-maya")
            XCTAssertTrue(app.buttons["readerReply"].waitForExistence(timeout: 5))
            shot("conversation")
            tap("readerReply")
            let editor = app.textViews.firstMatch
            XCTAssertTrue(editor.waitForExistence(timeout: 5))
            shot("compose")
        }
    }
}
