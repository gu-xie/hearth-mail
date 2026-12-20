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
    public static let coverRailMinWidth: CGFloat = 76
    public static let railButtonSpacing: CGFloat = 10
    public static let railButtonSize: CGFloat = 44
    public static let railFlameGap: CGFloat = 30

    public static let inboxSplitListRatio: CGFloat = 0.38
    public static let inboxSplitMinListWidth: CGFloat = 256
    public static let inboxSplitMaxListWidth: CGFloat = 390

    public static let dualWorkspaceSplitRatio: CGFloat = 0.48
    /// Reader widths below this threshold switch to compact horizontal padding and icon-first pills.
    public static let compactReaderPaneThreshold: CGFloat = 360
    /// Ultra-constrained reader widths below this threshold collapse secondary actions into an overflow menu.
    public static let overflowReaderPaneThreshold: CGFloat = 260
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

    /// Both Duo displays can have a vertical status area. Symmetric
    /// landscape safe areas belong to the ordinary phone layout.
    public var hasStatusRail: Bool {
        safeAreaInsets.trailing > Self.trailingCoverCutoutThreshold && safeAreaInsets.leading < 20
    }

    public var hasTrailingCoverCutout: Bool { mode == .compact && hasStatusRail }

    public var statusRailWidth: CGFloat {
        guard hasStatusRail else { return 0 }
        return max(Self.coverRailMinWidth, ceil(safeAreaInsets.trailing))
    }

    public var workspaceWidth: CGFloat { max(0, containerSize.width - statusRailWidth) }

    /// System sheets honor their own inset. Avoid padding for the rail again.
    public var sheetMetrics: HearthLayoutMetrics {
        HearthLayoutMetrics(mode: mode, containerSize: CGSize(width: workspaceWidth, height: containerSize.height))
    }

    /// True on narrower Closed/cover widths (< 385pt usable workspace width, accounting for any trailing status rail)
    /// where tighter horizontal rhythm avoids clipping.
    public var isNarrowCover: Bool {
        mode == .compact && workspaceWidth > 0 && workspaceWidth < Self.narrowCoverThreshold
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
        let proportional = floor(workspaceWidth * Self.inboxSplitListRatio)
        let upperCap = min(Self.inboxSplitMaxListWidth, floor(workspaceWidth * 0.46))
        return max(Self.inboxSplitMinListWidth, min(proportional, upperCap))
    }

    /// Left Inbox list width in Duo Split workspace (~48% Mail / ~52% Calendar or Reader,
    /// giving the Split reader enough breathing room alongside a trailing status rail).
    public var splitLeftPaneWidth: CGFloat {
        guard mode == .duo, containerSize.width > 0 else { return containerSize.width }
        let proportional = floor(workspaceWidth * Self.dualWorkspaceSplitRatio)
        return max(Self.inboxSplitMinListWidth, min(proportional, workspaceWidth - 280))
    }

    /// Trailing pane width in Duo Split workspace (Calendar or Conversation reader).
    public var splitRightPaneWidth: CGFloat {
        guard mode == .duo, containerSize.width > 0 else { return containerSize.width }
        return max(0, workspaceWidth - splitLeftPaneWidth - paneDividerWidth)
    }

    /// Trailing pane width in Duo Inbox split (live Conversation reader).
    public var inboxReaderPaneWidth: CGFloat {
        guard mode == .duo, containerSize.width > 0 else { return containerSize.width }
        return max(0, workspaceWidth - inboxListPaneWidth - paneDividerWidth)
    }

    /// Bottom scroll clearance for lists/readers: slim when the flame docks in the trailing rail.
    public var bottomScrollClearance: CGFloat {
        hasStatusRail ? 24 : 112
    }

    /// Trailing inline Event Inspector pane width in Duo Calendar workspace.
    public var calendarInspectorPaneWidth: CGFloat {
        guard mode == .duo, containerSize.width > 0 else { return containerSize.width }
        let proportional = floor(workspaceWidth * Self.calendarInspectorRatio)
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
