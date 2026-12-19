import SwiftUI

/// Root navigation shell for Hearth Mail iOS.
/// - Compact posture (standard iPhone & iPhone Duo Closed cover display): preserves the single-pane
///   header switcher (`Inbox` | `Calendar`), directional slide transition, and full-screen Conversation overlay.
/// - Duo posture (iPhone Duo Open unfolded display, >= 600pt or regular horizontal size class):
///   offers `Inbox` (38% list / 62% live reader), `Calendar` (adaptive workspace), and `Split`
///   (50% live Inbox + 50% Calendar side-by-side).
/// - Single persistent `HearthActionButton` overlay anchored at identical bottom-right coordinates
///   across Compact and Duo modes (muscle memory invariant).
public struct RootNavigationView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var rawSafeAreaInsets: EdgeInsets = EdgeInsets()

    public init() {}

    private var activeAccountName: String? {
        guard let accountId = store.selectedAccountId else { return nil }
        return store.accounts.first(where: { $0.id == accountId })?.name
    }

    private var ignoresTrailingSafeAreaForCover: Bool {
        rawSafeAreaInsets.trailing > HearthLayoutMetrics.trailingCoverCutoutThreshold
            && rawSafeAreaInsets.leading < 20
    }

    public var body: some View {
        ZStack {
            // Invisible probe that respects system safe areas so we always measure the true
            // trailing hardware/status cutout even while the main root view spans 100% width.
            GeometryReader { safeProxy in
                Color.clear
                    .onAppear {
                        updateRawSafeAreaInsets(safeProxy.safeAreaInsets)
                    }
                    .onChange(of: safeProxy.safeAreaInsets) { _, newInsets in
                        updateRawSafeAreaInsets(newInsets)
                    }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)

            GeometryReader { proxy in
                let layoutMode = HearthLayoutMetrics.resolveMode(
                    preference: store.layoutPreference,
                    horizontalSizeClass: horizontalSizeClass,
                    containerWidth: proxy.size.width
                )
                let metrics = HearthLayoutMetrics(
                    mode: layoutMode,
                    containerSize: proxy.size,
                    safeAreaInsets: rawSafeAreaInsets
                )

                rootContent(layoutMode: layoutMode, metrics: metrics)
                    .environment(\.hearthLayoutMode, layoutMode)
                    .environment(\.hearthLayoutMetrics, metrics)
                    .onAppear {
                        store.handleLayoutModeChange(to: layoutMode)
                    }
                    .onChange(of: layoutMode) { _, newMode in
                        store.handleLayoutModeChange(to: newMode)
                    }
                    .onChange(of: store.selectedInboxFilter) { _, _ in
                        if layoutMode == .duo && store.activeTab == .inbox {
                            if let current = store.selectedThreadId,
                               !store.filteredInboxThreads.contains(where: { $0.id == current }) {
                                store.selectNextAvailableThread(after: nil)
                            } else if store.selectedThreadId == nil {
                                store.selectNextAvailableThread(after: nil)
                            }
                        }
                    }
                    .sheet(item: $store.presentedSheet) { sheet in
                        sheetDestination(for: sheet)
                            .environmentObject(store)
                            .environment(\.hearthLayoutMode, layoutMode)
                            .environment(\.hearthLayoutMetrics, metrics)
                            .applyHearthTheme()
                            .preferredColorScheme(store.settings.theme.preferredColorScheme)
                            .ignoresSafeArea(.container, edges: metrics.hasTrailingCoverCutout ? .trailing : [])
                    }
            }
            .ignoresSafeArea(.container, edges: ignoresTrailingSafeAreaForCover ? .trailing : [])
        }
    }

    private func updateRawSafeAreaInsets(_ newInsets: EdgeInsets) {
        guard rawSafeAreaInsets != newInsets else { return }
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            rawSafeAreaInsets = newInsets
        }
    }

    // MARK: - Root Layout

    @ViewBuilder
    private func rootContent(layoutMode: HearthLayoutMode, metrics: HearthLayoutMetrics) -> some View {
        ZStack(alignment: .bottom) {
            palette.paper.ignoresSafeArea()

            if metrics.hasTrailingCoverCutout {
                // iPhone Duo Closed cover display: uninterrupted left main canvas + dedicated Right-Edge Thumb Rail
                HStack(spacing: 0) {
                    ZStack(alignment: .bottom) {
                        compactWorkspace

                        if let threadId = store.selectedThreadId {
                            ConversationView(threadId: threadId)
                                .environment(\.hearthIsEmbeddedInSplit, false)
                                .transition(.move(edge: .trailing))
                                .zIndex(2)
                        }

                        if let toast = store.undoToast {
                            undoToastBanner(toast)
                                .frame(maxWidth: .infinity)
                                .padding(.horizontal, 14)
                                .padding(.bottom, 20)
                                .transition(.move(edge: .bottom).combined(with: .opacity))
                                .zIndex(3)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .clipped()

                    CoverThumbRailView { tab in
                        switchCoverRailTab(to: tab)
                    }
                }

                // Persistent Hearth Action Button docked cleanly in the bottom foot of the right rail
                HearthActionButton()
                    .zIndex(4)
            } else {
                VStack(spacing: 0) {
                    headerBar(layoutMode: layoutMode, metrics: metrics)

                    if layoutMode == .duo {
                        duoWorkspace(metrics: metrics)
                    } else {
                        compactWorkspace
                    }
                }

                // Undo toast (sits cleanly above the floating Hearth button)
                if let toast = store.undoToast {
                    undoToastBanner(toast)
                        .frame(maxWidth: layoutMode == .duo ? 440 : .infinity)
                        .padding(.horizontal, 14)
                        .padding(.bottom, (layoutMode == .duo || store.selectedThreadId == nil) ? 88 : 24)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                        .zIndex(2)
                }

                // Single persistent floating Hearth Action Button anchored at bottom-right
                if layoutMode == .duo || store.selectedThreadId == nil {
                    HearthActionButton()
                        .zIndex(3)
                }

                // Full-screen Conversation reader overlay in Compact mode only
                if layoutMode == .compact, let threadId = store.selectedThreadId {
                    ConversationView(threadId: threadId)
                        .environment(\.hearthIsEmbeddedInSplit, false)
                        .transition(.move(edge: .trailing))
                        .zIndex(4)
                }
            }
        }
        .animation(.easeOut(duration: 0.22), value: store.selectedThreadId)
        .animation(.spring(response: 0.28, dampingFraction: 0.86), value: store.undoToast?.id)
    }

    // MARK: - Compact Single-Pane Workspace (Preserved 100%)

    private var compactWorkspace: some View {
        let isInboxActive = store.activeTab != .calendar
        return ZStack {
            InboxView()
                .opacity(isInboxActive ? 1 : 0)
                .offset(x: isInboxActive ? 0 : -28)
                .allowsHitTesting(isInboxActive)
                .accessibilityHidden(!isInboxActive)

            CalendarView()
                .opacity(isInboxActive ? 0 : 1)
                .offset(x: isInboxActive ? 28 : 0)
                .allowsHitTesting(!isInboxActive)
                .accessibilityHidden(isInboxActive)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
        .animation(.timingCurve(0.2, 0.8, 0.2, 1.0, duration: 0.24), value: store.activeTab)
    }

    // MARK: - Duo Adaptive Split Workspace

    @ViewBuilder
    private func duoWorkspace(metrics: HearthLayoutMetrics) -> some View {
        Group {
            switch store.activeTab {
            case .inbox:
                duoInboxSplit(metrics: metrics)
            case .split:
                duoMailCalendarSplit(metrics: metrics)
            case .calendar:
                CalendarView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
        .animation(.timingCurve(0.2, 0.8, 0.2, 1.0, duration: 0.24), value: store.activeTab)
    }

    /// Duo Inbox tab: ~38% Inbox list on left with hairline divider, ~62% live Conversation reader on right.
    private func duoInboxSplit(metrics: HearthLayoutMetrics) -> some View {
        HStack(spacing: 0) {
            InboxView()
                .frame(width: metrics.inboxListPaneWidth)
                .frame(maxHeight: .infinity)

            Rectangle()
                .fill(palette.line)
                .frame(width: metrics.paneDividerWidth)
                .ignoresSafeArea(edges: .bottom)

            Group {
                if let threadId = store.selectedThreadId ?? store.filteredInboxThreads.first?.id {
                    ConversationView(threadId: threadId)
                        .id(threadId)
                        .environment(\.hearthIsEmbeddedInSplit, true)
                } else {
                    duoEmptyReaderPlaceholder
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .accessibilityIdentifier("duoInboxSplitContainer")
    }

    /// Duo Split tab: ~50% live Inbox on left, ~50% live Calendar on right
    /// (tapping a thread swaps the right pane to the Conversation reader with a one-tap return to Calendar).
    private func duoMailCalendarSplit(metrics: HearthLayoutMetrics) -> some View {
        HStack(spacing: 0) {
            InboxView()
                .frame(width: metrics.splitLeftPaneWidth)
                .frame(maxHeight: .infinity)

            Rectangle()
                .fill(palette.line)
                .frame(width: metrics.paneDividerWidth)
                .ignoresSafeArea(edges: .bottom)

            Group {
                if let threadId = store.selectedThreadId {
                    VStack(spacing: 0) {
                        splitReaderReturnBar
                        ConversationView(threadId: threadId)
                            .id(threadId)
                            .environment(\.hearthIsEmbeddedInSplit, true)
                    }
                } else {
                    CalendarView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .accessibilityIdentifier("duoMailCalendarSplitContainer")
    }

    private var splitReaderReturnBar: some View {
        HStack(spacing: 8) {
            Button {
                withAnimation(.easeOut(duration: 0.18)) {
                    store.selectedThreadId = nil
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "calendar")
                        .font(.system(size: 13, weight: .medium))
                    Text("Back to Calendar")
                        .font(HearthTypography.chip)
                }
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(palette.chip, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("splitBackToCalendarButton")

            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(palette.paper)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.line)
                .frame(height: 1)
        }
    }

    private var duoEmptyReaderPlaceholder: some View {
        VStack(spacing: 10) {
            HearthFlameIcon(size: 32, palette: palette)
                .opacity(0.65)
            Text(store.filteredInboxThreads.isEmpty ? "All caught up" : "Select a conversation")
                .font(HearthTypography.sectionHeading)
                .foregroundStyle(palette.ink)
            Text(
                store.filteredInboxThreads.isEmpty
                    ? "Your inbox is clear. Switch filters or check Mailboxes to view archived mail."
                    : "Choose any message from the list to read and reply."
            )
            .font(HearthTypography.rowPreview)
            .foregroundStyle(palette.muted)
            .multilineTextAlignment(.center)
            .frame(maxWidth: 280)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.paper)
        .accessibilityIdentifier("duoEmptyReaderPlaceholder")
    }

    // MARK: - Top Header Switcher

    private func headerBar(layoutMode: HearthLayoutMode, metrics: HearthLayoutMetrics) -> some View {
        let visibleTabs: [RootTab] = layoutMode == .duo
            ? [.inbox, .calendar, .split]
            : [.inbox, .calendar]

        return HStack(alignment: .firstTextBaseline, spacing: metrics.headerTabSpacing) {
            ForEach(visibleTabs) { tab in
                let isSelected = (layoutMode == .compact && store.activeTab == .split)
                    ? (tab == .inbox)
                    : (store.activeTab == tab)

                Button {
                    switchTab(to: tab)
                } label: {
                    Text(tab.displayName)
                        .font(
                            isSelected
                                ? (metrics.isNarrowCover
                                    ? Font.system(size: 30, weight: .regular, design: .serif)
                                    : HearthTypography.navTitleActive)
                                : (metrics.isNarrowCover
                                    ? Font.system(size: 19, weight: .regular, design: .serif)
                                    : HearthTypography.navTitleInactive)
                        )
                        .foregroundStyle(isSelected ? palette.ink : palette.muted)
                        .tracking(isSelected ? -1.0 : -0.4)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                        .fixedSize(horizontal: true, vertical: false)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("rootTab_\(tab.rawValue)")
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }

            Spacer(minLength: 6)

            HStack(spacing: metrics.isNarrowCover ? 4 : 6) {
                Button {
                    store.isActionMenuOpen = false
                    store.presentedSheet = .mailboxes
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "tray.2")
                            .font(.system(size: 16, weight: .medium))
                        if let accountName = activeAccountName {
                            Text(accountName)
                                .font(HearthTypography.tag)
                                .lineLimit(1)
                        }
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, activeAccountName == nil ? 0 : 9)
                    .frame(minWidth: 36, minHeight: 36)
                    .background(
                        activeAccountName == nil ? Color.clear : palette.chip,
                        in: Capsule()
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("headerMailboxesButton")
                .accessibilityLabel("Mailboxes")

                Button {
                    store.isActionMenuOpen = false
                    store.presentedSheet = .settings
                } label: {
                    Image(systemName: "gearshape")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .frame(width: 36, height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("headerSettingsButton")
                .accessibilityLabel("Settings")
            }
            .alignmentGuide(.firstTextBaseline) { d in
                d[VerticalAlignment.center] + 6
            }
        }
        .padding(.horizontal, metrics.horizontalPadding)
        .padding(.top, 6)
        .padding(.bottom, 6)
        .animation(.easeOut(duration: 0.2), value: store.activeTab)
    }

    private func switchCoverRailTab(to tab: RootTab) {
        if store.selectedThreadId != nil {
            withAnimation(.easeOut(duration: 0.2)) {
                store.selectedThreadId = nil
            }
        }
        switchTab(to: tab)
    }

    private func switchTab(to tab: RootTab) {
        if store.isActionMenuOpen {
            withAnimation(.easeOut(duration: 0.16)) {
                store.isActionMenuOpen = false
            }
        }
        store.isScrolling = false
        guard store.activeTab != tab else { return }
        withAnimation(.timingCurve(0.2, 0.8, 0.2, 1.0, duration: 0.24)) {
            if tab == .split {
                // Entering Split opens Mail + Calendar side-by-side cleanly
                store.selectedThreadId = nil
            }
            store.selectPrimaryTab(tab)
        }
    }

    // MARK: - Undo Toast

    private func undoToastBanner(_ toast: UndoToastState) -> some View {
        HStack(spacing: 12) {
            Text(toast.message)
                .font(HearthTypography.control)
                .foregroundStyle(palette.paper)
                .lineLimit(2)

            Spacer(minLength: 8)

            if let label = toast.actionLabel {
                Button(label) {
                    store.performToastUndo()
                }
                .font(HearthTypography.controlBold)
                .foregroundStyle(palette.paper)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(palette.paper.opacity(0.16), in: Capsule())
                .accessibilityIdentifier("undoToastButton")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
        .background(palette.ink, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .shadow(color: Color.black.opacity(palette.isDark ? 0.45 : 0.22), radius: 12, x: 0, y: 5)
        .accessibilityIdentifier("undoToastBanner")
    }

    // MARK: - Sheet Routing

    @ViewBuilder
    private func sheetDestination(for sheet: ActiveSheet) -> some View {
        switch sheet {
        case .mailboxes:
            MailboxesView()
        case .settings:
            SettingsView()
        case .compose(let draft):
            ComposeView(draft: draft)
        case .reviewSweep:
            ReviewSweepSheet()
        case .autoSweep:
            AutoSweepSheet()
        case .history:
            HistoryUndoSheet()
        case .reclassify(let threadId):
            ReclassifySheet(threadId: threadId)
        case .snooze(let threadId):
            SnoozeSheet(threadId: threadId)
        case .newEvent(let prefillTitle, let prefillDate):
            NewEventSheet(prefillTitle: prefillTitle, prefillDate: prefillDate)
        case .eventDetail(let eventId):
            EventDetailSheet(eventId: eventId)
        }
    }
}
