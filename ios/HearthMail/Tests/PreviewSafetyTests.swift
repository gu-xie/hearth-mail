import SwiftUI
import UIKit
import XCTest
@testable import HearthMail

@MainActor
final class PreviewSafetyTests: XCTestCase {
    func testAStaleSweepCannotCrossAccountsOrIgnoreDisabledRules() throws {
        let store = HearthAppStore()
        let preview = store.suggestedSweepThreads.map(\.id)
        XCTAssertEqual(preview.count, 3)
        store.selectedAccountId = "studio"
        let scoped = try XCTUnwrap(store.applySweep(threadIds: preview + preview))
        XCTAssertEqual(scoped.affectedThreadIds, ["thread-studio-north"])
        XCTAssertFalse(store.threads.contains { $0.accountId == "personal" && preview.contains($0.id) && $0.isArchived })
        store.undoHistory(id: scoped.id)
        store.selectedAccountId = nil
        for rule in store.sweepRules where rule.isEnabled { store.toggleSweepRule(id: rule.id) }
        XCTAssertNil(store.applySweep(threadIds: preview))
        XCTAssertTrue(store.threads.filter { preview.contains($0.id) }.allSatisfy(\.isInInbox))
    }

    func testAutomaticSweepRequiresAnExplicitModeChange() {
        let store = HearthAppStore()
        let original = store.threads
        for mode in [SweepMode.suggest, .assist] {
            store.sweepMode = mode
            XCTAssertNil(store.applySweep(threadIds: original.map(\.id), isAutomatic: true))
            XCTAssertNil(store.simulateNextDayAutoSweep())
            XCTAssertEqual(store.threads, original)
        }
        store.sweepMode = .automatic
        XCTAssertEqual(store.simulateNextDayAutoSweep()?.kind, .autoSweep)
        store.performToastUndo()
        XCTAssertEqual(Array(store.threads.prefix(original.count)), original)
    }

    func testAssistedDayOnlyStagesMatchesAndRespectsAccount() {
        let store = HearthAppStore()
        let original = store.threads
        store.sweepMode = .assist
        store.selectedAccountId = "studio"
        store.reviewSweepMatches()
        XCTAssertEqual(store.threads, original)
        XCTAssertEqual(store.suggestedSweepThreads.map(\.id), ["thread-studio-north"])
        store.selectedAccountId = nil
        store.reviewSweepMatches()
        store.reviewSweepMatches()
        XCTAssertEqual(store.presentedSheet, .reviewSweep)
        XCTAssertEqual(store.threads.count, original.count + 1)
        XCTAssertEqual(store.suggestedSweepThreads.count, 4)
        XCTAssertTrue(store.history.isEmpty)
        XCTAssertTrue(store.suggestedSweepThreads.allSatisfy(\.isInInbox))
    }

    func testFilteringToTheLastMessageDoesNotOpenAnUnrelatedThread() throws {
        let store = HearthAppStore()
        store.handleLayoutModeChange(to: .duo)
        store.selectedInboxFilter = .needsReply
        let id = try XCTUnwrap(store.filteredInboxThreads.first?.id)
        store.selectedThreadId = id
        store.archive(threadIds: [id, id])
        XCTAssertEqual(store.history.first?.affectedThreadIds, [id])
        XCTAssertNil(store.selectedThreadId)
        XCTAssertTrue(store.filteredInboxThreads.isEmpty)
        XCTAssertFalse(store.inboxThreads.isEmpty)
        store.performToastUndo()
        XCTAssertEqual(store.filteredInboxThreads.map(\.id), [id])
    }

    func testReplyFlagCannotClearClassificationUncertainty() throws {
        let store = HearthAppStore()
        let thread = try XCTUnwrap(store.suggestedSweepThreads.first)
        let index = try XCTUnwrap(store.threads.firstIndex { $0.id == thread.id })
        store.threads[index].isUncertain = true
        store.reclassify(threadId: thread.id, to: thread.category, needsReply: true)
        store.reclassify(threadId: thread.id, to: thread.category, needsReply: false)
        XCTAssertTrue(store.threads[index].isUncertain)
        XCTAssertNil(store.applySweep(threadIds: [thread.id]))
    }

