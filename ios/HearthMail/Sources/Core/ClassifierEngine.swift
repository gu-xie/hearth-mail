import Foundation

/// Deterministic on-device mail classifier mirroring `DecisionProvider` in `CONTRACTS.md`.
/// Never sends data off-device (`leavesDevice == false`).
public struct ClassifierEngine: ClassifierProtocol, Sendable {
    public let leavesDevice: Bool = false

    public init() {}

    public func classify(
        senderName: String,
        senderEmail: String,
        subject: String,
        body: String
    ) -> ClassificationResult {
        let haystack = "\(senderName) \(senderEmail) \(subject) \(body)".lowercased()

        if haystack.contains("security") || haystack.contains("sign-in") || haystack.contains("password") || haystack.contains("alert") {
            return ClassificationResult(
                category: .security,
                confidence: 0.96,
                reason: "Sign-in or security alert",
                isUncertain: false
            )
        }
        if haystack.contains("receipt") || haystack.contains("invoice") || haystack.contains("payment") || haystack.contains("order total") {
            return ClassificationResult(
                category: .receipts,
                confidence: 0.95,
                reason: "Payment confirmation",
                isUncertain: false
            )
        }
        if haystack.contains("parcel") || haystack.contains("package") || haystack.contains("shipped") || haystack.contains("delivery") {
            return ClassificationResult(
                category: .shipping,
                confidence: 0.94,
                reason: "Delivery status",
                isUncertain: false
            )
        }
        if haystack.contains("sale") || haystack.contains("discount") || haystack.contains("% off") || haystack.contains("save on") {
            return ClassificationResult(
                category: .promotions,
                confidence: 0.91,
                reason: "Discount offer",
                isUncertain: false
            )
        }
        if haystack.contains("newsletter") || haystack.contains("issue") || haystack.contains("guide") || haystack.contains("journal") || haystack.contains("constellations") {
            return ClassificationResult(
                category: .newsletters,
                confidence: 0.93,
                reason: "Recurring publication",
                isUncertain: false
            )
        }
        if haystack.contains("invitation") || haystack.contains("connection") || haystack.contains("followed you") {
            return ClassificationResult(
                category: .social,
                confidence: 0.90,
                reason: "Social network activity",
                isUncertain: false
            )
        }
        if haystack.contains("forum") || haystack.contains("digest") || haystack.contains("thread reply") {
            return ClassificationResult(
                category: .forums,
                confidence: 0.87,
                reason: "Community discussion",
                isUncertain: false
            )
        }
        if haystack.contains("confirm") || haystack.contains("can you") || haystack.contains("samples") {
            return ClassificationResult(
                category: .primary,
                confidence: 0.92,
                reason: "Personal conversation",
                isUncertain: false
            )
        }

        return ClassificationResult(
            category: .primary,
            confidence: 0.62,
            reason: "Kept in Primary for review",
            isUncertain: true
        )
    }
}
