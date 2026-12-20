import SwiftUI

/// Persistent floating Hearth flame action button anchored at identical bottom-right coordinates
/// across Inbox and all Calendar views (muscle memory invariant).
/// Tapping expands equal-width staggered micro-pill shortcuts directly above the button —
/// with no surrounding card/panel and no "Actions" title.
public struct HearthActionButton: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMetrics) private var metrics

    public static let buttonSize: CGFloat = 56
    public static let trailingInset: CGFloat = 16
    public static let bottomInset: CGFloat = 20

    public init() {}

    private var isHiddenForScroll: Bool {
        !metrics.hasStatusRail && store.isScrolling && !store.isActionMenuOpen
    }

    private var effectiveTrailingInset: CGFloat {
        if metrics.hasStatusRail {
            return max(8, (metrics.statusRailWidth - Self.buttonSize) / 2)
        }
        return Self.trailingInset
    }

    public var body: some View {
        ZStack(alignment: .bottomTrailing) {
            if store.isActionMenuOpen {
                Color(hex: palette.isDark ? 0x000000 : 0x293343)
                    .opacity(palette.isDark ? 0.36 : 0.14)
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture {
                        closeMenu()
                    }
                    .transition(.opacity)
                    .accessibilityLabel("Dismiss shortcuts")
            }

            VStack(alignment: .trailing, spacing: 14) {
                if store.isActionMenuOpen {
                    quickPillsStack
                }

                floatingFlameButton
            }
            .padding(.trailing, effectiveTrailingInset)
            .padding(.bottom, Self.bottomInset)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
        .animation(.easeOut(duration: 0.18), value: store.isActionMenuOpen)
        .animation(.easeInOut(duration: 0.18), value: isHiddenForScroll)
    }

    // MARK: - Equal-Width Staggered Micro-Pills

    private var quickPillsStack: some View {
        let items = currentShortcutItems
        return VStack(alignment: .trailing, spacing: 9) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                let distanceFromThumb = items.count - 1 - index
                QuickShortcutPill(
                    item: item,
                    staggerDelay: Double(distanceFromThumb) * 0.032
                ) {
                    closeMenu()
                    item.action()
                }
            }
        }
    }

    private var currentShortcutItems: [HearthShortcutItem] {
        switch store.activeTab {
        case .inbox:
            // Ordered top-to-bottom so Compose sits closest to the thumb
            return [
                HearthShortcutItem(
                    id: "history",
                    title: "History & Undo",
                    systemImage: "clock.arrow.circlepath",
                    trailingDetail: store.history.isEmpty ? nil : "\(store.history.filter { !$0.isUndone }.count)"
                ) {
                    store.presentedSheet = .history
                },
                HearthShortcutItem(
                    id: "auto-sweep",
                    title: store.connected ? "Sweep rules" : "Auto-Sweep",
                    systemImage: "clock",
                    trailingDetail: store.connected ? nil : store.sweepMode == .automatic ? "On" : (store.sweepMode == .assist ? "Assist" : "Off")
                ) {
                    store.presentedSheet = .autoSweep
                },
                HearthShortcutItem(
                    id: "review-sweep",
                    title: "Review Sweep",
                    systemImage: "archivebox",
                    trailingDetail: "\(store.suggestedSweepThreads.count)"
                ) {
                    store.presentedSheet = .reviewSweep
                },
                HearthShortcutItem(
                    id: "compose",
                    title: "Compose",
                    systemImage: "plus",
                    trailingDetail: nil
                ) {
                    store.startNewDraft()
                }
            ]

        case .calendar:
            // Ordered top-to-bottom so New Event sits closest to the thumb
            return [
                HearthShortcutItem(
                    id: "next-week",
                    title: "Next Week",
                    systemImage: "arrow.right",
                    trailingDetail: nil
                ) {
                    withAnimation(.easeOut(duration: 0.2)) {
                        store.goToNextWeek()
                    }
                },
                HearthShortcutItem(
                    id: "go-to-today",
                    title: "Go to Today",
                    systemImage: "calendar",
                    trailingDetail: nil
                ) {
                    withAnimation(.easeOut(duration: 0.2)) {
                        store.goToToday()
                    }
                },
                HearthShortcutItem(
                    id: "new-event",
                    title: "New Event",
                    systemImage: "plus",
                    trailingDetail: nil
                ) {
                    store.presentedSheet = .newEvent(
                        prefillTitle: nil,
                        prefillDate: store.suggestedEventStart
                    )
                }
            ]

        case .split:
            // Duo Split contextual shortcuts: ordered top-to-bottom so Compose & New Event sit closest to thumb
            return [
                HearthShortcutItem(
                    id: "history",
                    title: "History & Undo",
                    systemImage: "clock.arrow.circlepath",
                    trailingDetail: store.history.isEmpty ? nil : "\(store.history.filter { !$0.isUndone }.count)"
                ) {
                    store.presentedSheet = .history
                },
                HearthShortcutItem(
                    id: "review-sweep",
                    title: "Review Sweep",
                    systemImage: "archivebox",
                    trailingDetail: "\(store.suggestedSweepThreads.count)"
                ) {
                    store.presentedSheet = .reviewSweep
                },
                HearthShortcutItem(
                    id: "new-event",
                    title: "New Event",
                    systemImage: "calendar.badge.plus",
                    trailingDetail: nil
                ) {
                    store.presentedSheet = .newEvent(
                        prefillTitle: nil,
                        prefillDate: store.suggestedEventStart
                    )
                },
                HearthShortcutItem(
                    id: "compose",
                    title: "Compose",
                    systemImage: "plus",
                    trailingDetail: nil
                ) {
                    store.startNewDraft()
                }
            ]
        }
    }

    // MARK: - Floating Flame Button

    private var floatingFlameButton: some View {
        Button {
            withAnimation(.spring(response: 0.24, dampingFraction: 0.84)) {
                store.isActionMenuOpen.toggle()
            }
        } label: {
            ZStack {
                Circle()
                    .fill(
                        LinearGradient(
                            colors: [palette.fabTop, palette.fabBottom],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )
                    .overlay {
                        Circle()
                            .strokeBorder(
                                palette.isHighContrast
                                    ? palette.ink
                                    : (palette.isDark ? Color.white.opacity(0.16) : Color.white.opacity(0.68)),
                                lineWidth: palette.isHighContrast ? 1.5 : 1
                            )
                    }
                    .shadow(
                        color: palette.isDark
                            ? Color.black.opacity(0.42)
                            : Color(hex: 0x182332).opacity(0.20),
                        radius: 8,
                        x: 0,
                        y: 4
                    )

                HearthFlameIcon(size: 34, palette: palette)
            }
            .frame(width: Self.buttonSize, height: Self.buttonSize)
        }
        .buttonStyle(HearthFABPressStyle())
        .opacity(isHiddenForScroll ? 0 : 1)
        .allowsHitTesting(!isHiddenForScroll)
        .accessibilityIdentifier("hearthActionButton")
        .accessibilityLabel("Hearth shortcuts")
        .accessibilityValue(store.isActionMenuOpen ? "Expanded" : "Collapsed")
    }

    private func closeMenu() {
        withAnimation(.easeOut(duration: 0.16)) {
            store.isActionMenuOpen = false
        }
    }
}

