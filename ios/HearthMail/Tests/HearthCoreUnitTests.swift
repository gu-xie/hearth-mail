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

    // MARK: - iPhone Duo Adaptive Layout & Fold/Unfold Continuity

    func testLayoutModeResolutionAutoAndExplicitOverrides() {
        // Auto adapts to regular horizontalSizeClass or width >= 600pt
        XCTAssertEqual(
            HearthLayoutMetrics.resolveMode(preference: .auto, horizontalSizeClass: .compact, containerWidth: 360),
            .compact
        )
        XCTAssertEqual(
            HearthLayoutMetrics.resolveMode(preference: .auto, horizontalSizeClass: .compact, containerWidth: 393),
            .compact
        )
        // iPhone Duo Closed (cover display: 466×678pt) resolves to .compact
        XCTAssertEqual(
            HearthLayoutMetrics.resolveMode(preference: .auto, horizontalSizeClass: .compact, containerWidth: 466),
            .compact
        )
        // iPhone Duo Open (unfolded: 669×951pt portrait / 951×669pt landscape) resolves to .duo
        XCTAssertEqual(
            HearthLayoutMetrics.resolveMode(preference: .auto, horizontalSizeClass: .compact, containerWidth: 600),
            .duo
        )
        XCTAssertEqual(
            HearthLayoutMetrics.resolveMode(preference: .auto, horizontalSizeClass: .compact, containerWidth: 669),
            .duo
        )
        XCTAssertEqual(
            HearthLayoutMetrics.resolveMode(preference: .auto, horizontalSizeClass: .regular, containerWidth: 466),
            .duo
        )

        // Explicit overrides always win
        XCTAssertEqual(
            HearthLayoutMetrics.resolveMode(preference: .duo, horizontalSizeClass: .compact, containerWidth: 360),
            .duo
        )
        XCTAssertEqual(
            HearthLayoutMetrics.resolveMode(preference: .compact, horizontalSizeClass: .regular, containerWidth: 951),
            .compact
        )

        // Narrow cover detection & clamped Duo pane widths
        let narrowCover = HearthLayoutMetrics(mode: .compact, containerSize: CGSize(width: 375, height: 667))
        XCTAssertTrue(narrowCover.isNarrowCover)
        XCTAssertEqual(narrowCover.horizontalPadding, 14)

        let duoCover = HearthLayoutMetrics(mode: .compact, containerSize: CGSize(width: 466, height: 678))
        XCTAssertFalse(duoCover.isNarrowCover)

        let duoPortrait = HearthLayoutMetrics(mode: .duo, containerSize: CGSize(width: 669, height: 951))
        XCTAssertFalse(duoPortrait.isNarrowCover)
        XCTAssertGreaterThanOrEqual(duoPortrait.inboxListPaneWidth, HearthLayoutMetrics.inboxSplitMinListWidth)
        XCTAssertLessThanOrEqual(duoPortrait.inboxListPaneWidth, HearthLayoutMetrics.inboxSplitMaxListWidth)
        XCTAssertEqual(duoPortrait.splitLeftPaneWidth, 321)
        XCTAssertGreaterThanOrEqual(duoPortrait.calendarInspectorPaneWidth, HearthLayoutMetrics.calendarInspectorMinWidth)
        XCTAssertLessThanOrEqual(duoPortrait.calendarInspectorPaneWidth, HearthLayoutMetrics.calendarInspectorMaxWidth)
    }

    func testDuoLaunchArgumentsAndDemoScreens() {
        let store = HearthAppStore()

        store.applyLaunchArguments(["HearthMail", "--layout", "duo"])
        XCTAssertEqual(store.layoutPreference, .duo)
        XCTAssertEqual(store.activeLayoutMode, .duo)

        store.applyLaunchArguments(["HearthMail", "--layout", "compact"])
        XCTAssertEqual(store.layoutPreference, .compact)
        XCTAssertEqual(store.activeLayoutMode, .compact)

        store.applyLaunchArguments(["HearthMail", "--posture", "open", "--demo-screen", "duo-mail"])
        XCTAssertEqual(store.layoutPreference, .duo)
        XCTAssertEqual(store.activeLayoutMode, .duo)
        XCTAssertEqual(store.activeTab, .inbox)
        XCTAssertNotNil(store.selectedThreadId)

        store.applyLaunchArguments(["HearthMail", "--demo-screen", "duo-split"])
        XCTAssertEqual(store.activeLayoutMode, .duo)
        XCTAssertEqual(store.activeTab, .split)
        XCTAssertEqual(store.calendarMode, .agenda)

        store.applyLaunchArguments(["HearthMail", "--demo-screen", "duo-calendar"])
        XCTAssertEqual(store.activeLayoutMode, .duo)
        XCTAssertEqual(store.activeTab, .calendar)
        XCTAssertEqual(store.calendarMode, .threeDays)
        XCTAssertNotNil(store.selectedEventId)

        store.applyLaunchArguments(["HearthMail", "--demo-screen", "duo-compose"])
        XCTAssertEqual(store.activeLayoutMode, .duo)
        if case .compose(let draft)? = store.presentedSheet {
            XCTAssertEqual(draft.to, "maya@example.com")
        } else {
            XCTFail("Expected compose sheet for duo-compose")
        }

        store.applyLaunchArguments(["HearthMail", "--demo-screen", "duo-pills"])
        XCTAssertEqual(store.activeLayoutMode, .duo)
        XCTAssertEqual(store.activeTab, .split)
        XCTAssertTrue(store.isActionMenuOpen)

        store.applyLaunchArguments(["HearthMail", "--posture", "closed", "--demo-screen", "inbox"])
        XCTAssertEqual(store.layoutPreference, .compact)
        XCTAssertEqual(store.activeLayoutMode, .compact)
        XCTAssertEqual(store.activeTab, .inbox)
    }

    func testDuoAutoSelectionAndNextThreadAdvanceOnArchiveAndSnoozeUntilInboxZero() throws {
        let store = HearthAppStore()
        store.handleLayoutModeChange(to: .duo)
        XCTAssertEqual(store.activeLayoutMode, .duo)

        // Entering Duo Inbox auto-selects the first inbox thread
        let firstId = try XCTUnwrap(store.selectedThreadId)
        XCTAssertEqual(firstId, store.filteredInboxThreads.first?.id)

        // Archiving the active thread advances cleanly to the next surviving inbox thread
        let expectedAfterArchive = store.filteredInboxThreads.dropFirst().first?.id
        store.archive(threadIds: [firstId])
        XCTAssertNotEqual(store.selectedThreadId, firstId, "Archived thread must never remain active in Duo reader")
        XCTAssertEqual(store.selectedThreadId, expectedAfterArchive)
        if let activeId = store.selectedThreadId {
            XCTAssertEqual(store.thread(byId: activeId)?.isInInbox, true)
        }

        // Snoozing the active thread advances cleanly to the next surviving inbox thread
        let secondId = try XCTUnwrap(store.selectedThreadId)
        store.snooze(threadId: secondId, until: "Tomorrow, 8 AM")
        XCTAssertNotEqual(store.selectedThreadId, secondId, "Snoozed thread must never remain active in Duo reader")
        if let activeId = store.selectedThreadId {
            XCTAssertEqual(store.thread(byId: activeId)?.isInInbox, true)
        }

        // Archiving all remaining inbox threads gracefully reaches nil (Inbox Zero empty pane)
        let remainingIds = store.inboxThreads.map(\.id)
        store.archive(threadIds: remainingIds)
        XCTAssertTrue(store.inboxThreads.isEmpty)
        XCTAssertNil(store.selectedThreadId, "Inbox Zero must clear selectedThreadId cleanly")
    }

    func testModeSwitchingAndOpenClosedFoldUnfoldPreserveStateWithoutStrandedOverlays() throws {
        let store = HearthAppStore()
        store.handleLayoutModeChange(to: .duo)

        let targetThread = try XCTUnwrap(store.filteredInboxThreads.first?.id)
        let targetDate = SampleData.makeDate(year: 2026, month: 12, day: 18, hour: 10, minute: 0)
        let targetEvent = try XCTUnwrap(store.calendarEvents.first?.id)
        let initialTones = Dictionary(uniqueKeysWithValues: store.calendarEvents.map { ($0.id, $0.tone) })

        store.selectedThreadId = targetThread
        store.selectedDate = targetDate
        store.selectedEventId = targetEvent

        // Mode switching: Inbox -> Calendar -> Split preserves thread, date, event, and tones
        store.selectPrimaryTab(.calendar)
        XCTAssertEqual(store.selectedThreadId, targetThread)
        XCTAssertEqual(store.selectedDate, targetDate)
        XCTAssertEqual(store.selectedEventId, targetEvent)

        store.selectPrimaryTab(.split)
        XCTAssertEqual(store.activeTab, .split)
        XCTAssertEqual(store.selectedThreadId, targetThread)
        XCTAssertEqual(store.selectedDate, targetDate)
        XCTAssertEqual(store.selectedEventId, targetEvent)

        // Open transient pill menu + Compose draft before folding
        store.isActionMenuOpen = true
        let draft = DraftMessage(
            accountId: "personal",
            to: "maya@example.com",
            subject: "Fold continuity draft",
            plainBody: "Preserved across fold"
        )
        store.presentedSheet = .compose(draft)

        // Fold Open (.duo) -> Closed (.compact): Split gracefully folds to Inbox,
        // transient pill menu closes (zero stranded overlays), and draft/thread/date/event survive.
        store.handleLayoutModeChange(to: .compact)
        XCTAssertEqual(store.activeLayoutMode, .compact)
        XCTAssertEqual(store.activeTab, .inbox, "Split tab must gracefully fold to Inbox in Compact posture")
        XCTAssertFalse(store.isActionMenuOpen, "Transient action menu must close on fold")
        XCTAssertEqual(store.selectedThreadId, targetThread)
        XCTAssertEqual(store.selectedDate, targetDate)
        XCTAssertEqual(store.selectedEventId, targetEvent)
        XCTAssertEqual(store.presentedSheet, .compose(draft))

        // Unfold Closed (.compact) -> Open (.duo): restores .split cleanly
        store.handleLayoutModeChange(to: .duo)
        XCTAssertEqual(store.activeLayoutMode, .duo)
        XCTAssertEqual(store.activeTab, .split, "Unfolding should restore Split tab when user did not manually switch tabs")
        XCTAssertEqual(store.selectedThreadId, targetThread)
        XCTAssertEqual(store.selectedDate, targetDate)
        XCTAssertEqual(store.selectedEventId, targetEvent)
        XCTAssertEqual(store.presentedSheet, .compose(draft))

        // Manual tab switch while folded clears fold-restore memory
        store.handleLayoutModeChange(to: .compact)
        store.selectPrimaryTab(.calendar)
        store.selectPrimaryTab(.split) // guarded in compact -> falls back to inbox
        XCTAssertEqual(store.activeTab, .inbox)
        store.handleLayoutModeChange(to: .duo)
        XCTAssertEqual(store.activeTab, .inbox, "Manual tab switch while folded clears prior Split restore")

        for event in store.calendarEvents {
            XCTAssertEqual(event.tone, initialTones[event.id])
        }
    }

    func testMultiDayColumnCountInDuoVsCompactAndSplitPartner() {
        XCTAssertEqual(ThreeDayView.dayCount(for: .duo, isSplitPartner: false), 5)
        XCTAssertEqual(ThreeDayView.dayCount(for: .duo, isSplitPartner: true), 3)
        XCTAssertEqual(ThreeDayView.dayCount(for: .compact, isSplitPartner: false), 3)
        XCTAssertEqual(ThreeDayView.dayCount(for: .compact, isSplitPartner: true), 3)
    }

    func testTrailingCoverCutoutDetectionAndClearanceMetrics() {
        // iPhone Duo Closed (--display=1, 466x678pt) with asymmetric top-right cutout
        let duoClosed = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 466, height: 678),
            safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 80)
        )
        XCTAssertTrue(duoClosed.hasTrailingCoverCutout)
        XCTAssertEqual(duoClosed.statusRailWidth, 80)
        XCTAssertFalse(duoClosed.isNarrowCover)
        XCTAssertEqual(duoClosed.horizontalPadding, 17)
        // Full-width content spans 100% of cover width
        XCTAssertEqual(duoClosed.inboxListPaneWidth, 466)
        XCTAssertEqual(duoClosed.splitLeftPaneWidth, 466)
        XCTAssertEqual(duoClosed.calendarInspectorPaneWidth, 466)

        // Fractional trailing insets round up to the next point.
        let duoClosedFractional = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 466, height: 678),
            safeAreaInsets: EdgeInsets(top: 10, leading: 0, bottom: 20, trailing: 84.3)
        )
        XCTAssertTrue(duoClosedFractional.hasTrailingCoverCutout)
        XCTAssertEqual(duoClosedFractional.statusRailWidth, 85)

        let duoClosedLargeTop = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 466, height: 678),
            safeAreaInsets: EdgeInsets(top: 30, leading: 0, bottom: 20, trailing: 80)
        )
        XCTAssertTrue(duoClosedLargeTop.hasTrailingCoverCutout)

        // Exact threshold boundary (trailing == 40) must NOT trigger; > 40 must trigger
        let atThreshold = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 466, height: 678),
            safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 40)
        )
        XCTAssertFalse(atThreshold.hasTrailingCoverCutout)
        XCTAssertEqual(atThreshold.statusRailWidth, 0)

        let aboveThreshold = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 466, height: 678),
            safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 40.5)
        )
        XCTAssertTrue(aboveThreshold.hasTrailingCoverCutout)
        XCTAssertEqual(aboveThreshold.statusRailWidth, 76)

        // Symmetric landscape safe areas (e.g. standard iPhone landscape) must NOT trigger cutout
        let symmetricLandscape = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 568, height: 320),
            safeAreaInsets: EdgeInsets(top: 0, leading: 59, bottom: 21, trailing: 59)
        )
        XCTAssertFalse(symmetricLandscape.hasTrailingCoverCutout)
        XCTAssertEqual(symmetricLandscape.statusRailWidth, 0)

        // Standard Compact iPhone 18 Pro (portrait): unaffected
        let compactPhone = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 393, height: 852),
            safeAreaInsets: EdgeInsets(top: 59, leading: 0, bottom: 34, trailing: 0)
        )
        XCTAssertFalse(compactPhone.hasTrailingCoverCutout)
        XCTAssertEqual(compactPhone.statusRailWidth, 0)
        XCTAssertEqual(compactPhone.horizontalPadding, 17)

        // iPhone Duo Open (.duo): never treated as cover cutout even with large trailing inset
        let duoOpen = HearthLayoutMetrics(
            mode: .duo,
            containerSize: CGSize(width: 669, height: 951),
            safeAreaInsets: EdgeInsets(top: 24, leading: 0, bottom: 20, trailing: 80)
        )
        XCTAssertFalse(duoOpen.hasTrailingCoverCutout)
        XCTAssertTrue(duoOpen.hasStatusRail)
        XCTAssertEqual(duoOpen.statusRailWidth, 80)
        XCTAssertEqual(duoOpen.inboxListPaneWidth, 256)
        XCTAssertEqual(duoOpen.splitLeftPaneWidth, 282)
    }

    func testCoverThumbRailGeometryAndRegressionInvariants() {
        // iPhone Duo Closed (--display=1, 466x678pt, trailing 80pt)
        let duoClosed = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 466, height: 678),
            safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 80)
        )
        XCTAssertTrue(duoClosed.hasTrailingCoverCutout)
        XCTAssertEqual(duoClosed.statusRailWidth, 80)
        // Hearth Flame button (56pt) centers horizontally inside the rail with >= 8pt breathing room each side
        let flameSideInset = (duoClosed.statusRailWidth - HearthActionButton.buttonSize) / 2
        XCTAssertEqual(flameSideInset, 12)
        XCTAssertGreaterThanOrEqual(flameSideInset, 8)
        // 44pt ergonomic thumb rail buttons fit comfortably inside statusRailWidth
        XCTAssertGreaterThanOrEqual(duoClosed.statusRailWidth, 44 + 16)
        // Left main canvas retains 386pt uninterrupted single-grid width
        XCTAssertEqual(duoClosed.containerSize.width - duoClosed.statusRailWidth, 386)

        // Trailing inset between threshold (40pt) and minimum rail width (76pt) clamps to 76pt
        let narrowCutout = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 466, height: 678),
            safeAreaInsets: EdgeInsets(top: 0, leading: 0, bottom: 20, trailing: 60)
        )
        XCTAssertTrue(narrowCutout.hasTrailingCoverCutout)
        XCTAssertEqual(narrowCutout.statusRailWidth, HearthLayoutMetrics.coverRailMinWidth)
        XCTAssertGreaterThanOrEqual((narrowCutout.statusRailWidth - HearthActionButton.buttonSize) / 2, 10)

        // Duo Open landscape (951x669pt): never activates cover rail
        let duoOpenLandscape = HearthLayoutMetrics(
            mode: .duo,
            containerSize: CGSize(width: 951, height: 669),
            safeAreaInsets: EdgeInsets(top: 24, leading: 0, bottom: 20, trailing: 0)
        )
        XCTAssertFalse(duoOpenLandscape.hasTrailingCoverCutout)
        XCTAssertEqual(duoOpenLandscape.statusRailWidth, 0)
        XCTAssertEqual(duoOpenLandscape.splitLeftPaneWidth, 456)

        // iPhone 18 Pro Compact (portrait & landscape): never activates cover rail
        let compactPortrait = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 393, height: 852),
            safeAreaInsets: EdgeInsets(top: 59, leading: 0, bottom: 34, trailing: 0)
        )
        XCTAssertFalse(compactPortrait.hasTrailingCoverCutout)
        XCTAssertEqual(compactPortrait.statusRailWidth, 0)

        let compactLandscape = HearthLayoutMetrics(
            mode: .compact,
            containerSize: CGSize(width: 852, height: 393),
            safeAreaInsets: EdgeInsets(top: 0, leading: 59, bottom: 21, trailing: 59)
        )
        XCTAssertFalse(compactLandscape.hasTrailingCoverCutout)
        XCTAssertEqual(compactLandscape.statusRailWidth, 0)
    }

    func testClassifierWordBoundariesPreventFalseSecurityAndMisclassifications() {
        let engine = ClassifierEngine()
        let falsePositives: [(String, String, String, MailCategory)] = [
            ("Shop", "Sale alert!", "Weekend deals inside.", .security),
            ("Jobs", "Job alert: 3 roles", "Check new listings.", .security),
            ("Supply", "Wholesale catalog", "Updated spring pricing.", .promotions),
            ("Store", "Issue with your order", "We are looking into your return.", .newsletters),
            ("Airline", "Flight connection details", "Terminal B gate update.", .social),
            ("Travel", "Your tour guide contact", "Meet outside the station.", .newsletters)
        ]
        for (sender, subject, body, unexpected) in falsePositives {
            let result = engine.classify(senderName: sender, senderEmail: "info@example.com", subject: subject, body: body)
            XCTAssertNotEqual(result.category, .security, "False security on: \(subject)")
            XCTAssertNotEqual(result.category, unexpected, "Unexpected \(unexpected) on: \(subject)")
        }

        let trueSecurity = engine.classify(
            senderName: "Harbor",
            senderEmail: "security@harbor.example.com",
            subject: "Security alert: new sign-in",
            body: "Use verification code 123456 to reset your password."
        )
        XCTAssertEqual(trueSecurity.category, .security)
        XCTAssertFalse(trueSecurity.isUncertain)
    }

    func testLocalOverlapOverrideAndToggleReadInSampleMode() throws {
        let store = HearthAppStore()
        let start = SampleData.makeDate(year: 2026, month: 12, day: 16, hour: 9, minute: 0)
        XCTAssertNotNil(store.addEvent(title: "Overlap", startDate: start, durationMinutes: 30))
        XCTAssertNil(store.addEvent(title: "Overlap", startDate: start, durationMinutes: 30, allowOverlap: true))

        let thread = try XCTUnwrap(store.inboxThreads.first)
        let initiallyUnread = thread.isUnread
        store.toggleRead(threadId: thread.id)
        XCTAssertEqual(store.thread(byId: thread.id)?.isUnread, !initiallyUnread)
        store.toggleRead(threadId: thread.id)
        XCTAssertEqual(store.thread(byId: thread.id)?.isUnread, initiallyUnread)
    }

    func testSensitiveAuthenticationContentGateCorpus() {
        let engine = ClassifierEngine()
        let sensitiveCorpus: [(String, String)] = [
            ("Your sign-in code", "Enter 482910 to finish signing in."),
            ("Your temporary password", "Use this temporary password once and change it."),
            ("One-time passcode", "Your OTP expires in 5 minutes."),
            ("Recovery codes saved", "Store these backup codes safely."),
            ("Magic link to open your account", "This single-use link expires shortly."),
            ("Two-factor authentication", "Confirm your identity to continue."),
            ("Account access", "Use code 000000 to finish signing in."),
            ("Account notice", "Your code is 000000. Do not share it."),
            ("Account recovery", "Use this link to recover your account."),
            ("Your sign\u{2011}in code", "Enter it below."),
            ("Account update", "000000 is your code to sign in. It expires in 10 minutes."),
            ("Security check", "Use 000000 to log in. Never share this number."),
            ("Access link", "Click here to sign in: https://example.com/login/fictional"),
            ("Login", "Use 000000 to complete your login."),
            ("Security", "Your login PIN is 000000."),
            ("Access", "Use this link to finish your login: https://example.com/login/fictional"),
            ("Continue", "Enter 000000 to sign\nin."),
            ("Account access", "Enter 000000 to sign\u{2003}in."),
            ("Account access", "Enter 000000 to sign\u{2028}in."),
            ("Account access", "Enter 000000 to sign\u{3000}in.")
        ]
        for (subject, body) in sensitiveCorpus {
            XCTAssertTrue(engine.isSensitiveContent(subject: subject, body: body), "Missed sensitive: \(subject)")
        }
        let benignControls: [(String, String)] = [
            ("Sale alert!", "Weekend deals inside."),
            ("Job alert", "Three open roles this week."),
            ("Wholesale catalog", "Spring pricing attached."),
            ("Weekend sale", "Weekend sale — 20% off code SAVE20"),
            ("Shipping update", "Order #123456 shipped"),
            ("Weekend book club", "Are we still meeting Saturday afternoon?")
        ]
        for (subject, body) in benignControls {
            XCTAssertFalse(engine.isSensitiveContent(subject: subject, body: body), "False positive on: \(subject)")
        }

        // Verify sensitive content is protected from Sweep even if category is newsletter.
        let store = HearthAppStore()
        var sensitiveNewsletter = MailThread(
            id: "sensitive-nl",
            accountId: "personal",
            senderName: "Digest",
            senderEmail: "digest@example.com",
            subject: "Weekly update",
            preview: "Your sign-in code is 123456",
            timestampLabel: "8d",
            ageDays: 8,
            category: .newsletters,
            classificationReason: "Recurring publication",
            aiConfidence: 0.95,
            isUnread: false,
            isSensitiveContent: true,
            messages: []
        )
        XCTAssertTrue(sensitiveNewsletter.blocksExternalModel)
        store.threads.insert(sensitiveNewsletter, at: 0)
        XCTAssertFalse(store.suggestedSweepThreads.contains { $0.id == "sensitive-nl" })
        XCTAssertTrue(store.protectedSweepThreads.contains { $0.thread.id == "sensitive-nl" })
        sensitiveNewsletter.isSensitiveContent = false
        XCTAssertFalse(sensitiveNewsletter.blocksExternalModel)
    }
}