    func testSendAndScheduleShareRecipientAndBodyChecks() throws {
        let store = HearthAppStore()
        XCTAssertTrue(HearthAppStore.isValidRecipientList("maya+trip@example.com, nora@example.com"))
        for recipient in ["", "a@b", "a@@b.com", "a@.b.com", "a@example..com", "a@example.com,", "a b@example.com"] {
            XCTAssertFalse(HearthAppStore.isValidRecipientList(recipient), recipient)
        }
        for draft in [
            DraftMessage(to: "missing-domain", plainBody: "Draft"),
            DraftMessage(to: "test@example.com", cc: "invalid", plainBody: "Draft"),
            DraftMessage(to: "test@example.com", bcc: "invalid", plainBody: "Draft"),
            DraftMessage(to: "test@example.com", plainBody: "   ")
        ] {
            let request = try XCTUnwrap(UserInitiatedSend(draft: draft, userConfirmedSend: true))
            XCTAssertFalse(store.send(request))
            XCTAssertFalse(store.scheduleDraft(draft, for: "Tomorrow"))
        }
        XCTAssertTrue(store.sentDrafts.isEmpty)
        XCTAssertTrue(store.scheduledDrafts.isEmpty)
    }

    func testOneScheduledDraftAndUndoWithoutSending() throws {
        let store = HearthAppStore()
        let draft = DraftMessage(to: "maya@example.com", plainBody: "See you there.")
        let request = try XCTUnwrap(UserInitiatedSend(draft: draft, userConfirmedSend: true))
        store.saveDraft(draft)
        XCTAssertTrue(store.scheduleDraft(draft, for: "Tomorrow"))
        XCTAssertFalse(store.scheduleDraft(draft, for: "Tomorrow"))
        XCTAssertFalse(store.send(request))
        XCTAssertTrue(store.drafts.isEmpty)
        XCTAssertEqual(store.scheduledDrafts.count, 1)
        store.performToastUndo()
        XCTAssertTrue(store.scheduledDrafts.isEmpty)
        XCTAssertTrue(store.sentDrafts.isEmpty)
        XCTAssertEqual(store.drafts.first?.id, draft.id)
        XCTAssertNil(store.drafts.first?.scheduledFor)
    }

    func testUndoReplyPreservesAPreviouslyClearReplyFlag() throws {
        let store = HearthAppStore()
        let thread = try XCTUnwrap(store.inboxThreads.first { !$0.needsReply })
        let draft = DraftMessage(to: thread.senderEmail, plainBody: "Thanks", replyToThreadId: thread.id)
        let request = try XCTUnwrap(UserInitiatedSend(draft: draft, userConfirmedSend: true))
        XCTAssertTrue(store.send(request))
        XCTAssertFalse(store.send(request))
        XCTAssertEqual(store.sentDrafts.count, 1)
        XCTAssertFalse(store.networkLog.contains { $0.detail.contains(draft.to) })
        store.performToastUndo()
        XCTAssertEqual(store.thread(byId: thread.id), thread)
        XCTAssertEqual(store.drafts.first?.plainBody, draft.plainBody)
    }

    func testStaleAndBrokenUnicodeSelectionsCannotReplaceADraft() throws {
        let assistant = AISuggester()
        let body = "🌳 I really just wanted to check in."
        let badRanges = [NSRange(location: 0, length: 1), NSRange(location: 70, length: 5),
                         NSRange(location: NSNotFound, length: 1)]
        for range in badRanges {
            XCTAssertNil(assistant.suggest(action: .shorten, fullText: body, selectedRange: range, subject: ""))
        }
        let selected = (body as NSString).range(of: "I really just wanted to check in.")
        for range in [selected, nil] {
            let proposal = try XCTUnwrap(assistant.suggest(action: .shorten, fullText: body, selectedRange: range, subject: ""))
            let updated = body.replacingOccurrences(of: "check", with: "drop")
            XCTAssertEqual(assistant.apply(proposal: proposal, to: updated), updated)
        }
    }

    func testEventSuggestionAndInspectorFollowSelectedDay() throws {
        let store = HearthAppStore()
        let start = store.suggestedEventStart
        XCTAssertTrue(SampleData.referenceCalendar.isDate(start, inSameDayAs: store.selectedDate))
        XCTAssertNil(store.addEvent(title: "Study group", startDate: start))
        XCTAssertEqual(store.selectedEventId, store.calendarEvents.last?.id)
        XCTAssertNotEqual(store.suggestedEventStart, start)
        store.goToNextWeek()
        XCTAssertNil(store.selectedEventId)
        XCTAssertTrue(SampleData.referenceCalendar.isDate(store.suggestedEventStart, inSameDayAs: store.selectedDate))
        XCTAssertEqual(CalendarDateFormatters.compactHourLabel(24), "12AM")
        XCTAssertEqual(CalendarDateFormatters.compactHourLabel(12), "12PM")
    }

