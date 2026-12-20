import SwiftUI

/// Color tokens for Hearth Mail's Hybrid design system.
/// Supports Light (mist grey / clean white), softer neutral graphite Dark (no blue-grey cast),
/// and System High Contrast modes.
public struct HearthPalette: Sendable, Equatable {
    public let paper: Color
    public let card: Color
    public let ink: Color
    public let muted: Color
    public let line: Color
    public let chip: Color
    public let track: Color
    public let selected: Color

    public let replyBackground: Color
    public let replyText: Color

    public let ember: Color
    public let fabTop: Color
    public let fabBottom: Color
    public let fabInk: Color

    public let sendEmerald: Color
    public let archiveGreen: Color
    public let snoozeSlate: Color
    public let danger: Color

    public let diffRemovedBackground: Color
    public let diffAddedBackground: Color

    public let isDark: Bool
    public let isHighContrast: Bool

    // The swipe fills sit behind white text. Icons on graphite cards need
    // separate, lighter foreground colors.
    public var successInk: Color {
        isDark ? Color(hex: isHighContrast ? 0xAEFFE3 : 0x89E4C5) : archiveGreen
    }

    public var snoozeInk: Color {
        isDark ? Color(hex: isHighContrast ? 0xE0E7FF : 0xBDCFFF) : snoozeSlate
    }

    // MARK: - Warm Glass & Hearthlight Depth Tokens

    /// Subtle translucent hairline replacing harsh 1pt solid grey strokes on cards and chrome.
    public var hairline: Color {
        if isHighContrast { return line }
        return isDark ? Color(hex: 0xEBF0F8, alpha: 0.10) : Color(hex: 0x161A22, alpha: 0.085)
    }

    /// Slightly stronger translucent border for interactive controls and elevated surfaces.
    public var borderSubtle: Color {
        if isHighContrast { return ink }
        return isDark ? Color(hex: 0xEBF0F8, alpha: 0.15) : Color(hex: 0x161A22, alpha: 0.13)
    }

    /// Overhead specular edge catch for beveled glass and elevated cards.
    public var specularTop: Color {
        if isHighContrast { return ink }
        return isDark ? Color.white.opacity(0.18) : Color.white.opacity(0.92)
    }

    /// Grounded lower edge rim complementing `specularTop`.
    public var specularBottom: Color {
        if isHighContrast { return ink }
        return isDark ? Color.black.opacity(0.36) : Color(hex: 0x161A22, alpha: 0.09)
    }

    /// Tinted frost wash layered over SwiftUI `Material` for chrome surfaces.
    public var glassTint: Color {
        if isHighContrast { return card }
        return isDark ? Color(hex: 0x1E2025, alpha: 0.56) : Color(hex: 0xF8F9FB, alpha: 0.58)
    }

    /// Brighter frosted glass wash for floating overlays, toolbars, and active segmented thumbs.
    public var glassElevatedTint: Color {
        if isHighContrast { return card }
        return isDark ? Color(hex: 0x2F333B, alpha: 0.72) : Color.white.opacity(0.76)
    }

    /// Soft atmospheric scrim behind expanded FAB pills or modal overlays.
    public var glassScrim: Color {
        isDark ? Color.black.opacity(0.42) : Color(hex: 0x161C26, alpha: 0.16)
    }

    /// Restrained warm ember wash anchored subtly behind floating hearthlight focal points.
    public var hearthGlow: Color {
        if isHighContrast { return .clear }
        return isDark ? Color(hex: 0xFFB370, alpha: 0.085) : Color(hex: 0xD97736, alpha: 0.065)
    }

    /// Soft cool mist upper atmospheric gradient wash giving translucent chrome depth to refract.
    public var coolMistGlow: Color {
        if isHighContrast { return .clear }
        return isDark ? Color(hex: 0x8C9BB5, alpha: 0.075) : Color(hex: 0xB8C5D6, alpha: 0.14)
    }

    /// Focused warm halo around active Hearth flame and unread ember accents.
    public var emberHalo: Color {
        if isHighContrast { return .clear }
        return isDark ? Color(hex: 0xFFB370, alpha: 0.30) : Color(hex: 0xD96B27, alpha: 0.24)
    }

