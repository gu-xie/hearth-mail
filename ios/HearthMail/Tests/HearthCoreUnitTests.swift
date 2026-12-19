import Foundation
import SwiftUI
import UIKit
import XCTest
@testable import HearthMail

@MainActor
final class HearthCoreUnitTests: XCTestCase {

    // MARK: - Sweep Engine & Protection Invariants

    func testSweepProtectsEveryProtectedFlagIndividually() {
        let engine = SweepEngine()
        let rule = SweepRule(
            id: "r1",
            title: "Read newsletters",
            description: "Test rule",
            isEnabled: true,
            targetCategory: .newsletters,
            minAgeDays: 7,
            requireRead: true
        )

        func makeNewsletter(
            id: String,
            starred: Bool = false,
            needsReply: Bool = false,
            deadline: Bool = false,
            suspicious: Bool = false,
            uncertain: Bool = false,
            confidence: Double = 0.95
        ) -> MailThread {
            MailThread(
                id: id,
                accountId: "personal",
                senderName: "Digest",
                senderEmail: "digest@example.com",
                subject: "Issue \(id)",
                preview: "Preview",
                timestampLabel: "10d",
                ageDays: 10,
                category: .newsletters,
                classificationReason: "Recurring publication",
                aiConfidence: confidence,
                isUnread: false,
                isStarred: starred,
                needsReply: needsReply,
                hasDeadline: deadline,
                isSuspicious: suspicious,
                isUncertain: uncertain,
                messages: []
            )
        }

        let threads = [
            makeNewsletter(id: "eligible"),
            makeNewsletter(id: "starred", starred: true),
            makeNewsletter(id: "needs-reply", needsReply: true),
            makeNewsletter(id: "deadline", deadline: true),
            makeNewsletter(id: "suspicious", suspicious: true),
            makeNewsletter(id: "uncertain", uncertain: true),
            makeNewsletter(id: "low-confidence", confidence: 0.74)
        ]

        let eligible = engine.eligibleThreads(from: threads, rules: [rule])
        XCTAssertEqual(eligible.map(\.id), ["eligible"])

        let protected = engine.protectedInboxThreads(from: threads)
        XCTAssertEqual(
            Set(protected.map(\.thread.id)),
            Set(["starred", "needs-reply", "deadline", "suspicious", "uncertain", "low-confidence"])
        )
    }

    func testReclassifyingNewsletterToPrimaryImmediatelyRemovesFromSuggestedSweep() {
        let store = HearthAppStore()
        XCTAssertTrue(
            store.suggestedSweepThreads.contains(where: { $0.id == "thread-field-sky" }),
            "Field Notes (read, 8d newsletter) should initially be eligible for sweep"
        )

        store.reclassify(threadId: "thread-field-sky", to: .primary)
        XCTAssertFalse(
            store.suggestedSweepThreads.contains(where: { $0.id == "thread-field-sky" }),
            "Reclassifying to Primary must immediately remove from suggestedSweepThreads"
        )

        // Reclassifying back to newsletters restores eligibility immediately
        store.reclassify(threadId: "thread-field-sky", to: .newsletters)
        XCTAssertTrue(store.suggestedSweepThreads.contains(where: { $0.id == "thread-field-sky" }))
    }

    func testSweepBatchIs100PercentReversibleViaUndo() {
        let store = HearthAppStore()
        let initialCount = store.threads.count
        let eligibleIds = store.suggestedSweepThreads.map(\.id)
        XCTAssertFalse(eligibleIds.isEmpty)

        guard let record = store.applySweep(threadIds: eligibleIds, isAutomatic: false) else {
            return XCTFail("Expected sweep record")
        }
        XCTAssertEqual(Set(record.affectedThreadIds), Set(eligibleIds))
        XCTAssertEqual(store.threads.count, initialCount, "Zero permanent deletions")

        for tid in eligibleIds {
            XCTAssertEqual(store.thread(byId: tid)?.isArchived, true)
            XCTAssertEqual(store.thread(byId: tid)?.isInInbox, false)
        }

        store.undoHistory(id: record.id)
        for tid in eligibleIds {
            XCTAssertEqual(store.thread(byId: tid)?.isArchived, false)
            XCTAssertEqual(store.thread(byId: tid)?.isInInbox, true)
        }
        XCTAssertEqual(store.history.first(where: { $0.id == record.id })?.isUndone, true)

        // Double undo is a safe no-op
        store.undoHistory(id: record.id)
        XCTAssertEqual(store.threads.count, initialCount)
    }