    func testTextAndActionContrastAcrossAppearances() {
        func luminance(_ color: Color) -> Double {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            XCTAssertTrue(UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a))
            func linear(_ channel: CGFloat) -> Double {
                let value = Double(channel)
                return value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
        }
        func check(_ foreground: Color, _ background: Color, _ name: String) {
            let fg = luminance(foreground), bg = luminance(background)
            XCTAssertGreaterThanOrEqual((max(fg, bg) + 0.05) / (min(fg, bg) + 0.05), 4.5, name)
        }
        for palette in [HearthPalette.light, .dark, .lightHighContrast, .darkHighContrast] {
            check(palette.ink, palette.paper, "Body")
            check(palette.muted, palette.card, "Secondary text")
            check(palette.replyText, palette.replyBackground, "Needs Reply")
            check(palette.successInk, palette.card, "Protected mail")
            check(palette.snoozeInk, palette.card, "Snooze choices")
            check(.white, palette.archiveGreen, "Archive")
            check(.white, palette.snoozeSlate, "Snooze")
            check(.white, palette.sendEmerald, "Send")
            for tone in CalendarEventTone.allCases {
                let event = palette.eventColors(for: tone)
                check(event.text, event.fill, "Calendar block")
            }
        }
    }

    func testResetRemovesSessionDataAndKeepsPreferences() {
        let store = HearthAppStore()
        store.settings.theme = .dark
        store.settings.defaultCalendarMode = .timeline
        store.handleLayoutModeChange(to: .duo)
        store.saveDraft(DraftMessage(plainBody: "A demo"))
        store.archive(threadIds: store.inboxThreads.map(\.id))
        store.selectedAccountId = "studio"
        store.startNewDraft()
        store.resetDemo()
        XCTAssertTrue(store.drafts.isEmpty)
        XCTAssertTrue(store.history.isEmpty)
        XCTAssertNil(store.undoToast)
        XCTAssertNil(store.presentedSheet)
        XCTAssertNil(store.selectedAccountId)
        XCTAssertEqual(store.selectedThreadId, store.inboxThreads.first?.id)
        XCTAssertEqual(store.threads, SampleData.initialThreads())
        XCTAssertEqual(store.settings.theme, .dark)
        XCTAssertEqual(store.calendarMode, .timeline)
    }

    func testPlainNumericPrefixesStayPlainParagraphsAcrossHTMLRoundTrip() {
        let baseFont = RichTextCodec.defaultFont()
        let plainText = "2026. Project milestones\n7. Item\n• Hand-typed bullet"
        let source = NSAttributedString(string: plainText, attributes: [.font: baseFont])

        let html = RichTextCodec.toHTML(source)
        XCTAssertEqual(html, "<p>2026. Project milestones</p><p>7. Item</p><p>• Hand-typed bullet</p>")
        XCTAssertFalse(html.contains("<ol"))
        XCTAssertFalse(html.contains("<ul"))
        XCTAssertFalse(html.contains("<li"))

        let restored = RichTextCodec.fromHTML(html, baseFont: baseFont)
        XCTAssertEqual(restored.string, plainText)
        let fullRange = NSRange(location: 0, length: restored.length)
        restored.enumerateAttribute(.hearthListKind, in: fullRange, options: []) { value, _, _ in
            XCTAssertNil(value, "Plain text prefixes must not gain list formatting")
        }
    }

