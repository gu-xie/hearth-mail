import SwiftUI

/// Reusable Warm Glass & Hearthlight surface, pill, tag, and button styles.
public struct HearthPrimaryButtonStyle: ButtonStyle {
    public let palette: HearthPalette
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
            .overlay {
                Capsule().strokeBorder(
                    LinearGradient(
                        colors: [Color.white.opacity(palette.isDark ? 0.16 : 0.24), .clear],
                        startPoint: .top,
                        endPoint: .bottom
                    ),
                    lineWidth: 0.75
                )
            }
            .hearthElevation(isEnabled ? .resting : .none)
            .opacity(isEnabled ? (configuration.isPressed ? 0.88 : 1.0) : 0.45)
            .scaleEffect(configuration.isPressed && isEnabled ? 0.975 : 1.0)
            .animation(HearthMotion.resolved(HearthMotion.press, reduceMotion: reduceMotion), value: configuration.isPressed)
    }
}

/// Emerald Send button style — strictly reserved for explicit user-initiated Send actions.
public struct HearthSendButtonStyle: ButtonStyle {
    public let palette: HearthPalette
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
            .overlay {
                Capsule().strokeBorder(
                    LinearGradient(
                        colors: [Color.white.opacity(0.28), .clear],
                        startPoint: .top,
                        endPoint: .bottom
                    ),
                    lineWidth: 0.75
                )
            }
            .shadow(
                color: isEnabled ? palette.sendEmerald.opacity(palette.isDark ? 0.34 : 0.24) : .clear,
                radius: 8,
                y: 3
            )
            .opacity(isEnabled ? (configuration.isPressed ? 0.88 : 1.0) : 0.45)
            .scaleEffect(configuration.isPressed && isEnabled ? 0.96 : 1.0)
            .animation(HearthMotion.resolved(HearthMotion.press, reduceMotion: reduceMotion), value: configuration.isPressed)
    }
}

public struct HearthChipButtonStyle: ButtonStyle {
    public let isSelected: Bool
    public let palette: HearthPalette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
            .background(isSelected ? palette.ink : palette.chip.opacity(palette.isDark ? 0.85 : 0.92), in: Capsule())
            .overlay {
                Capsule().strokeBorder(
                    palette.isHighContrast
                        ? palette.ink
                        : (isSelected ? Color.white.opacity(0.14) : palette.hairline),
                    lineWidth: palette.isHighContrast ? 1 : 0.75
                )
            }
            .shadow(
                color: isSelected ? palette.shadowColor.opacity(palette.isDark ? 0.32 : 0.14) : .clear,
                radius: 5,
                y: 2
            )
            .scaleEffect(configuration.isPressed ? 0.95 : 1.0)
            .opacity(configuration.isPressed ? 0.86 : 1.0)
            .animation(HearthMotion.resolved(HearthMotion.press, reduceMotion: reduceMotion), value: configuration.isPressed)
            .contentShape(Capsule().inset(by: -6))
    }
}

/// Tactile press-scale button style for icon buttons and rail controls.
public struct HearthTactileButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private let pressedScale: CGFloat

    public init(pressedScale: CGFloat = 0.92) {
        self.pressedScale = pressedScale
    }

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? pressedScale : 1.0)
            .opacity(configuration.isPressed ? 0.80 : 1.0)
            .animation(HearthMotion.resolved(HearthMotion.press, reduceMotion: reduceMotion), value: configuration.isPressed)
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
                isNeedsReply ? palette.replyBackground : palette.chip.opacity(palette.isDark ? 0.82 : 0.88),
                in: Capsule()
            )
            .overlay {
                Capsule().strokeBorder(
                    palette.isHighContrast
                        ? palette.ink.opacity(0.75)
                        : (isNeedsReply ? palette.ember.opacity(0.22) : palette.hairline),
                    lineWidth: palette.isHighContrast ? 1 : 0.65
                )
            }
            .lineLimit(1)
    }
}

