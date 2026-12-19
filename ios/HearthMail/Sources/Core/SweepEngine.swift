import Foundation

/// Deterministic Sweep Engine enforcing Hearth Mail's strict safety invariants:
/// 1. NEVER permanently deletes mail (archive-only).
/// 2. ALWAYS protects starred, needs-reply, deadline, suspicious, uncertain, or low-confidence mail.
/// 3. Reclassifying a thread immediately updates eligibility on the next evaluation.
public struct SweepEngine: SweepEngineProtocol, Sendable {
    public static let minimumConfidenceThreshold: Double = 0.75

    public init() {}

    public func protectionStatus(for thread: MailThread) -> (isProtected: Bool, reason: String?) {
        if thread.isStarred {
            return (true, "Starred message")
        }
        if thread.needsReply {
            return (true, thread.hasDeadline ? "Needs a reply by deadline" : "Needs a reply")
        }
        if thread.hasDeadline {
            return (true, "Contains a deadline")
        }
        if thread.isSuspicious {
            return (true, "Security or suspicious alert")
        }
        if thread.isUncertain || thread.aiConfidence < Self.minimumConfidenceThreshold {
            return (true, "Uncertain classification")
        }
        return (false, nil)
    }

    public func eligibleThreads(from threads: [MailThread], rules: [SweepRule]) -> [MailThread] {
        let enabledRules = rules.filter(\.isEnabled)
        guard !enabledRules.isEmpty else { return [] }

        return threads.filter { thread in
            guard thread.isInInbox else { return false }
            guard !protectionStatus(for: thread).isProtected else { return false }
            return enabledRules.contains { rule in
                matches(thread: thread, rule: rule)
            }
        }
    }

    public func protectedInboxThreads(from threads: [MailThread]) -> [(thread: MailThread, reason: String)] {
        threads.compactMap { thread in
            guard thread.isInInbox else { return nil }
            let status = protectionStatus(for: thread)
            guard status.isProtected, let reason = status.reason else { return nil }
            return (thread, reason)
        }
    }

    public func matches(thread: MailThread, rule: SweepRule) -> Bool {
        guard rule.isEnabled else { return false }
        guard thread.category == rule.targetCategory else { return false }
        guard thread.ageDays >= rule.minAgeDays else { return false }
        if rule.requireRead && thread.isUnread {
            return false
        }
        return true
    }
}
