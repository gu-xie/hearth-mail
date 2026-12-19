import SwiftUI

/// Adaptive layout posture for Hearth Mail iOS.
/// - `.compact`: Single-pane layout for standard iPhones and iPhone Duo Closed (cover display, 466×678pt)
///   as well as narrower cover widths (~360–390pt).
/// - `.duo`: Dual-pane split workspace for iPhone Duo Open (unfolded inner display, 669×951pt / 951×669pt)
///   and any regular-width container (>= 600pt).
public enum HearthLayoutMode: String, CaseIterable, Codable, Sendable, Equatable {
    case compact
    case duo

    public var isDuo: Bool { self == .duo }
    public var isCompact: Bool { self == .compact }
}

/// User or launch-argument override for adaptive Duo layout resolution.
public enum HearthLayoutPreference: String, CaseIterable, Codable, Sendable, Identifiable {
    case auto
    case duo
    case compact

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .auto: return "Auto"
        case .duo: return "Duo Split"
        case .compact: return "Single Pane"
        }
    }
}

/// Responsive geometry & pane-sizing helpers derived from the active `HearthLayoutMode`
/// and measured root container size.
public struct HearthLayoutMetrics: Equatable, Sendable {
    /// Width threshold (pt) separating Closed/Compact (e.g. 360–466pt) from Open/Duo (e.g. 669pt / 951pt).
    public static let duoWidthThreshold: CGFloat = 600
    /// Width threshold (pt) for extra-narrow cover displays where header spacing tightens slightly.
    public static let narrowCoverThreshold: CGFloat = 385
    /// Asymmetric trailing safe-area threshold (pt) identifying a cover-screen top-right cutout
    /// (e.g., iPhone Duo Closed `--display=1` with ~80pt trailing cutout for clock + Wi-Fi ring).
    public static let trailingCoverCutoutThreshold: CGFloat = 40
    /// Breathing room (pt) added beyond the raw trailing safe-area inset for top-band chrome.
    public static let topBandTrailingBreathingRoom: CGFloat = 12
    /// Vertical clearance (pt from screen top) to clear the bottom of the top-right status/Wi-Fi ring.
    public static let coverCutoutClearHeightDefault: CGFloat = 166
    /// Minimum width (pt) of the iPhone Duo Closed Right-Edge Thumb Rail so 44pt buttons and the 56pt
    /// Hearth Flame button always have comfortable horizontal breathing room.
    public static let coverRailMinWidth: CGFloat = 76
    /// Vertical clearance (pt from screen top) inside the Right-Edge Thumb Rail so the top-right
    /// clock and circular Wi-Fi/signal ring breathe cleanly above the first rail button.
    public static let coverRailCutoutTopHeightDefault: CGFloat = 172

    public static let inboxSplitListRatio: CGFloat = 0.38
    public static let inboxSplitMinListWidth: CGFloat = 256
    public static let inboxSplitMaxListWidth: CGFloat = 390

    public static let dualWorkspaceSplitRatio: CGFloat = 0.50
    public static let calendarInspectorMinWidth: CGFloat = 272
    public static let calendarInspectorMaxWidth: CGFloat = 340
    public static let calendarInspectorRatio: CGFloat = 0.36

    public let mode: HearthLayoutMode
    public let containerSize: CGSize
    public let safeAreaInsets: EdgeInsets

    public static let compactDefault = HearthLayoutMetrics(
        mode: .compact,
        containerSize: CGSize(width: 393, height: 852),
        safeAreaInsets: EdgeInsets()
    )

    public init(
        mode: HearthLayoutMode,
        containerSize: CGSize,
        safeAreaInsets: EdgeInsets = EdgeInsets()
    ) {
        self.mode = mode
        self.containerSize = containerSize
        self.safeAreaInsets = safeAreaInsets
    }

    /// True on asymmetric cover displays (such as iPhone Duo Closed) where the system reports the
    /// top-right camera/clock/Wi-Fi cutout as a full-height trailing safe area inset.
    public var hasTrailingCoverCutout: Bool {
        mode == .compact
            && safeAreaInsets.trailing > Self.trailingCoverCutoutThreshold
            && safeAreaInsets.leading < 20
    }

    /// Trailing clearance (pt from the full-width right edge) applied ONLY to top-band chrome
    /// that sits beside the top-right clock and circular Wi-Fi/signal ring.
    public var topBandTrailingClearance: CGFloat {
        guard hasTrailingCoverCutout else { return 0 }
        return ceil(safeAreaInsets.trailing) + Self.topBandTrailingBreathingRoom
    }

    /// Vertical height (pt from the top of the safe content area) required to clear the bottom
    /// of the top-right status/Wi-Fi ring before full-width content begins.
    public var coverCutoutClearHeight: CGFloat {
        guard hasTrailingCoverCutout else { return 0 }
        return max(148, Self.coverCutoutClearHeightDefault - safeAreaInsets.top)
    }