    /// Neutral shadow base matching Hearth's cool graphite/ink tones.
    public var shadowColor: Color {
        isDark ? Color.black : Color(hex: 0x12161E)
    }

    public static func resolve(
        colorScheme: ColorScheme,
        contrast: ColorSchemeContrast = .standard
    ) -> HearthPalette {
        let isDark = colorScheme == .dark
        let isHighContrast = contrast == .increased

        if isHighContrast {
            return isDark ? .darkHighContrast : .lightHighContrast
        }
        return isDark ? .dark : .light
    }

    // Retain raw sRGB hex values for deterministic contrast verification tests.
    static let lightEmberHex: UInt32 = 0xA64915
    static let lightLineHex: UInt32 = 0x8A919C
    static let darkPaperHex: UInt32 = 0x24262A
    static let darkCardHex: UInt32 = 0x31343A
    static let darkInkHex: UInt32 = 0xF5F6F8
    static let darkMutedHex: UInt32 = 0xC8CCD4
    static let darkLineHex: UInt32 = 0x787E89
    static let darkChipHex: UInt32 = 0x474C55
    static let darkTrackHex: UInt32 = 0x1C1E22
    static let darkSelectedHex: UInt32 = 0x40454E
    static let darkEmberHex: UInt32 = 0xFFB370

    public static let light = HearthPalette(
        paper: Color(hex: 0xFAFBFC),
        card: Color(hex: 0xFFFFFF),
        ink: Color(hex: 0x20232A),
        muted: Color(hex: 0x58606C),
        line: Color(hex: lightLineHex),
        chip: Color(hex: 0xE9ECF0),
        track: Color(hex: 0xE5E8ED),
        selected: Color(hex: 0xFFFFFF),
        replyBackground: Color(hex: 0xF9EAD3),
        replyText: Color(hex: 0x814606),
        ember: Color(hex: lightEmberHex),
        fabTop: Color(hex: 0xFFFFFF),
        fabBottom: Color(hex: 0xE9EDF2),
        fabInk: Color(hex: 0x475364),
        sendEmerald: Color(hex: 0x087653),
        archiveGreen: Color(hex: 0x24755E),
        snoozeSlate: Color(hex: 0x58658D),
        danger: Color(hex: 0xB63B35),
        diffRemovedBackground: Color(hex: 0xDD7254).opacity(0.14),
        diffAddedBackground: Color(hex: 0x32B497).opacity(0.18),
        isDark: false,
        isHighContrast: false
    )

    public static let dark = HearthPalette(
        paper: Color(hex: darkPaperHex),
        card: Color(hex: darkCardHex),
        ink: Color(hex: darkInkHex),
        muted: Color(hex: darkMutedHex),
        line: Color(hex: darkLineHex),
        chip: Color(hex: darkChipHex),
        track: Color(hex: darkTrackHex),
        selected: Color(hex: darkSelectedHex),
        replyBackground: Color(hex: 0x4E3B25),
        replyText: Color(hex: 0xFFDB9E),
        ember: Color(hex: darkEmberHex),
        fabTop: Color(hex: 0x555961),
        fabBottom: Color(hex: 0x3B3E44),
        fabInk: Color(hex: 0xE2E7EE),
        sendEmerald: Color(hex: 0x087653),
        archiveGreen: Color(hex: 0x24755E),
        snoozeSlate: Color(hex: 0x58658D),
        danger: Color(hex: 0xFFAAA4),
        diffRemovedBackground: Color(hex: 0xDD7254).opacity(0.22),
        diffAddedBackground: Color(hex: 0x32B497).opacity(0.24),
        isDark: true,
        isHighContrast: false
    )