    func testOrderedListPreservesNonOneStartAndDisjointNumbers() {
        let baseFont = RichTextCodec.defaultFont()
        let startSevenHTML = "<ol start=\"7\"><li>Seven</li><li>Eight</li></ol>"
        let restored = RichTextCodec.fromHTML(startSevenHTML, baseFont: baseFont)
        XCTAssertEqual(restored.string, "7. Seven\n8. Eight")
        XCTAssertEqual(RichTextCodec.toHTML(restored), startSevenHTML)

        let disjoint = NSMutableAttributedString()
        disjoint.append(NSAttributedString(string: "7. Seven\n", attributes: [.font: baseFont, .hearthListKind: "ol"]))
        disjoint.append(NSAttributedString(string: "10. Ten", attributes: [.font: baseFont, .hearthListKind: "ol"]))
        let disjointHTML = RichTextCodec.toHTML(disjoint)
        XCTAssertEqual(disjointHTML, "<ol start=\"7\"><li>Seven</li></ol><ol start=\"10\"><li>Ten</li></ol>")
        XCTAssertEqual(RichTextCodec.fromHTML(disjointHTML, baseFont: baseFont).string, "7. Seven\n10. Ten")
    }

    func testFromHTMLRejectsUnsafeLinkSchemesAndKeepsSafeLinks() {
        let html = """
        <p><a href="javascript:alert(1)">BadJS</a> <a href="data:text/html,hi">BadData</a> \
        <a href="file:///etc/passwd">BadFile</a> <a href="vbscript:msgbox(1)">BadVB</a> \
        <a href="https://example.com/a">HTTPSLink</a> <a href="http://example.com/b">HTTPLink</a> \
        <a href="mailto:maya@example.com">MailLink</a></p>
        """
        let restored = RichTextCodec.fromHTML(html)
        let ns = restored.string as NSString

        for label in ["BadJS", "BadData", "BadFile", "BadVB"] {
            let loc = ns.range(of: label).location
            XCTAssertNotEqual(loc, NSNotFound)
            XCTAssertNil(restored.attribute(.link, at: loc, effectiveRange: nil), "\(label) must not link")
        }

        let expected: [(String, String)] = [
            ("HTTPSLink", "https://example.com/a"),
            ("HTTPLink", "http://example.com/b"),
            ("MailLink", "mailto:maya@example.com")
        ]
        for (label, target) in expected {
            let range = ns.range(of: label)
            XCTAssertNotEqual(range.location, NSNotFound)
            let link = restored.attribute(.link, at: range.location, effectiveRange: nil) as? URL
            XCTAssertEqual(link?.absoluteString, target)
            if range.location + range.length < ns.length {
                XCTAssertNil(restored.attribute(.link, at: range.location + range.length, effectiveRange: nil))
            }
        }
    }

