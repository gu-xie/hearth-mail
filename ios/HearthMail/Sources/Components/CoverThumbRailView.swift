import SwiftUI

/// Bottom-anchored controls leave room for the system clock and Live
/// Activities. The open Duo keeps the three tabs in its header.
public struct CoverThumbRailView: View {
    public let onSelectTab: (RootTab) -> Void

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMetrics) private var metrics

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

    private var activePillFill: Color {
        palette.isDark ? palette.selected : palette.chip
    }

    public var body: some View {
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
                palette.paper
                palette.card.opacity(palette.isDark ? 0.42 : 0.88)
            }
            .ignoresSafeArea(edges: [.top, .bottom, .trailing])
        }
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(palette.line)
                .frame(width: 1)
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
                    showBadgeDot: hasUnreadInbox
                ) {
                    onSelectTab(.inbox)
                }

                railButton(
                    systemImage: "calendar",
                    label: "Calendar",
                    identifier: "coverRailTab_calendar",
                    isActive: isCalendarActive,
                    showBadgeDot: false
                ) {
                    onSelectTab(.calendar)
                }

                Rectangle()
                    .fill(palette.line)
                    .frame(width: 24, height: 1)
                    .padding(.vertical, 4)
                    .accessibilityHidden(true)
            }

            railButton(
                systemImage: "archivebox",
                label: "Mailboxes",
                identifier: metrics.mode == .compact ? "coverRailMailboxesButton" : "headerMailboxesButton",
                isActive: isMailboxesOpen,
                showBadgeDot: store.selectedAccountId != nil
            ) {
                store.isActionMenuOpen = false
                store.presentedSheet = .mailboxes
            }

            railButton(
                systemImage: "gearshape",
                label: "Settings",
                identifier: metrics.mode == .compact ? "coverRailSettingsButton" : "headerSettingsButton",
                isActive: isSettingsOpen,
                showBadgeDot: false
            ) {
                store.isActionMenuOpen = false
                store.presentedSheet = .settings
            }
        }
    }

    private func railButton(
        systemImage: String,
        label: String,
        identifier: String,
        isActive: Bool,
        showBadgeDot: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            ZStack {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(isActive ? activePillFill : Color.clear)
                    .overlay {
                        if isActive && palette.isHighContrast {
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(palette.ink, lineWidth: 1.5)
                        }
                    }

                Image(systemName: systemImage)
                    .font(.system(size: 18, weight: isActive ? .semibold : .regular))
                    .foregroundStyle(isActive ? palette.ink : palette.muted)
                    .overlay(alignment: .topTrailing) {
                        if showBadgeDot {
                            Circle()
                                .fill(palette.ember)
                                .frame(width: 6, height: 6)
                                .offset(x: 4, y: -3)
                        }
                    }
            }
            .frame(width: HearthLayoutMetrics.railButtonSize, height: HearthLayoutMetrics.railButtonSize)
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
        .accessibilityLabel(label)
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }
}
