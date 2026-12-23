import SwiftUI

private struct InboxScrollOffsetKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

/// Primary Inbox view with scrollable category filter chips, live auto-sort simulation,
/// high-density swipeable message rows, scroll-aware frosted header & floating button reporting,
/// and calm Inbox Zero celebration.
public struct InboxView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.displayScale) private var displayScale
    @Namespace private var filterChipNS
    @State private var lastScrollOffset: CGFloat = 0
    @State private var isScrolled: Bool = false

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
        .background(Color.clear)
        .onChange(of: store.selectedInboxFilter) { _, _ in
            lastScrollOffset = 0
            updateScrolled(false)
        }
        .onDisappear {
            updateScrolled(false)
        }
    }

    private func updateScrolled(_ scrolled: Bool) {
        if isScrolled != scrolled {
            withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                isScrolled = scrolled
            }
        }
        if store.isHeaderFrosted != scrolled {
            store.isHeaderFrosted = scrolled
        }
    }

    // MARK: - Cover Display Compact Header (iPhone Duo Closed left main canvas)

    private var coverInboxHeader: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("Inbox")
                .font(Font.system(.title, design: .default).weight(.bold))
                .foregroundStyle(palette.ink)
                .tracking(-0.6)
                .lineLimit(1)

            if let accountId = store.selectedAccountId,
               let account = store.accounts.first(where: { $0.id == accountId }) {
                Text(account.name)
                    .font(HearthTypography.tag)
                    .foregroundStyle(palette.muted)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .hearthGlass(.ultraThinMaterial, in: Capsule(), elevation: .none)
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
                        HearthHaptics.tap()
                        MailboxesView.requestSearchFocus = true
                        store.isActionMenuOpen = false
                        store.presentedSheet = .mailboxes
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .frame(minWidth: 34, minHeight: 30)
                            .padding(.horizontal, 4)
                            .hearthGlass(.ultraThinMaterial, in: Capsule(), elevation: .none)
                    }
                    .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.94))
                    .accessibilityLabel("Search mail")
                    .accessibilityIdentifier("inboxSearchButton")

                    ForEach(visibleFilters) { filter in
                        let count = store.count(for: filter)
                        let isSelected = store.selectedInboxFilter == filter
                        Button {
                            guard store.selectedInboxFilter != filter else { return }
                            HearthHaptics.selection()
                            withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                                store.selectedInboxFilter = filter
                            }
                        } label: {
                            HStack(spacing: 5) {
                                Text(filter.displayName)
                                Text("\(count)")
                                    .monospacedDigit()
                                    .foregroundStyle(isSelected ? palette.paper.opacity(0.86) : palette.muted)
                            }
                            .font(HearthTypography.chip)
                            .foregroundStyle(isSelected ? palette.paper : palette.ink)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background {
                                if isSelected {
                                    Capsule()
                                        .fill(palette.ink)
                                        .matchedGeometryEffect(id: "inboxFilterPill", in: filterChipNS)
                                        .shadow(color: palette.shadowColor.opacity(0.45), radius: 5, y: 2)
                                } else {
                                    Capsule()
                                        .fill(palette.isHighContrast ? palette.chip : palette.chip.opacity(palette.isDark ? 0.85 : 0.72))
                                        .overlay {
                                            Capsule().strokeBorder(
                                                palette.isHighContrast ? palette.ink : palette.borderSubtle,
                                                lineWidth: palette.isHighContrast ? 1 : 0.65
                                            )
                                        }
                                }
                            }
                        }
                        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.96))
                        .accessibilityAddTraits(isSelected ? .isSelected : [])
                        .accessibilityIdentifier("inboxFilter_\(filter.id)")
                        .id(filter.id)
                    }
                }
                .padding(.horizontal, metrics.isNarrowCover ? 12 : 15)
                .padding(.vertical, 7)
            }
            .mask(
                HStack(spacing: 0) {
                    Color.black
                    LinearGradient(
                        colors: [.black, .clear],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                    .frame(width: 18)
                }
            )
            .background {
                if isScrolled {
                    if palette.isHighContrast || reduceTransparency {
                        palette.paper
                    } else {
                        ZStack {
                            Rectangle().fill(.ultraThinMaterial)
                            palette.glassTint
                        }
                    }
                } else {
                    Color.clear
                }
            }
            .overlay(alignment: .bottom) {
                if isScrolled {
                    Rectangle()
                        .fill(palette.hairline)
                        .frame(height: 1 / displayScale)
                }
            }
            .onChange(of: store.selectedInboxFilter) { _, filter in
                withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                    proxy.scrollTo(filter.id, anchor: filter == .all ? .leading : .center)
                }
            }
        }
    }

    // MARK: - Message List

    private var messageList: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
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
                            store.openThread(thread.id)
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
                    .transition(.opacity)
                }

                if let session = store.connection { paging(session) }

                // Bottom scroll padding: slim 24pt when Hearth button is docked in the trailing rail,
                // generous 112pt when floating over the list.
                Color.clear
                    .frame(height: metrics.bottomScrollClearance)
            }
            .background(
                GeometryReader { geo in
                    Color.clear.preference(
                        key: InboxScrollOffsetKey.self,
                        value: geo.frame(in: .named("inboxScroll")).minY
                    )
                }
            )
        }
        .coordinateSpace(name: "inboxScroll")
        .onPreferenceChange(InboxScrollOffsetKey.self) { offset in
            updateScrolled(offset < -4)
            guard offset < -2 else {
                lastScrollOffset = offset
                return
            }
            if abs(offset - lastScrollOffset) > 3 {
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
                            Image(systemName: "tray")
                                .font(.largeTitle)
                                .foregroundStyle(palette.muted)
                            Text("No more mail in this batch.")
                                .font(HearthTypography.sectionHeading)
                            paging(session)
                        } else {
                            Image(systemName: "exclamationmark.triangle")
                                .font(.system(size: 36, weight: .light))
                                .foregroundStyle(palette.ember)
                            Text(session.lastSync == nil ? "Waiting for the first sync" : "Gmail hasn’t finished syncing.")
                                .font(HearthTypography.sectionHeading)
                            Button(session.needsSignIn ? "Open Settings" : "Retry sync") {
                                HearthHaptics.tap()
                                if session.needsSignIn {
                                    store.presentedSheet = .settings
                                } else {
                                    store.refreshMailbox()
                                }
                            }
                            .buttonStyle(HearthChipButtonStyle(isSelected: true, palette: palette))
                            .padding(.top, 4)
                        }
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.top, 68)
                } else if store.inboxThreads.isEmpty {
                    ZStack {
                        Circle()
                            .fill(
                                RadialGradient(
                                    colors: [palette.successInk.opacity(0.18), .clear],
                                    center: .center,
                                    startRadius: 6,
                                    endRadius: 48
                                )
                            )
                            .frame(width: 96, height: 96)
                        Image(systemName: "checkmark.circle")
                            .font(.system(size: 48, weight: .light))
                            .foregroundStyle(palette.successInk)
                    }
                    .padding(.top, 60)

                    Text("You’re all caught up.")
                        .font(HearthTypography.sheetTitle)
                        .foregroundStyle(palette.ink)

                    Text(inboxZeroSubtitle)
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.muted)
                        .multilineTextAlignment(.center)

                    VStack(spacing: 10) {
                        Button {
                            HearthHaptics.tap()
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
                            .hearthCard(cornerRadius: 16)
                        }
                        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.985))

                        Button {
                            HearthHaptics.tap()
                            withAnimation(HearthMotion.resolved(HearthMotion.fluid, reduceMotion: reduceMotion)) {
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
                            .hearthCard(cornerRadius: 16)
                        }
                        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.985))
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
                            HearthHaptics.selection()
                            withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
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
        .onAppear { updateScrolled(false) }
    }

    private func syncWarning(_ session: MailConnection, error: ConnectionError) -> some View {
        Button {
            HearthHaptics.tap()
            if session.needsSignIn { store.presentedSheet = .settings }
            else { store.refreshMailbox() }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.circle")
                    .foregroundStyle(palette.ember)
                VStack(alignment: .leading, spacing: 3) {
                    Text(error.localizedDescription)
                    if !session.pending.isEmpty {
                        Text("\(session.pending.count) changes waiting to sync").fontWeight(.medium)
                    }
                }
                Spacer(minLength: 2)
                Text(session.needsSignIn ? "Settings" : "Retry").fontWeight(.semibold)
            }
            .font(.footnote)
            .multilineTextAlignment(.leading)
            .foregroundStyle(palette.ink)
            .padding(12)
            .hearthGlass(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous), elevation: .resting)
            .padding(.horizontal, metrics.horizontalPadding)
            .padding(.bottom, 6)
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.985))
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