    func testThemeUpdatePreservesUndoStackAndUsesDynamicType() throws {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 240))
        let textView = BlockquoteTextView(frame: window.bounds)
        window.addSubview(textView)
        window.makeKeyAndVisible()
        _ = textView.becomeFirstResponder()
        defer {
            textView.resignFirstResponder()
            textView.removeFromSuperview()
            window.isHidden = true
        }

        let controller = RichTextEditorController()
        controller.textView = textView
        controller.load(plainText: "Initial", html: nil, palette: .light, largeText: false)
        controller.replaceText(in: nil, with: "Edited")

        let undoManager = try XCTUnwrap(textView.undoManager)
        XCTAssertTrue(undoManager.canUndo)
        XCTAssertEqual(textView.text, "Edited")

        controller.updateTheme(palette: .dark, largeText: true)
        XCTAssertTrue(undoManager.canUndo, "Theme/size switch must not wipe Undo history")
        XCTAssertEqual(textView.text, "Edited")

        controller.updateTheme(palette: .light, largeText: false)
        XCTAssertTrue(undoManager.canUndo)

        undoManager.undo()
        XCTAssertEqual(textView.text, "Initial")

        let scaledFont = RichTextCodec.defaultFont(largeText: false)
        let largeScaled = RichTextCodec.defaultFont(largeText: true)
        XCTAssertGreaterThan(largeScaled.pointSize, scaledFont.pointSize)
        XCTAssertGreaterThan(scaledFont.pointSize, 0)
    }

    func testToHTMLStripsDisallowedLinkSchemes() {
        let baseFont = RichTextCodec.defaultFont()
        let source = NSMutableAttributedString()
        source.append(NSAttributedString(string: "JS", attributes: [
            .font: baseFont,
            .link: "javascript:alert(1)",
            .underlineStyle: NSUnderlineStyle.single.rawValue
        ]))
        source.append(NSAttributedString(string: " ", attributes: [.font: baseFont]))
        source.append(NSAttributedString(string: "Data", attributes: [
            .font: baseFont,
            .link: URL(string: "data:text/html,hi")!
        ]))
        source.append(NSAttributedString(string: " ", attributes: [.font: baseFont]))
        source.append(NSAttributedString(string: "File", attributes: [
            .font: baseFont,
            .link: URL(string: "file:///etc/passwd")!
        ]))
        source.append(NSAttributedString(string: " ", attributes: [.font: baseFont]))
        source.append(NSAttributedString(string: "Safe", attributes: [
            .font: baseFont,
            .link: URL(string: "https://example.com/ok")!
        ]))

        let html = RichTextCodec.toHTML(source)
        XCTAssertFalse(html.contains("javascript:"))
        XCTAssertFalse(html.contains("data:"))
        XCTAssertFalse(html.contains("file:"))
        XCTAssertFalse(html.contains("<u>JS</u>"))
        XCTAssertTrue(html.contains("<a href=\"https://example.com/ok\">Safe</a>"))
    }

    func testOrderedListStartClampsOverflowWithoutTrapping() {
        let baseFont = RichTextCodec.defaultFont()
        let hugeHTML = "<ol start=\"9223372036854775807\"><li>Max</li><li>Next</li></ol>"
        let restored = RichTextCodec.fromHTML(hugeHTML, baseFont: baseFont)
        XCTAssertEqual(restored.string, "\(RichTextCodec.maxOrderedListNumber). Max\n\(RichTextCodec.maxOrderedListNumber). Next")

        let manual = NSAttributedString(
            string: "9223372036854775807. Huge",
            attributes: [.font: baseFont, .hearthListKind: "ol"]
        )
        let html = RichTextCodec.toHTML(manual)
        XCTAssertEqual(html, "<ol start=\"\(RichTextCodec.maxOrderedListNumber)\"><li>Huge</li></ol>")
    }

    func testToggleListPreservesInlineFormattingAttributes() {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 240))
        let textView = BlockquoteTextView(frame: window.bounds)
        window.addSubview(textView)
        window.makeKeyAndVisible()
        _ = textView.becomeFirstResponder()
        defer {
            textView.resignFirstResponder()
            textView.removeFromSuperview()
            window.isHidden = true
        }

        let controller = RichTextEditorController()
        controller.textView = textView
        let initialHTML = "<p><b>Bold</b> <i>Italic</i> <a href=\"https://example.com\">Link</a></p>"
        controller.load(plainText: "", html: initialHTML, palette: .light, largeText: false)

        func assertInlineFormatting(expectedListKind: String?, file: StaticString = #filePath, line: UInt = #line) {
            let attr = textView.attributedText ?? NSAttributedString()
            let ns = attr.string as NSString
            let boldLoc = ns.range(of: "Bold").location
            let italicLoc = ns.range(of: "Italic").location
            let linkLoc = ns.range(of: "Link").location
            XCTAssertNotEqual(boldLoc, NSNotFound, file: file, line: line)
            XCTAssertNotEqual(italicLoc, NSNotFound, file: file, line: line)
            XCTAssertNotEqual(linkLoc, NSNotFound, file: file, line: line)

            let boldFont = attr.attribute(.font, at: boldLoc, effectiveRange: nil) as? UIFont
            XCTAssertTrue(boldFont?.fontDescriptor.symbolicTraits.contains(.traitBold) == true, file: file, line: line)
            let italicFont = attr.attribute(.font, at: italicLoc, effectiveRange: nil) as? UIFont
            XCTAssertTrue(italicFont?.fontDescriptor.symbolicTraits.contains(.traitItalic) == true, file: file, line: line)
            let linkURL = attr.attribute(.link, at: linkLoc, effectiveRange: nil) as? URL
            XCTAssertEqual(linkURL?.absoluteString, "https://example.com", file: file, line: line)
            XCTAssertEqual(attr.attribute(.hearthListKind, at: boldLoc, effectiveRange: nil) as? String, expectedListKind, file: file, line: line)
        }

        controller.execute(.bulletList)
        XCTAssertTrue(textView.text.hasPrefix("• "))
        assertInlineFormatting(expectedListKind: "ul")

        controller.execute(.numberedList)
        XCTAssertTrue(textView.text.hasPrefix("1. "))
        assertInlineFormatting(expectedListKind: "ol")

        controller.execute(.numberedList)
        XCTAssertEqual(textView.text, "Bold Italic Link")
        assertInlineFormatting(expectedListKind: nil)
    }
}