    public static let lightHighContrast = HearthPalette(
        paper: Color(hex: 0xFFFFFF),
        card: Color(hex: 0xFFFFFF),
        ink: Color(hex: 0x000000),
        muted: Color(hex: 0x2E3238),
        line: Color(hex: 0x4A4F57),
        chip: Color(hex: 0xE5E7EB),
        track: Color(hex: 0xD5D9E0),
        selected: Color(hex: 0xFFFFFF),
        replyBackground: Color(hex: 0xFCE3B6),
        replyText: Color(hex: 0x5C3000),
        ember: Color(hex: 0x9C4410),
        fabTop: Color(hex: 0xFFFFFF),
        fabBottom: Color(hex: 0xF0F2F5),
        fabInk: Color(hex: 0x000000),
        sendEmerald: Color(hex: 0x055C40),
        archiveGreen: Color(hex: 0x165E4A),
        snoozeSlate: Color(hex: 0x3D496E),
        danger: Color(hex: 0x991F1B),
        diffRemovedBackground: Color(hex: 0xDD7254).opacity(0.22),
        diffAddedBackground: Color(hex: 0x32B497).opacity(0.25),
        isDark: false,
        isHighContrast: true
    )

    public static let darkHighContrast = HearthPalette(
        paper: Color(hex: 0x141517),
        card: Color(hex: 0x232529),
        ink: Color(hex: 0xFFFFFF),
        muted: Color(hex: 0xE2E5EA),
        line: Color(hex: 0x9EA4AE),
        chip: Color(hex: 0x2F3238),
        track: Color(hex: 0x1B1D20),
        selected: Color(hex: 0x3D4149),
        replyBackground: Color(hex: 0x6B4E24),
        replyText: Color(hex: 0xFFE8BC),
        ember: Color(hex: 0xFFC085),
        fabTop: Color(hex: 0x383B42),
        fabBottom: Color(hex: 0x232529),
        fabInk: Color(hex: 0xFFFFFF),
        sendEmerald: Color(hex: 0x055C40),
        archiveGreen: Color(hex: 0x165E4A),
        snoozeSlate: Color(hex: 0x3D496E),
        danger: Color(hex: 0xFFB8B2),
        diffRemovedBackground: Color(hex: 0xDD7254).opacity(0.28),
        diffAddedBackground: Color(hex: 0x32B497).opacity(0.30),
        isDark: true,
        isHighContrast: true
    )

    /// Returns consistent per-event calendar colors for Agenda, Timeline, and 3-Day views.
    public func eventColors(for tone: CalendarEventTone) -> CalendarToneColors {
        switch (tone, isDark) {
        case (.sky, false):
            return CalendarToneColors(
                fill: Color(hex: 0xDEEBFD),
                edge: Color(hex: 0x527DAF),
                text: Color(hex: 0x193D69)
            )
        case (.sage, false):
            return CalendarToneColors(
                fill: Color(hex: 0xDAF0E9),
                edge: Color(hex: 0x38806D),
                text: Color(hex: 0x154D42)
            )
        case (.plum, false):
            return CalendarToneColors(
                fill: Color(hex: 0xEBE4FB),
                edge: Color(hex: 0x8163B0),
                text: Color(hex: 0x51367C)
            )
        case (.sky, true):
            return CalendarToneColors(
                fill: Color(hex: 0x394E68),
                edge: Color(hex: 0x99C7FF),
                text: Color(hex: 0xF1F7FF)
            )
        case (.sage, true):
            return CalendarToneColors(
                fill: Color(hex: 0x30554E),
                edge: Color(hex: 0x87D6BD),
                text: Color(hex: 0xEFFFF9)
            )
        case (.plum, true):
            return CalendarToneColors(
                fill: Color(hex: 0x534665),
                edge: Color(hex: 0xCCAFFD),
                text: Color(hex: 0xFAF4FF)
            )
        }
    }
}

public struct CalendarToneColors: Sendable, Equatable {
    public let fill: Color
    public let edge: Color
    public let text: Color
}

public extension Color {
    init(hex: UInt32, alpha: Double = 1.0) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
    }
}

private struct HearthPaletteKey: EnvironmentKey {
    static let defaultValue: HearthPalette = .light
}

public extension EnvironmentValues {
    var hearthPalette: HearthPalette {
        get { self[HearthPaletteKey.self] }
        set { self[HearthPaletteKey.self] = newValue }
    }
}

public struct HearthThemeModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var contrast

    public init() {}

    public func body(content: Content) -> some View {
        let palette = HearthPalette.resolve(colorScheme: colorScheme, contrast: contrast)
        content
            .environment(\.hearthPalette, palette)
            .tint(palette.ink)
    }
}

public extension View {
    func applyHearthTheme() -> some View {
        modifier(HearthThemeModifier())
    }
}
