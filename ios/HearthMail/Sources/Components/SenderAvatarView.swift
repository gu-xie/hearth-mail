import SwiftUI

/// Warm, deterministic monogram avatar derived from sender name/email.
/// Never fetches remote images or tracking pixels.
public struct SenderAvatarView: View {
    public let name: String
    public let email: String
    public let size: CGFloat

    @Environment(\.hearthPalette) private var palette

    public init(name: String, email: String = "", size: CGFloat = 32) {
        self.name = name
        self.email = email
        self.size = size
    }

    private var initials: String {
        let cleaned = name
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\"'<>")))
        let words = cleaned.split(whereSeparator: { $0.isWhitespace || $0 == "." || $0 == "_" || $0 == "-" })
            .filter { !$0.isEmpty }
        if words.count >= 2,
           let first = words.first?.first,
           let last = words.last?.first {
            return String([first, last]).uppercased()
        }
        if let first = cleaned.first {
            return String(first).uppercased()
        }
        if let fallback = email.trimmingCharacters(in: .whitespacesAndNewlines).first {
            return String(fallback).uppercased()
        }
        return "?"
    }

    private var tone: CalendarEventTone {
        let seed = (email.isEmpty ? name : email).lowercased()
        let hash = seed.unicodeScalars.reduce(5381) { (($0 << 5) &+ $0) &+ Int($1.value) }
        let cases = CalendarEventTone.allCases
        return cases[abs(hash) % cases.count]
    }

    public var body: some View {
        let colors = palette.eventColors(for: tone)
        Text(initials)
            .font(.system(size: max(10, size * 0.39), weight: .semibold, design: .default))
            .foregroundStyle(colors.text)
            .frame(width: size, height: size)
            .background(colors.fill, in: Circle())
            .overlay {
                Circle().strokeBorder(colors.edge.opacity(palette.isDark ? 0.55 : 0.35), lineWidth: 1)
            }
            .accessibilityHidden(true)
    }
}