    // MARK: - Rich-Text HTML / NSAttributedString Round-Trip

    func testRichTextHTMLAttributedStringRoundTripSurvivesDraftSaveAndReopen() throws {
        let store = HearthAppStore()

        // Build an NSAttributedString with bold, italic, underline, strikethrough, and link
        let mutable = NSMutableAttributedString(
            string: "Bold Italic Under Strike Link",
            attributes: [.font: UIFont.systemFont(ofSize: 15)]
        )
        let ns = mutable.string as NSString
        mutable.addAttribute(
            .font,
            value: UIFont.boldSystemFont(ofSize: 15),
            range: ns.range(of: "Bold")
        )
        mutable.addAttribute(
            .font,
            value: UIFont.italicSystemFont(ofSize: 15),
            range: ns.range(of: "Italic")
        )
        mutable.addAttribute(
            .underlineStyle,
            value: NSUnderlineStyle.single.rawValue,
            range: ns.range(of: "Under")
        )
        mutable.addAttribute(
            .strikethroughStyle,
            value: NSUnderlineStyle.single.rawValue,
            range: ns.range(of: "Strike")
        )
        mutable.addAttribute(
            .link,
            value: URL(string: "https://example.com/trail")!,
            range: ns.range(of: "Link")
        )

        let htmlData = try mutable.data(
            from: NSRange(location: 0, length: mutable.length),
            documentAttributes: [
                .documentType: NSAttributedString.DocumentType.html,
                .characterEncoding: String.Encoding.utf8.rawValue
            ]
        )
        let htmlString = try XCTUnwrap(String(data: htmlData, encoding: .utf8))

        let draft = DraftMessage(
            accountId: "personal",
            to: "maya@example.com",
            subject: "Rich text round-trip",
            plainBody: mutable.string,
            htmlBody: htmlString
        )
        store.saveDraft(draft)

        // Reopen saved draft from store
        let reopened = try XCTUnwrap(store.drafts.first(where: { $0.id == draft.id }))
        let reopenedHTML = try XCTUnwrap(reopened.htmlBody)
        let reopenedData = try XCTUnwrap(reopenedHTML.data(using: .utf8))
        let restored = try NSAttributedString(
            data: reopenedData,
            options: [
                .documentType: NSAttributedString.DocumentType.html,
                .characterEncoding: String.Encoding.utf8.rawValue
            ],
            documentAttributes: nil
        )

        let restoredText = restored.string.trimmingCharacters(in: .whitespacesAndNewlines)
        XCTAssertEqual(restoredText, "Bold Italic Under Strike Link")

        let restoredNS = restored.string as NSString
        let boldFont = restored.attribute(.font, at: restoredNS.range(of: "Bold").location, effectiveRange: nil) as? UIFont
        XCTAssertTrue(boldFont?.fontDescriptor.symbolicTraits.contains(.traitBold) == true)

        let italicFont = restored.attribute(.font, at: restoredNS.range(of: "Italic").location, effectiveRange: nil) as? UIFont
        XCTAssertTrue(italicFont?.fontDescriptor.symbolicTraits.contains(.traitItalic) == true)

        let underline = restored.attribute(.underlineStyle, at: restoredNS.range(of: "Under").location, effectiveRange: nil) as? Int
        XCTAssertNotEqual(underline ?? 0, 0)

        let strike = restored.attribute(.strikethroughStyle, at: restoredNS.range(of: "Strike").location, effectiveRange: nil) as? Int
        XCTAssertNotEqual(strike ?? 0, 0)

        let linkAttr = restored.attribute(.link, at: restoredNS.range(of: "Link").location, effectiveRange: nil)
        let linkURLString = (linkAttr as? URL)?.absoluteString ?? (linkAttr as? String)
        XCTAssertEqual(linkURLString, "https://example.com/trail")
    }