    /// Exact width (pt) of the dedicated Right-Edge Thumb Rail on iPhone Duo Closed cover displays,
    /// matching the trailing hardware cutout column (at least `coverRailMinWidth`).
    public var coverRailWidth: CGFloat {
        guard hasTrailingCoverCutout else { return 0 }
        return max(Self.coverRailMinWidth, ceil(safeAreaInsets.trailing))
    }

    /// Vertical clearance (pt from the top of the rail) so the system clock and circular
    /// Wi-Fi/signal ring sit cleanly in the top of the rail with zero overlap over rail buttons.
    public var coverRailCutoutTopHeight: CGFloat {
        guard hasTrailingCoverCutout else { return 0 }
        return max(152, Self.coverRailCutoutTopHeightDefault - safeAreaInsets.top)
    }

    /// True on narrower Closed/cover widths (< 385pt) where tighter horizontal rhythm avoids clipping.
    public var isNarrowCover: Bool {
        mode == .compact && containerSize.width > 0 && containerSize.width < Self.narrowCoverThreshold
    }

    /// Standard horizontal inset for top-level headers and list content.
    public var horizontalPadding: CGFloat {
        switch mode {
        case .compact:
            return isNarrowCover ? 14 : 17
        case .duo:
            return 20
        }
    }

    /// Spacing between primary header tab titles (`Inbox`, `Calendar`, `Split`).
    public var headerTabSpacing: CGFloat {
        switch mode {
        case .compact:
            return isNarrowCover ? 10 : 12
        case .duo:
            return 18
        }
    }

    /// Hairline divider width between Duo split panes.
    public var paneDividerWidth: CGFloat { 1 }

    /// Left Inbox list width in Duo Inbox split (~38%, clamped to keep both list and reader comfortable).
    public var inboxListPaneWidth: CGFloat {
        guard mode == .duo, containerSize.width > 0 else { return containerSize.width }
        let proportional = floor(containerSize.width * Self.inboxSplitListRatio)
        let upperCap = min(Self.inboxSplitMaxListWidth, floor(containerSize.width * 0.46))
        return max(Self.inboxSplitMinListWidth, min(proportional, upperCap))
    }

    /// Left Inbox list width in Duo Split workspace (~50% Mail / ~50% Calendar).
    public var splitLeftPaneWidth: CGFloat {
        guard mode == .duo, containerSize.width > 0 else { return containerSize.width }
        return floor(containerSize.width * Self.dualWorkspaceSplitRatio)
    }

    /// Trailing inline Event Inspector pane width in Duo Calendar workspace.
    public var calendarInspectorPaneWidth: CGFloat {
        guard mode == .duo, containerSize.width > 0 else { return containerSize.width }
        let proportional = floor(containerSize.width * Self.calendarInspectorRatio)
        return max(Self.calendarInspectorMinWidth, min(proportional, Self.calendarInspectorMaxWidth))
    }

    /// Resolves the active `HearthLayoutMode` from user preference, trait collection, and container width.
    public static func resolveMode(
        preference: HearthLayoutPreference,
        horizontalSizeClass: UserInterfaceSizeClass?,
        containerWidth: CGFloat
    ) -> HearthLayoutMode {
        switch preference {
        case .duo:
            return .duo
        case .compact:
            return .compact
        case .auto:
            if horizontalSizeClass == .regular || containerWidth >= duoWidthThreshold {
                return .duo
            }
            return .compact
        }
    }
}

// MARK: - Environment Keys

private struct HearthLayoutModeKey: EnvironmentKey {
    static let defaultValue: HearthLayoutMode = .compact
}

private struct HearthLayoutMetricsKey: EnvironmentKey {
    static let defaultValue: HearthLayoutMetrics = .compactDefault
}

private struct HearthIsEmbeddedInSplitKey: EnvironmentKey {
    static let defaultValue: Bool = false
}

public extension EnvironmentValues {
    /// Active Hearth adaptive layout mode (`.compact` or `.duo`).
    var hearthLayoutMode: HearthLayoutMode {
        get { self[HearthLayoutModeKey.self] }
        set { self[HearthLayoutModeKey.self] = newValue }
    }

    /// Responsive pane widths and spacing helpers for the current container size.
    var hearthLayoutMetrics: HearthLayoutMetrics {
        get { self[HearthLayoutMetricsKey.self] }
        set { self[HearthLayoutMetricsKey.self] = newValue }
    }

    /// True when a detail view (such as `ConversationView`) is rendered inside a Duo split pane
    /// rather than pushed full-screen in Compact mode.
    var hearthIsEmbeddedInSplit: Bool {
        get { self[HearthIsEmbeddedInSplitKey.self] }
        set { self[HearthIsEmbeddedInSplitKey.self] = newValue }
    }
}
