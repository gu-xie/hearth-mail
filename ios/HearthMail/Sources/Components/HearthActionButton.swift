import SwiftUI

/// Persistent floating Hearth flame action button anchored at identical bottom-right coordinates
/// across Inbox and all Calendar views (muscle memory invariant).
/// Tapping expands staggered frosted-glass micro-pill shortcuts directly above the button —
/// with no surrounding card/panel and no "Actions" title.
public struct HearthActionButton: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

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
                ZStack {
                    if !palette.isHighContrast && !reduceTransparency {
                        Rectangle().fill(.ultraThinMaterial).opacity(0.68)
                    }
                    palette.glassScrim
                }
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
                        .transition(
                            reduceMotion
                                ? .opacity
                                : .opacity.combined(with: .scale(scale: 0.90, anchor: .bottomTrailing))
                        )
                }

                floatingFlameButton
            }
            .padding(.trailing, effectiveTrailingInset)
            .padding(.bottom, Self.bottomInset)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
        .animation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion), value: store.isActionMenuOpen)
        .animation(HearthMotion.resolved(HearthMotion.fluid, reduceMotion: reduceMotion), value: isHiddenForScroll)
    }

    // MARK: - Equal-Width Staggered Frosted Micro-Pills

    private var quickPillsStack: some View {
        let items = currentShortcutItems
        return VStack(alignment: .trailing, spacing: 9) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                let distanceFromThumb = items.count - 1 - index
                QuickShortcutPill(
                    item: item,
                    staggerDelay: Double(distanceFromThumb) * HearthMotion.staggerStep
                ) {
                    HearthHaptics.selection()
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
                    withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                        store.goToNextWeek()
                    }
                },
                HearthShortcutItem(
                    id: "go-to-today",
                    title: "Go to Today",
                    systemImage: "calendar",
                    trailingDetail: nil
                ) {
                    withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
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

    // MARK: - Floating Frosted Flame Medallion

    private var floatingFlameButton: some View {
        let isOpen = store.isActionMenuOpen
        return Button {
            HearthHaptics.tap()
            withAnimation(HearthMotion.resolved(HearthMotion.bouncy, reduceMotion: reduceMotion)) {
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
                                    : (isOpen ? palette.ember.opacity(0.65) : palette.specularTop),
                                lineWidth: palette.isHighContrast ? 1.5 : (isOpen ? 1.5 : 1)
                            )
                    }
                    .shadow(
                        color: isOpen && !palette.isHighContrast ? palette.emberHalo : .clear,
                        radius: 14,
                        y: 2
                    )
                    .hearthElevation(.overlay)

                HearthFlameIcon(
                    size: 34,
                    palette: palette,
                    glowIntensity: isOpen ? 1.0 : 0.45
                )
                .scaleEffect(isOpen && !reduceMotion ? 1.07 : 1.0)
                .rotationEffect(.degrees(isOpen && !reduceMotion ? -6 : 0))
            }
            .frame(width: Self.buttonSize, height: Self.buttonSize)
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.92))
        .opacity(isHiddenForScroll ? 0 : 1)
        .scaleEffect(isHiddenForScroll && !reduceMotion ? 0.86 : 1.0)
        .offset(y: isHiddenForScroll && !reduceMotion ? 14 : 0)
        .allowsHitTesting(!isHiddenForScroll)
        .accessibilityIdentifier("hearthActionButton")
        .accessibilityLabel("Hearth shortcuts")
        .accessibilityValue(store.isActionMenuOpen ? "Expanded" : "Collapsed")
    }

    private func closeMenu() {
        withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var appeared = false

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 10) {
                Image(systemName: item.systemImage)
                    .font(.system(size: 15, weight: .medium))
                    .frame(width: 18, alignment: .center)
                    .foregroundStyle(item.id == "compose" || item.id == "new-event" ? palette.ember : palette.ink)

                Text(item.title)
                    .font(HearthTypography.control)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.84)

                Spacer(minLength: 4)

                if let detail = item.trailingDetail {
                    Text(detail)
                        .font(HearthTypography.timestamp)
                        .foregroundStyle(palette.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(palette.chip.opacity(0.8), in: Capsule())
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 16)
            .frame(minWidth: 204, maxWidth: 244, minHeight: 44)
            .hearthGlass(.thinMaterial, in: Capsule(), elevation: .overlay, tint: palette.glassElevatedTint)
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.96))
        .opacity(appeared ? 1 : 0)
        .offset(y: appeared || reduceMotion ? 0 : 18)
        .scaleEffect(appeared || reduceMotion ? 1 : 0.88, anchor: .bottomTrailing)
        .onAppear {
            if reduceMotion {
                appeared = true
            } else {
                withAnimation(HearthMotion.bouncy.delay(staggerDelay)) {
                    appeared = true
                }
            }
        }
        .accessibilityIdentifier("hearthQuickPill_\(item.id)")
    }
}
