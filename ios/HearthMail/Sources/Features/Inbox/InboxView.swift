import SwiftUI

private struct InboxScrollOffsetKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

/// Primary Inbox view with scrollable category filter chips, live auto-sort simulation,
/// high-density swipeable message rows, scroll-aware floating button reporting,
/// and calm Inbox Zero celebration.
public struct InboxView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @State private var lastScrollOffset: CGFloat = 0
    @State private var recentlyArrivedId: String? = nil

    private let primaryFilters: [InboxFilter] = [
        .all,
        .needsReply,
        .primary,
        .updates,
        .newsletters,
        .receipts,
        .promotions,
        .social,
        .forums
    ]

    public init() {}

    public var body: some View {
        VStack(spacing: 0) {
            if metrics.hasTrailingCoverCutout {
                coverInboxHeader
            }

            filterChipStrip

            if store.filteredInboxThreads.isEmpty {
                emptyStateView
            } else {
                messageList
            }
        }
        .background(palette.paper)
    }

    // MARK: - Cover Display Compact Header (iPhone Duo Closed left main canvas)

    private var coverInboxHeader: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("Inbox")
                .font(Font.system(size: 28, weight: .regular, design: .serif))
                .foregroundStyle(palette.ink)
                .tracking(-0.8)
                .lineLimit(1)

            if let accountId = store.selectedAccountId,
               let account = store.accounts.first(where: { $0.id == accountId }) {
                Text(account.name)
                    .font(HearthTypography.tag)
                    .foregroundStyle(palette.muted)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(palette.chip, in: Capsule())
                    .lineLimit(1)
            }

            Spacer(minLength: 0)
        }
        .padding(.horizontal, metrics.horizontalPadding)
        .padding(.top, 8)
        .padding(.bottom, 2)
        .accessibilityIdentifier("coverInboxHeader")
    }

    // MARK: - Filter Chips + Simulate Incoming Mail

    private var filterChipStrip: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(primaryFilters) { filter in
                        let count = store.count(for: filter)
                        let isSelected = store.selectedInboxFilter == filter
                        Button {
                            withAnimation(.easeOut(duration: 0.18)) {
                                store.selectedInboxFilter = filter
                            }
                            withAnimation(.easeOut(duration: 0.2)) {
                                proxy.scrollTo(filter.id, anchor: .center)
                            }
                        } label: {
                            HStack(spacing: 5) {
                                Text(filter.displayName)
                                Text("\(count)")
                                    .opacity(isSelected ? 0.85 : 0.65)
                            }
                        }
                        .buttonStyle(HearthChipButtonStyle(isSelected: isSelected, palette: palette))
                        .id(filter.id)
                    }

                    Button {
                        if let incoming = store.simulateIncomingMail() {
                            withAnimation(.spring(response: 0.36, dampingFraction: 0.84)) {
                                recentlyArrivedId = incoming.id
                            }
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                                if recentlyArrivedId == incoming.id {
                                    recentlyArrivedId = nil
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "plus")
                                .font(.system(size: 11, weight: .bold))
                            Text("Simulate mail")
                        }
                    }
                    .buttonStyle(HearthChipButtonStyle(isSelected: false, palette: palette))
                    .accessibilityLabel("Simulate incoming mail")
                }
                .padding(.horizontal, metrics.isNarrowCover ? 12 : 15)
                .padding(.vertical, 6)
            }
        }
    }

    // MARK: - Message List

    private var messageList: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                GeometryReader { geo in
                    Color.clear.preference(
                        key: InboxScrollOffsetKey.self,
                        value: geo.frame(in: .named("inboxScroll")).minY
                    )
                }
                .frame(height: 0)

                ForEach(store.filteredInboxThreads) { thread in
                    let isSelectedInDuo = layoutMode == .duo && store.selectedThreadId == thread.id
                    MessageRowView(
                        thread: thread,
                        swipeDirection: store.settings.swipeDirection,
                        isSelected: isSelectedInDuo,
                        onTap: {
                            store.markRead(threadId: thread.id, isRead: true)
                            store.selectedThreadId = thread.id
                        },
                        onInspectClassification: {
                            store.presentedSheet = .reclassify(threadId: thread.id)
                        },
                        onArchive: {
                            let wasSelected = store.selectedThreadId == thread.id
                            store.archive(threadIds: [thread.id])
                            if layoutMode == .duo && wasSelected && store.selectedThreadId == thread.id {
                                store.selectNextAvailableThread(after: thread.id)
                            }
                        },
                        onSnooze: {
                            store.presentedSheet = .snooze(threadId: thread.id)
                        }
                    )
                    .transition(
                        .asymmetric(
                            insertion: .move(edge: .top).combined(with: .opacity),
                            removal: .opacity
                        )
                    )
                }

                // Bottom scroll padding: slim 24pt when Hearth button is docked in the cover rail,
                // generous 112pt when floating over the list.
                Color.clear
                    .frame(height: metrics.hasTrailingCoverCutout ? 24 : 112)
            }
        }
        .coordinateSpace(name: "inboxScroll")
        .onPreferenceChange(InboxScrollOffsetKey.self) { offset in
            if abs(offset - lastScrollOffset) > 2 {
                lastScrollOffset = offset
                store.reportScrollActivity()
            }
        }
    }

    // MARK: - Empty & Inbox Zero States

    private var emptyStateView: some View {
        ScrollView {
            VStack(spacing: 16) {
                if store.inboxThreads.isEmpty {
                    Image(systemName: "checkmark.circle")
                        .font(.system(size: 52, weight: .light))
                        .foregroundStyle(palette.archiveGreen)
                        .padding(.top, 72)

                    Text("You’re all caught up.")
                        .font(HearthTypography.sheetTitle)
                        .foregroundStyle(palette.ink)

                    Text(inboxZeroSubtitle)
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.muted)
                        .multilineTextAlignment(.center)

                    VStack(spacing: 10) {
                        Button {
                            store.presentedSheet = .history
                        } label: {
                            HStack {
                                Image(systemName: "clock.arrow.circlepath")
                                Text("Review history & undo")
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(palette.muted)
                            }
                            .font(HearthTypography.control)
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 14)
                            .hearthCard(cornerRadius: 14)
                        }
                        .buttonStyle(.plain)

                        Button {
                            withAnimation(.easeInOut(duration: 0.24)) {
                                store.selectPrimaryTab(.calendar)
                            }
                        } label: {
                            HStack {
                                Image(systemName: "calendar")
                                Text("See your day")
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(palette.muted)
                            }
                            .font(HearthTypography.control)
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 14)
                            .hearthCard(cornerRadius: 14)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.top, 12)
                    .padding(.horizontal, 24)
                } else {
                    VStack(spacing: 12) {
                        Image(systemName: "tray")
                            .font(.system(size: 36, weight: .light))
                            .foregroundStyle(palette.muted)
                            .padding(.top, 84)

                        Text("No mail in \(store.selectedInboxFilter.displayName).")
                            .font(HearthTypography.sectionHeading)
                            .foregroundStyle(palette.ink)

                        Button("Show all mail") {
                            withAnimation(.easeOut(duration: 0.18)) {
                                store.selectedInboxFilter = .all
                            }
                        }
                        .buttonStyle(HearthChipButtonStyle(isSelected: true, palette: palette))
                        .padding(.top, 4)
                    }
                }

                Color.clear.frame(height: metrics.hasTrailingCoverCutout ? 24 : 112)
            }
            .frame(maxWidth: .infinity)
        }
    }

    private var inboxZeroSubtitle: String {
        let snoozedCount = store.threads(in: .snoozed, accountId: store.selectedAccountId).count
        if snoozedCount > 0 {
            return "Inbox Zero · \(snoozedCount) snoozed \(snoozedCount == 1 ? "message" : "messages") waiting."
        }
        return "Inbox Zero · Nothing left to triage."
    }
}