/// Restrained atmospheric canvas beneath the app: cool mist top-left + subtle warm hearthlight bottom-right
/// so translucent chrome surfaces always have tonal richness to refract.
public struct HearthAmbientBackdrop: View {
    @Environment(\.hearthPalette) private var palette
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    public init() {}

    public var body: some View {
        ZStack {
            palette.paper
            if !palette.isHighContrast && !reduceTransparency {
                RadialGradient(
                    colors: [palette.coolMistGlow, .clear],
                    center: .topLeading,
                    startRadius: 20,
                    endRadius: 420
                )
                RadialGradient(
                    colors: [palette.hearthGlow, .clear],
                    center: .bottomTrailing,
                    startRadius: 10,
                    endRadius: 360
                )
            }
        }
        .ignoresSafeArea()
    }
}

/// Frosted mineral glass surface with tinted wash, directional top-to-bottom specular bevel,
/// dual-layer physical shadow, and automatic High Contrast / Reduce Transparency fallback.
public struct HearthGlassSurface<S: InsettableShape>: ViewModifier {
    public let material: Material
    public let shape: S
    public let elevation: HearthElevation
    public let tint: Color?

    @Environment(\.hearthPalette) private var palette
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.displayScale) private var displayScale

    public init(
        material: Material = .ultraThinMaterial,
        shape: S,
        elevation: HearthElevation = .floating,
        tint: Color? = nil
    ) {
        self.material = material
        self.shape = shape
        self.elevation = elevation
        self.tint = tint
    }

    public func body(content: Content) -> some View {
        let strokeWidth: CGFloat = palette.isHighContrast ? 1.5 : max(0.5, 1.0 / max(1.0, displayScale))
        if palette.isHighContrast || reduceTransparency {
            content
                .background(palette.card, in: shape)
                .overlay {
                    shape.strokeBorder(palette.isHighContrast ? palette.ink : palette.borderSubtle, lineWidth: strokeWidth)
                }
                .hearthElevation(elevation == .none ? .none : .resting)
        } else {
            content
                .background {
                    ZStack {
                        shape.fill(material)
                        shape.fill(tint ?? palette.glassTint)
                    }
                }
                .overlay {
                    shape.strokeBorder(
                        LinearGradient(
                            colors: [palette.specularTop, palette.hairline, palette.specularBottom],
                            startPoint: .top,
                            endPoint: .bottom
                        ),
                        lineWidth: strokeWidth
                    )
                }
                .hearthElevation(elevation)
        }
    }
}

public struct HearthCardModifier: ViewModifier {
    public let cornerRadius: CGFloat
    public let elevation: HearthElevation
    @Environment(\.hearthPalette) private var palette
    @Environment(\.displayScale) private var displayScale

    public init(cornerRadius: CGFloat = 16, elevation: HearthElevation = .resting) {
        self.cornerRadius = cornerRadius
        self.elevation = elevation
    }

    public func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        let strokeWidth: CGFloat = palette.isHighContrast ? 1.5 : max(0.5, 1.0 / max(1.0, displayScale))
        content
            .background(palette.card, in: shape)
            .overlay {
                if palette.isHighContrast {
                    shape.strokeBorder(palette.line, lineWidth: strokeWidth)
                } else {
                    shape.strokeBorder(
                        LinearGradient(
                            colors: [palette.specularTop, palette.hairline, palette.specularBottom],
                            startPoint: .top,
                            endPoint: .bottom
                        ),
                        lineWidth: strokeWidth
                    )
                }
            }
            .hearthElevation(palette.isHighContrast ? .none : elevation)
    }
}

public extension View {
    func hearthCard(cornerRadius: CGFloat = 16, elevation: HearthElevation = .resting) -> some View {
        modifier(HearthCardModifier(cornerRadius: cornerRadius, elevation: elevation))
    }

    func hearthGlass<S: InsettableShape>(
        _ material: Material = .ultraThinMaterial,
        in shape: S,
        elevation: HearthElevation = .floating,
        tint: Color? = nil
    ) -> some View {
        modifier(HearthGlassSurface(material: material, shape: shape, elevation: elevation, tint: tint))
    }
}