    func testRichTextCodecSemanticHTMLRoundTripPreservesFormattingWithoutHardcodedColors() throws {
        let baseFont = RichTextCodec.defaultFont()
        let source = NSMutableAttributedString()
        source.append(NSAttributedString(string: "Bold", attributes: [.font: RichTextCodec.font(base: baseFont, bold: true, italic: false)]))
        source.append(NSAttributedString(string: " "))
        source.append(NSAttributedString(string: "Italic", attributes: [.font: RichTextCodec.font(base: baseFont, bold: false, italic: true)]))
        source.append(NSAttributedString(string: " "))
        source.append(NSAttributedString(string: "Under", attributes: [.font: baseFont, .underlineStyle: NSUnderlineStyle.single.rawValue]))
        source.append(NSAttributedString(string: " "))
        source.append(NSAttributedString(string: "Strike", attributes: [.font: baseFont, .strikethroughStyle: NSUnderlineStyle.single.rawValue]))
        source.append(NSAttributedString(string: " "))
        source.append(NSAttributedString(string: "Link", attributes: [.font: baseFont, .link: URL(string: "https://example.com/notes")!]))
        source.append(NSAttributedString(string: "\nQuoted line", attributes: [.font: baseFont, .hearthBlockquote: true]))

        let html = RichTextCodec.toHTML(source)
        XCTAssertTrue(html.contains("<b>Bold</b>"))
        XCTAssertTrue(html.contains("<i>Italic</i>"))
        XCTAssertTrue(html.contains("<u>Under</u>"))
        XCTAssertTrue(html.contains("<s>Strike</s>"))
        XCTAssertTrue(html.contains("https://example.com/notes"))
        XCTAssertTrue(html.contains("<blockquote>"))
        XCTAssertFalse(html.contains("color:"), "Serialized HTML must not hardcode theme colors")

        // Round-trip via DraftMessage save & reopen in Dark appearance text color
        let store = HearthAppStore()
        let draft = DraftMessage(
            accountId: "personal",
            to: "maya@example.com",
            subject: "Codec round-trip",
            plainBody: source.string,
            htmlBody: html
        )
        store.saveDraft(draft)

        let reopened = try XCTUnwrap(store.drafts.first(where: { $0.id == draft.id }))
        let restored = RichTextCodec.fromHTML(try XCTUnwrap(reopened.htmlBody), textColor: .white)
        let ns = restored.string as NSString

        let boldFont = restored.attribute(.font, at: ns.range(of: "Bold").location, effectiveRange: nil) as? UIFont
        XCTAssertTrue(boldFont?.fontDescriptor.symbolicTraits.contains(.traitBold) == true)

        let italicFont = restored.attribute(.font, at: ns.range(of: "Italic").location, effectiveRange: nil) as? UIFont
        XCTAssertTrue(italicFont?.fontDescriptor.symbolicTraits.contains(.traitItalic) == true)

        let quoteFlag = restored.attribute(.hearthBlockquote, at: ns.range(of: "Quoted").location, effectiveRange: nil) as? Bool
        XCTAssertEqual(quoteFlag, true)
    }

    // MARK: - Selection-Aware AI Rewrite & Manual Send Safety

    func testSelectionAwareRewriteMutatesOnlySelectedRangeAndKeepOriginalLeavesDraftUntouched() throws {
        let suggester = AISuggester()
        let prefix = "Hi Maya,\n\n"
        let selected = "I really just wanted to ask if you could send teh trail map"
        let suffix = "\n\nThanks!"
        let draftBody = prefix + selected + suffix

        let range = NSRange(
            location: (prefix as NSString).length,
            length: (selected as NSString).length
        )

        let proposal = try XCTUnwrap(
            suggester.suggest(
                action: .shorten,
                fullText: draftBody,
                selectedRange: range,
                subject: "Saturday at the lake"
            )
        )

        XCTAssertEqual(proposal.scopeLabel, "Selected text")
        XCTAssertEqual(proposal.selectionRange, range)
        XCTAssertEqual(proposal.originalText, selected)
        XCTAssertNotEqual(proposal.proposedText, selected)

        // Keep original: draftBody is never mutated by suggest()
        XCTAssertEqual(draftBody, prefix + selected + suffix)

        // Apply: only the selected range changes
        let applied = suggester.apply(proposal: proposal, to: draftBody)
        XCTAssertTrue(applied.hasPrefix(prefix))
        XCTAssertTrue(applied.hasSuffix(suffix))
        XCTAssertEqual(applied, prefix + proposal.proposedText + suffix)
    }

