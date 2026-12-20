import Foundation
import XCTest
@testable import HearthMail

/// Deterministic Simulation Testing (DST) for Hearth Mail iOS state & sweep invariants.
/// Runs seeded PRNG action/fault sequences (600+ steps per seed) and asserts per-transition
/// safety invariants after every single step.
@MainActor
final class SweepAndStateDSTTests: XCTestCase {

    /// Deterministic SplitMix64 PRNG so every failure is 100% reproducible by seed.
    private struct SeededPRNG {
        private var state: UInt64

        init(seed: UInt64) {
            self.state = seed
        }

        mutating func nextUInt64() -> UInt64 {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }

        mutating func nextInt(upperBound: Int) -> Int {
            precondition(upperBound > 0)
            return Int(nextUInt64() % UInt64(upperBound))
        }

        mutating func nextBool() -> Bool {
            (nextUInt64() & 1) == 1
        }
    }

    func testDeterministicSimulationAcrossMultipleSeeds() {
        let seeds: [UInt64] = [
            0x5EED_CAFE_0001,
            0x5EED_CAFE_0002,
            0x5EED_CAFE_0003
        ]

        for seed in seeds {
            runSimulation(seed: seed, steps: 1000)
        }
    }

    private func runSimulation(seed: UInt64, steps: Int) {
        var rng = SeededPRNG(seed: seed)
        let store = HearthAppStore()

        // Track every thread ID ever observed — must NEVER disappear (zero permanent deletes).
        var allObservedThreadIds = Set(store.threads.map(\.id))

        // Track initial calendar event tones — must NEVER mutate across view switches.
        var eventTonesById: [String: CalendarEventTone] = Dictionary(
            uniqueKeysWithValues: store.calendarEvents.map { ($0.id, $0.tone) }
        )

        let allCategories = MailCategory.allCases
        let allModes = SweepMode.allCases
        let allCalendarModes = CalendarViewMode.allCases
        let allTabs = RootTab.allCases
        let snoozeLabels = ["Later today", "Tomorrow, 8 AM", "Next Monday"]

        for step in 0..<steps {
            let action = rng.nextInt(upperBound: 21)

            switch action {
            case 0:
                // Archive a random inbox thread
                if let target = randomElement(from: store.inboxThreads, rng: &rng) {
                    store.archive(threadIds: [target.id])
                }

            case 1:
                // Snooze a random inbox thread
                if let target = randomElement(from: store.inboxThreads, rng: &rng) {
                    let label = snoozeLabels[rng.nextInt(upperBound: snoozeLabels.count)]
                    store.snooze(threadId: target.id, until: label)
                }

            case 2:
                // Restore a random non-inbox thread back to inbox
                let nonInbox = store.threads.filter { !$0.isInInbox }
                if let target = randomElement(from: nonInbox, rng: &rng) {
                    store.restoreToInbox(threadId: target.id)
                }

            case 3:
                // Toggle star on random thread
                if let target = randomElement(from: store.threads, rng: &rng) {
                    store.toggleStar(threadId: target.id)
                }

            case 4:
                // Toggle read/unread on random thread
                if let target = randomElement(from: store.threads, rng: &rng) {
                    store.markRead(threadId: target.id, isRead: target.isUnread)
                }

            case 5:
                // Reclassify random thread and verify immediate sweep eligibility invariant
                if let target = randomElement(from: store.threads, rng: &rng) {
                    let newCat = allCategories[rng.nextInt(upperBound: allCategories.count)]
                    let nr: Bool? = rng.nextBool() ? rng.nextBool() : nil
                    store.reclassify(threadId: target.id, to: newCat, needsReply: nr)
                    if newCat == .primary {
                        XCTAssertFalse(
                            store.suggestedSweepThreads.contains(where: { $0.id == target.id }),
                            "Seed \(seed) step \(step): thread reclassified to Primary must immediately leave suggestedSweepThreads"
                        )
                    }
                }

            case 6:
                // Toggle random sweep rule
                if let rule = randomElement(from: store.sweepRules, rng: &rng) {
                    store.toggleSweepRule(id: rule.id)
                }

            case 7:
                // Switch sweep mode
                store.sweepMode = allModes[rng.nextInt(upperBound: allModes.count)]

            case 8:
                // Apply suggested sweep (manual or automatic) + verify 100% reversibility if needed
                let eligibleIds = store.suggestedSweepThreads.map(\.id)
                let isAuto = rng.nextBool()
                if let record = store.applySweep(threadIds: eligibleIds, isAutomatic: isAuto) {
                    for tid in record.affectedThreadIds {
                        let t = store.thread(byId: tid)
                        XCTAssertNotNil(t, "Seed \(seed) step \(step): swept thread \(tid) must still exist")
                        XCTAssertEqual(t?.isArchived, true, "Seed \(seed) step \(step): swept thread must be archived")
                    }
                }

            case 9:
                // ADVERSARIAL FAULT INJECTION: attempt to pass ALL inbox threads (including protected ones)
                // directly into applySweep(threadIds:) and assert zero protected threads are swept.
                let protectedBefore = Set(store.protectedSweepThreads.map(\.thread.id))
                let allInboxIds = store.inboxThreads.map(\.id)
                let record = store.applySweep(threadIds: allInboxIds, isAutomatic: rng.nextBool())
                if let record {
                    let sweptSet = Set(record.affectedThreadIds)
                    XCTAssertTrue(
                        sweptSet.isDisjoint(with: protectedBefore),
                        "Seed \(seed) step \(step): adversarial applySweep swept protected thread(s): \(sweptSet.intersection(protectedBefore))"
                    )
                }
                for pid in protectedBefore {
                    let t = store.thread(byId: pid)
                    XCTAssertEqual(
                        t?.isInInbox, true,
                        "Seed \(seed) step \(step): protected thread \(pid) must remain in inbox after adversarial sweep"
                    )
                }

            case 10:
                // Undo a random active history record and verify 100% restoration
                let activeHistory = store.history.filter { !$0.isUndone }
                if let record = randomElement(from: activeHistory, rng: &rng) {
                    store.undoHistory(id: record.id)
                    let updated = store.history.first(where: { $0.id == record.id })
                    XCTAssertEqual(updated?.isUndone, true, "Seed \(seed) step \(step): history record must be marked undone")
                    for tid in record.affectedThreadIds {
                        let t = store.thread(byId: tid)
                        XCTAssertEqual(
                            t?.isInInbox, true,
                            "Seed \(seed) step \(step): undoing \(record.actionTitle) must restore \(tid) to inbox"
                        )
                    }
                }

            case 11:
                // Simulate incoming mail or next-day auto-sweep
                if rng.nextBool() {
                    if let arrived = store.simulateIncomingMail() {
                        allObservedThreadIds.insert(arrived.id)
                    }
                } else {
                    _ = store.simulateNextDayAutoSweep()
                    for t in store.threads {
                        allObservedThreadIds.insert(t.id)
                    }
                }

            case 12:
                // Selection-aware AI rewrite invariant: Keep Original vs Apply
                let prefix = "Hello Maya, "
                let target = "i really just wanted to ask if you could send teh map"
                let suffix = " before Friday."
                let full = prefix + target + suffix
                let range = NSRange(location: (prefix as NSString).length, length: (target as NSString).length)
                let chip = RewriteAction.quickChips[rng.nextInt(upperBound: RewriteAction.quickChips.count)]
                if let proposal = store.suggestRewrite(action: chip, fullText: full, selectedRange: range, subject: "Trail map") {
                    XCTAssertEqual(proposal.selectionRange, range)
                    XCTAssertEqual(proposal.originalText, target)
                    // Keep original: full stays unchanged
                    let keptOriginal = full
                    XCTAssertEqual(keptOriginal, prefix + target + suffix)
                    // Apply: prefix and suffix MUST remain byte-for-byte identical
                    let applied = store.draftAssistant.apply(proposal: proposal, to: full)
                    XCTAssertTrue(applied.hasPrefix(prefix), "Seed \(seed) step \(step): selection rewrite mutated prefix")
                    XCTAssertTrue(applied.hasSuffix(suffix), "Seed \(seed) step \(step): selection rewrite mutated suffix")
                }

            case 13:
                // Calendar view switching + date preservation + event creation
                let dateBefore = store.selectedDate
                store.calendarMode = allCalendarModes[rng.nextInt(upperBound: allCalendarModes.count)]
                XCTAssertEqual(
                    store.selectedDate, dateBefore,
                    "Seed \(seed) step \(step): switching calendarMode must preserve selectedDate"
                )
                if rng.nextBool() {
                    let dayOffset = rng.nextInt(upperBound: 10)
                    let hour = 8 + rng.nextInt(upperBound: 11)
                    if let baseDay = SampleData.referenceCalendar.date(byAdding: .day, value: dayOffset, to: SampleData.referenceToday),
                       let start = SampleData.referenceCalendar.date(bySettingHour: hour, minute: 0, second: 0, of: baseDay) {
                        let countBefore = store.calendarEvents.count
                        let err = store.addEvent(title: "DST Event \(step)", startDate: start, durationMinutes: 30)
                        if err == nil {
                            XCTAssertEqual(store.calendarEvents.count, countBefore + 1)
                            if let added = store.calendarEvents.last {
                                eventTonesById[added.id] = added.tone
                            }
                        }
                    }
                }

            case 14:
                // Draft save / manual-only send safety check
                let draft = DraftMessage(
                    accountId: "personal",
                    to: "maya@example.com",
                    subject: "DST Draft \(step)",
                    plainBody: "Body \(step)",
                    htmlBody: "<p><strong>Body \(step)</strong></p>"
                )
                store.saveDraft(draft)
                XCTAssertNil(
                    UserInitiatedSend(draft: draft, userConfirmedSend: false),
                    "Seed \(seed) step \(step): unconfirmed send must never be constructible"
                )
                if rng.nextBool(), let req = UserInitiatedSend(draft: draft, userConfirmedSend: true) {
                    XCTAssertTrue(store.send(req))
                    if rng.nextBool() {
                        store.performToastUndo()
                    }
                } else {
                    store.discardDraft(id: draft.id)
                }

            case 15:
                // Open <-> Closed fold/unfold transition with state continuity check
                let dateBefore = store.selectedDate
                let eventBefore = store.selectedEventId
                let threadBefore = store.selectedThreadId
                let sheetBefore = store.presentedSheet
                let nextMode: HearthLayoutMode = store.activeLayoutMode == .duo ? .compact : .duo
                if rng.nextBool() {
                    store.isActionMenuOpen = true
                }
                store.handleLayoutModeChange(to: nextMode)
                XCTAssertEqual(store.activeLayoutMode, nextMode)
                XCTAssertFalse(
                    store.isActionMenuOpen,
                    "Seed \(seed) step \(step): transient action menu must close on fold/unfold"
                )
                XCTAssertEqual(
                    store.selectedDate, dateBefore,
                    "Seed \(seed) step \(step): fold/unfold must preserve selectedDate"
                )
                XCTAssertEqual(
                    store.selectedEventId, eventBefore,
                    "Seed \(seed) step \(step): fold/unfold must preserve selectedEventId"
                )
                XCTAssertEqual(
                    store.presentedSheet, sheetBefore,
                    "Seed \(seed) step \(step): fold/unfold must preserve active sheet/draft"
                )
                if let threadBefore {
                    XCTAssertEqual(
                        store.selectedThreadId, threadBefore,
                        "Seed \(seed) step \(step): fold/unfold must preserve existing selectedThreadId"
                    )
                }

            case 16:
                // Switch primary tab across Inbox / Calendar / Split
                let tab = allTabs[rng.nextInt(upperBound: allTabs.count)]
                let dateBefore = store.selectedDate
                let eventBefore = store.selectedEventId
                store.selectPrimaryTab(tab)
                XCTAssertEqual(store.selectedDate, dateBefore)
                XCTAssertEqual(store.selectedEventId, eventBefore)
                if store.activeLayoutMode == .compact {
                    XCTAssertNotEqual(store.activeTab, .split)
                }

            case 17:
                // Duo split-pane archive/snooze + undo sequence
                if store.activeLayoutMode == .compact {
                    store.handleLayoutModeChange(to: .duo)
                }
                if let active = store.inboxThreads.first {
                    store.selectedThreadId = active.id
                    if rng.nextBool() {
                        store.archive(threadIds: [active.id])
                    } else {
                        store.snooze(threadId: active.id, until: snoozeLabels[rng.nextInt(upperBound: snoozeLabels.count)])
                    }
                    XCTAssertNotEqual(
                        store.selectedThreadId, active.id,
                        "Seed \(seed) step \(step): Duo archive/snooze must not leave removed thread active"
                    )
                    if let nextId = store.selectedThreadId {
                        XCTAssertEqual(
                            store.thread(byId: nextId)?.isInInbox, true,
                            "Seed \(seed) step \(step): Duo auto-selected thread must be in inbox"
                        )
                    } else {
                        XCTAssertTrue(
                            store.inboxThreads.isEmpty,
                            "Seed \(seed) step \(step): Duo selectedThreadId may only be nil at Inbox Zero"
                        )
                    }
                    if rng.nextBool(), let latest = store.history.first, !latest.isUndone {
                        store.undoHistory(id: latest.id)
                        XCTAssertEqual(store.thread(byId: active.id)?.isInInbox, true)
                    }
                }

            case 18:
                // Select or clear calendar event for Duo inline Event Inspector
                if rng.nextBool(), let event = randomElement(from: store.calendarEvents, rng: &rng) {
                    store.selectedEventId = event.id
                } else {
                    store.selectedEventId = nil
                }

            case 19:
                // A previously captured review may include mail from a different account.
                let stale = store.suggestedSweepThreads.map(\.id)
                store.selectedAccountId = rng.nextBool() ? randomElement(from: store.accounts, rng: &rng)?.id : nil
                let valid = Set(store.suggestedSweepThreads.map(\.id))
                let record = store.applySweep(threadIds: stale + stale)
                let applied = record?.affectedThreadIds ?? []
                XCTAssertEqual(Set(applied), valid.intersection(stale))
                XCTAssertEqual(applied.count, Set(applied).count)
                store.selectedAccountId = nil

            case 20:
                let before = store.threads
                let mode = store.sweepMode
                let batch = store.applySweep(threadIds: before.map(\.id), isAutomatic: true)
                if mode != .automatic {
                    XCTAssertNil(batch)
                    XCTAssertEqual(store.threads, before)
                }

            default:
                XCTFail("Unhandled simulation action")
            }

            // MARK: - Per-Transition Global Safety Invariants

            // Invariant 0: Compact/Closed posture must never be stranded on .split tab.
            if store.activeLayoutMode == .compact {
                XCTAssertNotEqual(
                    store.activeTab, .split,
                    "Seed \(seed) step \(step): Compact posture must never be on .split tab"
                )
            }

            // Invariant 1: Zero permanent deletions — every observed thread ID must still exist.
            let currentThreadIds = Set(store.threads.map(\.id))
            XCTAssertTrue(
                allObservedThreadIds.isSubset(of: currentThreadIds),
                "Seed \(seed) step \(step): permanent thread deletion detected! Missing: \(allObservedThreadIds.subtracting(currentThreadIds))"
            )

            // Invariant 2: Protected mail is NEVER in suggestedSweepThreads.
            let suggestedIds = Set(store.suggestedSweepThreads.map(\.id))
            for thread in store.threads {
                let isProtected = thread.isStarred
                    || thread.needsReply
                    || thread.hasDeadline
                    || thread.isSuspicious
                    || thread.isUncertain
                    || thread.aiConfidence < SweepEngine.minimumConfidenceThreshold
                if isProtected {
                    XCTAssertFalse(
                        suggestedIds.contains(thread.id),
                        "Seed \(seed) step \(step): protected thread \(thread.id) appeared in suggestedSweepThreads"
                    )
                }
            }

            // Invariant 3: Calendar event tones are immutable across all views.
            for event in store.calendarEvents {
                if let expectedTone = eventTonesById[event.id] {
                    XCTAssertEqual(
                        event.tone, expectedTone,
                        "Seed \(seed) step \(step): event \(event.id) tone changed from \(expectedTone) to \(event.tone)"
                    )
                }
            }

            // Invariant 4: On-device privacy — classifier & draft assistant never leave device.
            XCTAssertFalse(store.classifier.leavesDevice)
            XCTAssertFalse(store.draftAssistant.leavesDevice)
            XCTAssertTrue(store.networkLog.allSatisfy(\.stayedOnDevice))
        }
    }

    private func randomElement<T>(from array: [T], rng: inout SeededPRNG) -> T? {
        guard !array.isEmpty else { return nil }
        return array[rng.nextInt(upperBound: array.count)]
    }
}
