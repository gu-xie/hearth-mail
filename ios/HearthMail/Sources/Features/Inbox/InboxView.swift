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

    private var visibleFilters: [InboxFilter] {
        primaryFilters.filter {
            $0 == .all || $0 == .needsReply || $0 == store.selectedInboxFilter || store.count(for: $0) > 0
        }
    }

    public init() {}

    public var body: some View {
        VStack(spacing: 0) {
            if metrics.hasTrailingCoverCutout {
                coverInboxHeader
            }

            filterChipStrip

            if store.connected {
                if let troubled = store.connections.first(where: { $0.problem != nil }),
                   let problem = troubled.problem {
                    syncWarning(troubled, error: problem)
                }
                Group {
                    if store.filteredInboxThreads.isEmpty { emptyStateView }
                    else { messageList }
                }
                .refreshable {
                    await store.refreshAndWait()
                }
            } else if store.filteredInboxThreads.isEmpty {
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
                .font(Font.system(.title, design: .serif))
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

    // MARK: - Filter chips

    private var filterChipStrip: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    Button {
                        MailboxesView.requestSearchFocus = true
                        store.isActionMenuOpen = false
                        store.presentedSheet = .mailboxes
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .frame(minWidth: 32, minHeight: 28)
                            .padding(.horizontal, 4)
                            .background(palette.chip, in: Capsule())
                            .overlay {
                                Capsule().strokeBorder(
                                    palette.isHighContrast ? palette.ink : (palette.isDark ? palette.line.opacity(0.55) : Color.clear),
                                    lineWidth: palette.isHighContrast ? 1 : 0.75
                                )
                            }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Search mail")
                    .accessibilityIdentifier("inboxSearchButton")

                    ForEach(visibleFilters) { filter in
                        let count = store.count(for: filter)
                        let isSelected = store.selectedInboxFilter == filter
                        Button {
                            withAnimation(.easeOut(duration: 0.18)) {
                                store.selectedInboxFilter = filter
                            }
                        } label: {
                            HStack(spacing: 5) {
                                Text(filter.displayName)
                                Text("\(count)")
                                    .monospacedDigit()
                                    .foregroundStyle(isSelected ? palette.paper : palette.muted)
                            }
                        }
                        .buttonStyle(HearthChipButtonStyle(isSelected: isSelected, palette: palette))
                        .accessibilityAddTraits(isSelected ? .isSelected : [])
                        .accessibilityIdentifier("inboxFilter_\(filter.id)")
                        .id(filter.id)
                    }
                }
                .padding(.horizontal, metrics.isNarrowCover ? 12 : 15)
                .padding(.vertical, 6)
            }
            .onChange(of: store.selectedInboxFilter) { _, filter in
                withAnimation(.easeOut(duration: 0.18)) {
                    proxy.scrollTo(filter.id, anchor: filter == .all ? .leading : .center)
                }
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
                    let badge: String? = (store.connected && store.accounts.count > 1 && store.selectedAccountId == nil)
                        ? store.accounts.first(where: { $0.id == thread.accountId })?.name
                        : nil
                    MessageRowView(
                        thread: thread,
                        swipeDirection: store.settings.swipeDirection,
                        isSelected: isSelectedInDuo,
                        accountBadge: badge,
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
                        },
                        onToggleStar: {
                            store.toggleStar(threadId: thread.id)
                        },
                        onToggleRead: {
                            store.markRead(threadId: thread.id, isRead: thread.isUnread)
                        },
                        onRestoreToInbox: {
                            store.restoreToInbox(threadId: thread.id)
                        }
                    )
                    .transition(
                        .asymmetric(
                            insertion: .move(edge: .top).combined(with: .opacity),
                            removal: .opacity
                        )
                    )
                }

                if let session = store.connection { paging(session) }

                // Bottom scroll padding: slim 24pt when Hearth button is docked in the trailing rail,
                // generous 112pt when floating over the list.
                Color.clear
                    .frame(height: metrics.bottomScrollClearance)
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
                if let session = store.connection, store.inboxThreads.isEmpty,
                   session.lastSync == nil || session.hasMore || !session.pending.isEmpty || session.problem != nil || session.busy {
                    VStack(spacing: 12) {
                        if session.busy {
                            ProgressView(session.status)
                        } else if session.problem == nil {
                            Image(systemName: "tray").font(.largeTitle).foregroundStyle(palette.muted)
                            Text("No more mail in this batch.").font(HearthTypography.sectionHeading)
                            paging(session)
                        } else {
                            Text(session.lastSync == nil ? "Waiting for the first sync" : "Gmail hasn’t finished syncing.")
                                .font(HearthTypography.sectionHeading)
                        }
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.top, 68)
                } else if store.inboxThreads.isEmpty {
                    Image(systemName: "checkmark.circle")
                        .font(.system(size: 52, weight: .light))
                        .foregroundStyle(palette.successInk)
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
                        if let session = store.connection { paging(session) }
                    }
                }

                Color.clear.frame(height: metrics.bottomScrollClearance)
            }
            .frame(maxWidth: .infinity)
        }
    }

    private func syncWarning(_ session: MailConnection, error: ConnectionError) -> some View {
        Button {
            if session.needsSignIn { store.presentedSheet = .settings }
            else { store.refreshMailbox() }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.circle")
                VStack(alignment: .leading, spacing: 3) {
                    Text(error.localizedDescription)
                    if !session.pending.isEmpty {
                        Text("\(session.pending.count) changes waiting to sync").fontWeight(.medium)
                    }
                }
                Spacer(minLength: 2)
                Text(session.needsSignIn ? "Settings" : "Retry").fontWeight(.semibold)
            }
            .font(.footnote).multilineTextAlignment(.leading).foregroundStyle(palette.ink)
            .padding(12).background(palette.chip, in: RoundedRectangle(cornerRadius: 14))
            .padding(.horizontal, metrics.horizontalPadding).padding(.bottom, 6)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("syncWarning")
    }

    @ViewBuilder private func paging(_ session: MailConnection) -> some View {
        let isBusy = store.anyConnectionBusy
        let hasMore = store.anyConnectionHasMore
        if isBusy {
            ProgressView().padding(12)
        } else if hasMore && store.connections.contains(where: { $0.hasMore && $0.limit < GmailClient.maximum }) {
            Button("Load earlier mail") { store.refreshMailbox(loadMore: true) }
                .buttonStyle(HearthChipButtonStyle(isSelected: false, palette: palette))
                .padding(.top, 14)
                .accessibilityIdentifier("loadEarlier")
        } else if hasMore {
            Text("Showing the latest \(session.limit) conversations. Earlier mail stays in Gmail.")
                .multilineTextAlignment(.center).font(.footnote).foregroundStyle(palette.muted).padding()
        } else if session.lastSync != nil {
            Text(session.status).font(.footnote).foregroundStyle(palette.muted).padding(.top, 14)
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