private struct HearthShortcutItem: Identifiable {
    let id: String
    let title: String
    let systemImage: String
    let trailingDetail: String?
    let action: () -> Void
}

private struct QuickShortcutPill: View {
    let item: HearthShortcutItem
    let staggerDelay: Double
    let onTap: () -> Void

    @Environment(\.hearthPalette) private var palette
    @State private var appeared = false

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 10) {
                Image(systemName: item.systemImage)
                    .font(.system(size: 15, weight: .medium))
                    .frame(width: 18, alignment: .center)
                    .foregroundStyle(palette.ink)

                Text(item.title)
                    .font(HearthTypography.control)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.82)

                Spacer(minLength: 4)

                if let detail = item.trailingDetail {
                    Text(detail)
                        .font(HearthTypography.timestamp)
                        .foregroundStyle(palette.muted)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 16)
            .frame(width: 200, height: 44)
            .background(palette.card, in: Capsule())
            .overlay {
                Capsule()
                    .strokeBorder(
                        palette.isHighContrast ? palette.ink : palette.line,
                        lineWidth: palette.isHighContrast ? 1.5 : 1
                    )
            }
            .shadow(
                color: Color.black.opacity(palette.isDark ? 0.34 : 0.12),
                radius: 10,
                x: 0,
                y: 4
            )
        }
        .buttonStyle(HearthPillPressStyle())
        .opacity(appeared ? 1 : 0)
        .offset(y: appeared ? 0 : 18)
        .scaleEffect(appeared ? 1 : 0.86, anchor: .bottomTrailing)
        .onAppear {
            withAnimation(.spring(response: 0.24, dampingFraction: 0.82).delay(staggerDelay)) {
                appeared = true
            }
        }
        .accessibilityIdentifier("hearthQuickPill_\(item.id)")
    }
}

private struct HearthFABPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.93 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct HearthPillPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.96 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
