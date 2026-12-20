import SwiftUI

/// Bottom-anchored frosted glass thumb rail leaving room for the system clock and
/// Live Activities on iPhone Duo. Uses a gliding `matchedGeometryEffect` active pill
/// and tactile haptics.
public struct CoverThumbRailView: View {
    public let onSelectTab: (RootTab) -> Void

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.displayScale) private var displayScale
    @Namespace private var railPillNamespace

    public init(onSelectTab: @escaping (RootTab) -> Void) {
        self.onSelectTab = onSelectTab
    }

    private var isInboxActive: Bool {
        store.activeTab != .calendar
    }

    private var isCalendarActive: Bool {
        store.activeTab == .calendar
    }

    private var hasUnreadInbox: Bool {
        store.inboxThreads.contains(where: \.isUnread)
    }

    private var isMailboxesOpen: Bool {
        if case .mailboxes = store.presentedSheet {
            return true
        }
        return false
    }

    private var isSettingsOpen: Bool {
        if case .settings = store.presentedSheet {
            return true
        }
        return false
    }

    public var body: some View {
        let strokeWidth: CGFloat = palette.isHighContrast ? 1.5 : max(0.5, 1.0 / max(1.0, displayScale))
        VStack(spacing: 0) {
            Spacer(minLength: 0)
            // The open shortcut menu replaces the rail buttons, including
            // their VoiceOver targets. Its fixed footer stays in place.
            if !store.isActionMenuOpen {
                controls.transition(.opacity)
            }

            Color.clear
                .frame(height: HearthActionButton.buttonSize + HearthActionButton.bottomInset + HearthLayoutMetrics.railFlameGap)
                .accessibilityHidden(true)
        }
        .frame(width: metrics.statusRailWidth)
        .frame(maxHeight: .infinity, alignment: .top)
        .background {
            ZStack {
                if palette.isHighContrast || reduceTransparency {
                    palette.paper
                    palette.card.opacity(palette.isDark ? 0.50 : 0.90)
                } else {
                    Rectangle().fill(.ultraThinMaterial)
                    palette.glassTint
                    LinearGradient(
                        colors: [.clear, palette.hearthGlow],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                }
            }
            .ignoresSafeArea(edges: [.top, .bottom, .trailing])
        }
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(palette.isHighContrast ? palette.line : palette.hairline)
                .frame(width: strokeWidth)
                .ignoresSafeArea(edges: [.top, .bottom])
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("coverThumbRail")
    }

    private var controls: some View {
        VStack(spacing: HearthLayoutMetrics.railButtonSpacing) {
            if metrics.mode == .compact {
                railButton(
                    systemImage: isInboxActive ? "tray.fill" : "tray",
                    label: "Inbox",
                    identifier: "coverRailTab_inbox",
                    isActive: isInboxActive,
                    isTabPill: true,
                    showBadgeDot: hasUnreadInbox
                ) {
                    HearthHaptics.selection()
                    onSelectTab(.inbox)
                }

                railButton(
                    systemImage: isCalendarActive ? "calendar.circle.fill" : "calendar",
                    label: "Calendar",
                    identifier: "coverRailTab_calendar",
                    isActive: isCalendarActive,
                    isTabPill: true,
                    showBadgeDot: false
                ) {
                    HearthHaptics.selection()
                    onSelectTab(.calendar)
                }

                Rectangle()
                    .fill(palette.isHighContrast ? palette.line : palette.hairline)
                    .frame(width: 24, height: 1)
                    .padding(.vertical, 4)
                    .accessibilityHidden(true)
            }

            railButton(
                systemImage: "tray.2",
                label: "Mailboxes",
                identifier: metrics.mode == .compact ? "coverRailMailboxesButton" : "headerMailboxesButton",
                isActive: isMailboxesOpen,
                isTabPill: false,
                showBadgeDot: store.selectedAccountId != nil
            ) {
                HearthHaptics.tap()
                store.isActionMenuOpen = false
                store.presentedSheet = .mailboxes
            }

            railButton(
                systemImage: "gearshape",
                label: "Settings",
                identifier: metrics.mode == .compact ? "coverRailSettingsButton" : "headerSettingsButton",
                isActive: isSettingsOpen,
                isTabPill: false,
                showBadgeDot: false
            ) {
                HearthHaptics.tap()
                store.isActionMenuOpen = false
                store.presentedSheet = .settings
            }
        }
        .animation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion), value: store.activeTab)
    }

    private func railButton(
        systemImage: String,
        label: String,
        identifier: String,
        isActive: Bool,
        isTabPill: Bool,
        showBadgeDot: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            ZStack {
                if isActive {
                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                        .fill(palette.isDark ? palette.selected : palette.glassElevatedTint)
                        .overlay {
                            RoundedRectangle(cornerRadius: 13, style: .continuous)
                                .strokeBorder(
                                    palette.isHighContrast ? palette.ink : palette.specularTop,
                                    lineWidth: palette.isHighContrast ? 1.5 : 0.75
                                )
                        }
                        .shadow(
                            color: palette.shadowColor.opacity(palette.isDark ? 0.36 : 0.10),
                            radius: 6,
                            y: 2
                        )
                        .modifier(OptionalRailMatchedGeometry(active: isTabPill, namespace: railPillNamespace))
                }

                Image(systemName: systemImage)
                    .font(.system(size: 18, weight: isActive ? .semibold : .regular))
                    .foregroundStyle(isActive ? palette.ink : palette.muted)
                    .overlay(alignment: .topTrailing) {
                        if showBadgeDot {
                            Circle()
                                .fill(palette.ember)
                                .frame(width: 6.5, height: 6.5)
                                .shadow(color: palette.emberHalo, radius: 3)
                                .offset(x: 4, y: -3)
                        }
                    }
            }
            .frame(width: HearthLayoutMetrics.railButtonSize, height: HearthLayoutMetrics.railButtonSize)
            .contentShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.90))
        .accessibilityIdentifier(identifier)
        .accessibilityLabel(label)
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }
}

private struct OptionalRailMatchedGeometry: ViewModifier {
    let active: Bool
    let namespace: Namespace.ID

    func body(content: Content) -> some View {
        if active {
            content.matchedGeometryEffect(id: "railActiveTabPill", in: namespace)
        } else {
            content
        }
    }
}