    func testManualSendRequiresConfirmationAndSupportsUndoSend() throws {
        let store = HearthAppStore()
        let draft = DraftMessage(
            accountId: "personal",
            to: "maya@example.com",
            subject: "Re: Saturday at the lake",
            plainBody: "Count me in!",
            replyToThreadId: "thread-maya"
        )

        XCTAssertNil(UserInitiatedSend(draft: draft, userConfirmedSend: false))
        let req = try XCTUnwrap(UserInitiatedSend(draft: draft, userConfirmedSend: true))
        XCTAssertTrue(store.send(req))
        XCTAssertEqual(store.sentDrafts.count, 1)
        XCTAssertEqual(store.thread(byId: "thread-maya")?.needsReply, false)

        // Undo Send via toast restores draft and reopens compose
        store.performToastUndo()
        XCTAssertEqual(store.sentDrafts.count, 0)
        XCTAssertEqual(store.drafts.count, 1)
        XCTAssertEqual(store.thread(byId: "thread-maya")?.needsReply, true)
    }

    // MARK: - Calendar Invariants

    func testCalendarEventColorInvariantAcrossViewsAndDateSelectionPreserved() {
        let store = HearthAppStore()
        let targetDate = SampleData.makeDate(year: 2026, month: 12, day: 17, hour: 9, minute: 0)
        store.selectedDate = targetDate

        let initialTones = Dictionary(uniqueKeysWithValues: store.calendarEvents.map { ($0.id, $0.tone) })

        for mode in CalendarViewMode.allCases {
            store.calendarMode = mode
            XCTAssertEqual(store.selectedDate, targetDate, "selectedDate must be preserved in \(mode)")
            for event in store.calendarEvents {
                XCTAssertEqual(event.tone, initialTones[event.id], "Event tone must be invariant in \(mode)")
            }
        }
    }

    func testCalendarConflictDetectionAndEventCreation() {
        let store = HearthAppStore()
        // Conflicts with Studio planning (Dec 16, 9:00–9:30)
        let conflictStart = SampleData.makeDate(year: 2026, month: 12, day: 16, hour: 9, minute: 15)
        let conflictErr = store.addEvent(title: "Overlap", startDate: conflictStart, durationMinutes: 30)
        XCTAssertNotNil(conflictErr)

        // Open slot (Dec 16, 15:30–16:00)
        let openStart = SampleData.makeDate(year: 2026, month: 12, day: 16, hour: 15, minute: 30)
        let openErr = store.addEvent(title: "Afternoon walk", startDate: openStart, durationMinutes: 30)
        XCTAssertNil(openErr)
        XCTAssertTrue(store.events(on: openStart).contains(where: { $0.title == "Afternoon walk" }))
    }

    // MARK: - Launch Arguments & Design System

    func testLaunchArgumentsConfigureThemeAndDemoScreens() {
        let store = HearthAppStore()

        store.applyLaunchArguments(["HearthMail", "--theme", "dark", "--demo-screen", "calendar-timeline"])
        XCTAssertEqual(store.settings.theme, .dark)
        XCTAssertEqual(store.activeTab, .calendar)
        XCTAssertEqual(store.calendarMode, .timeline)

        store.applyLaunchArguments(["HearthMail", "--theme", "light", "--demo-screen", "pills"])
        XCTAssertEqual(store.settings.theme, .light)
        XCTAssertEqual(store.activeTab, .inbox)
        XCTAssertTrue(store.isActionMenuOpen)

        store.applyLaunchArguments(["HearthMail", "--demo-screen", "sweep"])
        XCTAssertEqual(store.presentedSheet, .reviewSweep)
    }

    func testDesignSystemPalettesResolveForLightDarkAndHighContrast() {
        let light = HearthPalette.resolve(colorScheme: .light, contrast: .standard)
        let dark = HearthPalette.resolve(colorScheme: .dark, contrast: .standard)
        let lightHC = HearthPalette.resolve(colorScheme: .light, contrast: .increased)
        let darkHC = HearthPalette.resolve(colorScheme: .dark, contrast: .increased)

        XCTAssertNotEqual(light, dark)
        XCTAssertNotEqual(light, lightHC)
        XCTAssertNotEqual(dark, darkHC)

        for tone in CalendarEventTone.allCases {
            _ = light.eventColors(for: tone)
            _ = dark.eventColors(for: tone)
        }
    }
}
