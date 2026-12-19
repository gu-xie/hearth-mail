import SwiftUI

/// Dedicated Right-Edge Thumb Rail for iPhone Duo Closed cover displays (`hasTrailingCoverCutout`).
/// Embraces the right hardware cutout column cleanly:
/// - Top zone clears the system clock and circular Wi-Fi/signal ring (`coverRailCutoutTopHeight`).
/// - Middle ergonomic thumb zone houses Inbox, Calendar, hairline divider, Mailboxes, and Settings.
/// - Bottom foot reserves a clean centered slot for the 56pt Hearth Flame action button.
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
            // Top zone: clear spacer for the system clock and circular Wi-Fi/signal ring
            Color.clear
                .frame(height: metrics.coverRailCutoutTopHeight)
                .accessibilityHidden(true)

            // Middle ergonomic thumb zone
            VStack(spacing: 10) {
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

                railButton(
                    systemImage: "archivebox",
                    label: "Mailboxes",
                    identifier: "coverRailMailboxesButton",
                    isActive: isMailboxesOpen,
                    showBadgeDot: store.selectedAccountId != nil
                ) {
                    store.isActionMenuOpen = false
                    store.presentedSheet = .mailboxes
                }

                railButton(
                    systemImage: "gearshape",
                    label: "Settings",
                    identifier: "coverRailSettingsButton",
                    isActive: isSettingsOpen,
                    showBadgeDot: false
                ) {
                    store.isActionMenuOpen = false
                    store.presentedSheet = .settings
                }
            }

            Spacer(minLength: 12)

            // Bottom foot: reserved centered slot for the 56pt Hearth Flame action button
            Color.clear
                .frame(height: HearthActionButton.buttonSize + HearthActionButton.bottomInset)
                .accessibilityHidden(true)
        }
        .frame(width: metrics.coverRailWidth)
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
        .accessibilityIdentifier("coverThumbRail")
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
            .frame(width: 44, height: 44)
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
        .accessibilityLabel(label)
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }
}
