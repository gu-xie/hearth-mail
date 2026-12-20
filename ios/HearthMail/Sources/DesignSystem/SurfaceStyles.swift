import SwiftUI

/// Reusable Hybrid surface, pill, tag, and button styles.
public struct HearthPrimaryButtonStyle: ButtonStyle {
    public let palette: HearthPalette

    public init(palette: HearthPalette) {
        self.palette = palette
    }

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(HearthTypography.controlBold)
            .foregroundStyle(palette.paper)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .padding(.horizontal, 18)
            .background(palette.ink, in: Capsule())
            .opacity(configuration.isPressed ? 0.85 : 1.0)
            .scaleEffect(configuration.isPressed ? 0.985 : 1.0)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

/// Emerald Send button style — strictly reserved for explicit user-initiated Send actions.
public struct HearthSendButtonStyle: ButtonStyle {
    public let palette: HearthPalette

    public init(palette: HearthPalette) {
        self.palette = palette
    }

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(HearthTypography.controlBold)
            .foregroundStyle(Color.white)
            .padding(.vertical, 9)
            .padding(.horizontal, 16)
            .background(palette.sendEmerald, in: Capsule())
            .opacity(configuration.isPressed ? 0.88 : 1.0)
            .scaleEffect(configuration.isPressed ? 0.97 : 1.0)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

public struct HearthChipButtonStyle: ButtonStyle {
    public let isSelected: Bool
    public let palette: HearthPalette

    public init(isSelected: Bool, palette: HearthPalette) {
        self.isSelected = isSelected
        self.palette = palette
    }

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(HearthTypography.chip)
            .foregroundStyle(isSelected ? palette.paper : palette.ink)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(isSelected ? palette.ink : palette.chip, in: Capsule())
            .overlay {
                Capsule().strokeBorder(
                    palette.isHighContrast ? palette.ink : (isSelected ? Color.clear : palette.line.opacity(palette.isDark ? 0.55 : 0.0)),
                    lineWidth: palette.isHighContrast ? 1 : 0.75
                )
            }
            .opacity(configuration.isPressed ? 0.82 : 1.0)
    }
}

public struct HearthTagView: View {
    public let text: String
    public let isNeedsReply: Bool
    @Environment(\.hearthPalette) private var palette

    public init(_ text: String, isNeedsReply: Bool = false) {
        self.text = text
        self.isNeedsReply = isNeedsReply
    }

    public var body: some View {
        Text(text)
            .font(HearthTypography.tag)
            .foregroundStyle(isNeedsReply ? palette.replyText : palette.ink)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(
                isNeedsReply ? palette.replyBackground : palette.chip,
                in: Capsule()
            )
            .overlay {
                Capsule().strokeBorder(
                    palette.isHighContrast ? palette.ink.opacity(0.75) : (palette.isDark && !isNeedsReply ? palette.line.opacity(0.5) : Color.clear),
                    lineWidth: palette.isHighContrast ? 1 : 0.75
                )
            }
            .lineLimit(1)
    }
}

public struct HearthCardModifier: ViewModifier {
    public let cornerRadius: CGFloat
    @Environment(\.hearthPalette) private var palette

    public init(cornerRadius: CGFloat = 16) {
        self.cornerRadius = cornerRadius
    }

    @Environment(\.displayScale) private var displayScale

    public func body(content: Content) -> some View {
        content
            .background(palette.card, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(
                        palette.line,
                        lineWidth: palette.isHighContrast ? 1.5 : max(0.5, 1.0 / max(1.0, displayScale))
                    )
            }
    }
}

public extension View {
    func hearthCard(cornerRadius: CGFloat = 16) -> some View {
        modifier(HearthCardModifier(cornerRadius: cornerRadius))
    }
}
