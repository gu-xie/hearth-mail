import Foundation

/// Deterministic on-device mail classifier mirroring `DecisionProvider` in `CONTRACTS.md`.
/// Never sends data off-device (`leavesDevice == false`).
public struct ClassifierEngine: ClassifierProtocol, Sendable {
    public let leavesDevice: Bool = false

    public init() {}

    // Precompiled word-boundary patterns avoid false positives like "sale alert",
    // "wholesale", "issue with your order", or "flight connection".
    private static let securityPattern = compile(
        #"\b(?:security\s+alert|new\s+sign[- ]in|sign[- ]in\s+(?:attempt|alert|detected|warning)|password\s+reset|reset\s+your\s+password|verification\s+code|one[- ]time\s+(?:code|passcode|password)|two[- ]factor|2fa|suspicious\s+activity|unauthorized\s+(?:access|sign[- ]in)|login\s+alert|verify\s+your\s+account)\b"#
    )
    // Conservative authentication/credential gate kept separate from category labels
    // so OTPs, sign-in codes, magic links, and recovery codes never leave the device.
    private static let standaloneAuthPhrases: [String] = [
        "sign-in code", "login code", "verification code", "security code",
        "authentication code", "auth code", "access code", "passcode",
        "one-time code", "one-time passcode", "one-time password", "one-time link",
        "temporary password", "password reset", "reset your password",
        "two-factor", "2fa", "recovery code", "recovery codes",
        "backup code", "backup codes", "magic link", "account recovery",
        "recover your account", "sign-in link", "login link", "authentication link",
        "click here to sign in", "click to sign in", "click here to log in",
        "click to log in", "use this link to sign in", "use this link to log in",
        "confirm your identity", "confirm your sign-in", "verify your account",
        "verify your identity", "verify your email", "single-use code",
        "single-use link", "new sign-in", "suspicious activity",
        "unauthorized access", "unauthorized sign-in", "finish signing in"
    ]
    private static let codeContextPhrases: [String] = [
        "sign in", "signing in", "sign-in", "log in", "logging in", "log-in",
        "verify", "verification", "authenticate", "authentication", "one-time",
        "expires in", "do not share", "never share", "passcode", "security code",
        "your code", "use code", "enter code"
    ]
    private static let authURLPathPattern = compile(
        #"https?://[^\s<>"]*/(?:login|signin|sign-in|auth|verify|recover|reset|magic|sso)(?:[/?#\s<>"]|$)"#
    )
    private static let authURLPromptPhrases: [String] = [
        "sign in", "sign-in", "signin", "log in", "log-in", "login",
        "recover", "reset", "verify", "magic link"
    ]
    private static let numericCodePattern = compile(#"\b\d{4,8}\b"#)
    private static let otpWordPattern = compile(#"\botp\b"#)
    private static let loginPinWordPattern = compile(#"\b(?:login|signin|pin)\b"#)
    private static let loginWordPattern = compile(#"\b(?:login|signin)\b"#)

    private static func normalizeForSensitivity(_ raw: String) -> String {
        var out = ""
        out.reserveCapacity(raw.count)
        var pendingSpace = false
        for scalar in raw.unicodeScalars {
            if scalar.properties.isDefaultIgnorableCodePoint {
                continue
            }
            if scalar.properties.isDash {
                if pendingSpace { out.append(" "); pendingSpace = false }
                out.append("-")
            } else if scalar.properties.isWhitespace {
                if !out.isEmpty { pendingSpace = true }
            } else {
                if pendingSpace { out.append(" "); pendingSpace = false }
                out.unicodeScalars.append(scalar)
            }
        }
        return out.lowercased()
    }

    public func isSensitiveContent(subject: String, body: String) -> Bool {
        let normalized = Self.normalizeForSensitivity("\(subject) \(body)")
        if Self.standaloneAuthPhrases.contains(where: { normalized.contains($0) }) {
            return true
        }
        if Self.matches(Self.otpWordPattern, in: normalized) {
            return true
        }
        // Order-independent, multiline contextual numeric code detection.
        if Self.matches(Self.numericCodePattern, in: normalized)
            && (Self.codeContextPhrases.contains(where: { normalized.contains($0) })
                || Self.matches(Self.loginPinWordPattern, in: normalized)) {
            return true
        }
        // Contextual authentication/recovery URL detection.
        if Self.matches(Self.authURLPathPattern, in: normalized)
            && (Self.authURLPromptPhrases.contains(where: { normalized.contains($0) })
                || Self.matches(Self.loginWordPattern, in: normalized)) {
            return true
        }
        return false
    }
    private static let receiptPattern = compile(
        #"\b(?:receipt|invoice|payment\s+(?:received|confirmed|confirmation|processed)|order\s+total|amount\s+paid|billing\s+statement)\b"#
    )
    private static let shippingPattern = compile(
        #"\b(?:parcel|package\s+(?:is|has|will|out\s+for|delivered|shipped)|out\s+for\s+delivery|shipped|delivery\s+(?:status|update|notice)|tracking\s+number|in\s+transit)\b"#
    )
    private static let promoPattern = compile(
        #"\b(?:sale|discount|save\s+on|promo\s+code|coupon|limited[- ]time\s+offer)\b|\d+%\s*off\b"#
    )
    private static let newsletterPattern = compile(
        #"\b(?:newsletter|constellations|weekly\s+issue|latest\s+issue|winter\s+issue|issue\s*#?\d+|print\s+journal|planting\s+guide|field\s+notes|unsubscribe)\b"#
    )
    private static let socialPattern = compile(
        #"\b(?:accepted\s+your\s+invitation|new\s+connection|connection\s+request|followed\s+you|sent\s+you\s+a\s+message\s+on)\b"#
    )
    private static let forumPattern = compile(
        #"\b(?:forum|community\s+digest|weekly\s+digest|thread\s+reply|mailing\s+list)\b"#
    )
    private static let personalPattern = compile(
        #"\b(?:confirm|can\s+you|samples|are\s+you\s+free|see\s+you)\b"#
    )

    private static func compile(_ pattern: String) -> NSRegularExpression? {
        try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
    }

    private static func matches(_ regex: NSRegularExpression?, in text: String) -> Bool {
        guard let regex else { return false }
        let range = NSRange(location: 0, length: (text as NSString).length)
        return regex.firstMatch(in: text, options: [], range: range) != nil
    }

    public func classify(
        senderName: String,
        senderEmail: String,
        subject: String,
        body: String
    ) -> ClassificationResult {
        let haystack = "\(senderName) \(senderEmail) \(subject) \(body)"

        if Self.matches(Self.securityPattern, in: haystack) {
            return ClassificationResult(
                category: .security,
                confidence: 0.96,
                reason: "Sign-in or security alert",
                isUncertain: false
            )
        }
        if Self.matches(Self.receiptPattern, in: haystack) {
            return ClassificationResult(
                category: .receipts,
                confidence: 0.95,
                reason: "Payment confirmation",
                isUncertain: false
            )
        }
        if Self.matches(Self.shippingPattern, in: haystack) {
            return ClassificationResult(
                category: .shipping,
                confidence: 0.94,
                reason: "Delivery status",
                isUncertain: false
            )
        }
        if Self.matches(Self.promoPattern, in: haystack) {
            return ClassificationResult(
                category: .promotions,
                confidence: 0.91,
                reason: "Discount offer",
                isUncertain: false
            )
        }
        if Self.matches(Self.newsletterPattern, in: haystack) {
            return ClassificationResult(
                category: .newsletters,
                confidence: 0.93,
                reason: "Recurring publication",
                isUncertain: false
            )
        }
        if Self.matches(Self.socialPattern, in: haystack) {
            return ClassificationResult(
                category: .social,
                confidence: 0.90,
                reason: "Social network activity",
                isUncertain: false
            )
        }
        if Self.matches(Self.forumPattern, in: haystack) {
            return ClassificationResult(
                category: .forums,
                confidence: 0.87,
                reason: "Community discussion",
                isUncertain: false
            )
        }
        if Self.matches(Self.personalPattern, in: haystack) {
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
