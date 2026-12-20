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
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var rawSafeAreaInsets: EdgeInsets = EdgeInsets()
    @State private var readerDismissProgress: CGFloat = 0

    public init() {}

    private var activeAccountName: String? {
        guard let accountId = store.selectedAccountId else { return nil }
        return store.accounts.first(where: { $0.id == accountId })?.name
    }

    private var usesTrailingStatusRail: Bool {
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
                    .onChange(of: store.selectedAccountId) { _, _ in
                        store.selectedInboxFilter = .all
                        store.selectedThreadId = nil
                        if layoutMode == .duo && store.activeTab == .inbox {
                            store.selectNextAvailableThread()
                        }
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
                            .safeAreaInset(edge: .bottom, spacing: 0) {
                                // Keep Undo within reach even if a second sheet opens.
                                if store.presentedSheet?.id == sheet.id {
                                    if let delivery = store.delivery {
                                        SendBanner(delivery: delivery)
                                            .padding(.vertical, 6)
                                    } else if let toast = store.undoToast, case .reviewDraft(let id) = toast.action,
                                              case .compose(let draft) = sheet, draft.id != id {
                                        // The other draft stays in place. Show where to find
                                        // the first message without offering a destructive swap.
                                        Text(toast.message)
                                            .font(HearthTypography.control)
                                            .foregroundStyle(palette.ink)
                                            .multilineTextAlignment(.center)
                                            .padding(.horizontal, 16)
                                            .padding(.vertical, 10)
                                            .accessibilityIdentifier("savedSendNotice")
                                    }
                                }
                            }
                            .environmentObject(store)
                            .environment(\.hearthLayoutMode, layoutMode)
                            .environment(\.hearthLayoutMetrics, metrics.sheetMetrics)
                            .applyHearthTheme()
                            .preferredColorScheme(store.settings.theme.preferredColorScheme)
                    }
            }
            .ignoresSafeArea(.container, edges: usesTrailingStatusRail ? .trailing : [])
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

            if metrics.hasStatusRail {
                // Only the rail extends into the trailing inset, including in
                // the open two-pane workspace. Scrolling content stays clear.
                HStack(spacing: 0) {
                    ZStack(alignment: .bottom) {
                        if layoutMode == .duo {
                            VStack(spacing: 0) {
                                headerBar(layoutMode: layoutMode, metrics: metrics)
                                duoWorkspace(metrics: metrics)
                            }
                        } else {
                            compactWorkspace
                        }

                        if layoutMode == .compact, store.activeTab != .calendar, let threadId = store.selectedThreadId {
                            Color.black
                                .opacity(reduceMotion ? 0 : 0.14 * Double(max(0, 1 - readerDismissProgress)))
                                .ignoresSafeArea()
                                .allowsHitTesting(false)
                                .zIndex(1.5)

                            ConversationView(
                                threadId: threadId,
                                onInteractiveDismissProgress: { progress in
                                    readerDismissProgress = progress
                                }
                            )
                            .environment(\.hearthIsEmbeddedInSplit, false)
                            .transition(.move(edge: .trailing))
                            .zIndex(2)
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

                // Single persistent floating Hearth Action Button anchored at bottom-right
                if layoutMode == .duo || store.activeTab == .calendar || store.selectedThreadId == nil {
                    HearthActionButton()
                        .zIndex(3)
                }

                // Full-screen Conversation reader overlay in Compact mode only
                if layoutMode == .compact, store.activeTab != .calendar, let threadId = store.selectedThreadId {
                    Color.black
                        .opacity(reduceMotion ? 0 : 0.14 * Double(max(0, 1 - readerDismissProgress)))
                        .ignoresSafeArea()
                        .allowsHitTesting(false)
                        .zIndex(3.5)

                    ConversationView(
                        threadId: threadId,
                        onInteractiveDismissProgress: { progress in
                            readerDismissProgress = progress
                        }
                    )
                    .environment(\.hearthIsEmbeddedInSplit, false)
                    .transition(.move(edge: .trailing))
                    .zIndex(4)
                }
            }

            UndoBanner()
                .padding(.trailing, metrics.statusRailWidth)
                .accessibilityHidden(store.presentedSheet != nil)
                .zIndex(5)
        }
        .animation(reduceMotion ? nil : .spring(response: 0.30, dampingFraction: 0.88), value: store.selectedThreadId)
        .onChange(of: store.selectedThreadId) { _, newValue in
            if newValue == nil { readerDismissProgress = 0 }
        }
    }

    // MARK: - Compact Single-Pane Workspace (Preserved 100%)

    private var compactWorkspace: some View {
        let isInboxActive = store.activeTab != .calendar
        let readerOpen = store.selectedThreadId != nil && isInboxActive
        let inboxParallax: CGFloat = {
            guard !reduceMotion, readerOpen else { return 0 }
            return -28 * max(0, 1 - readerDismissProgress)
        }()
        return ZStack {
            InboxView()
                .opacity(isInboxActive ? 1 : 0)
                .offset(x: isInboxActive ? inboxParallax : -28)
                .allowsHitTesting(isInboxActive && !readerOpen)
                .accessibilityHidden(!isInboxActive || readerOpen)

            CalendarView()
                .opacity(isInboxActive ? 0 : 1)
                .offset(x: isInboxActive ? 28 : 0)
                .allowsHitTesting(!isInboxActive)
                .accessibilityHidden(isInboxActive)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
        .animation(reduceMotion ? nil : .timingCurve(0.2, 0.8, 0.2, 1.0, duration: 0.24), value: store.activeTab)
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
        .accessibilityElement(children: .contain)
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
        .accessibilityElement(children: .contain)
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
        let isA11ySize = dynamicTypeSize.isAccessibilitySize
        let tabSpacing: CGFloat = isA11ySize ? min(metrics.headerTabSpacing, 8) : metrics.headerTabSpacing
        let showAccountPill = !isA11ySize && activeAccountName != nil

        return HStack(alignment: .firstTextBaseline, spacing: tabSpacing) {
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
                                    ? Font.system(.title, design: .serif)
                                    : HearthTypography.navTitleActive)
                                : (metrics.isNarrowCover
                                    ? Font.system(.title3, design: .serif)
                                    : HearthTypography.navTitleInactive)
                        )
                        .foregroundStyle(isSelected ? palette.ink : palette.muted)
                        .tracking(isSelected ? -1.0 : -0.4)
                        .lineLimit(1)
                        .minimumScaleFactor(isA11ySize ? 0.55 : 0.75)
                        .fixedSize(horizontal: !isA11ySize, vertical: false)
                }
                .buttonStyle(.plain)
                .layoutPriority(isSelected ? 1 : 0)
                .accessibilityIdentifier("rootTab_\(tab.rawValue)")
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }

            Spacer(minLength: 6)

            if !metrics.hasStatusRail {
                HStack(spacing: metrics.isNarrowCover || isA11ySize ? 2 : 6) {
                    Button {
                        store.isActionMenuOpen = false
                        store.presentedSheet = .mailboxes
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "tray.2")
                                .font(.system(size: 16, weight: .medium))
                            if showAccountPill, let accountName = activeAccountName {
                                Text(accountName)
                                    .font(HearthTypography.tag)
                                    .lineLimit(1)
                            }
                        }
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, showAccountPill ? 9 : 0)
                        .frame(minWidth: 44, minHeight: 44)
                        .background(
                            showAccountPill ? palette.chip : Color.clear,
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
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("headerSettingsButton")
                    .accessibilityLabel("Settings")
                }
                .fixedSize(horizontal: true, vertical: false)
                .alignmentGuide(.firstTextBaseline) { d in
                    d[VerticalAlignment.center] + 6
                }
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

    // MARK: - Sheet Routing

    @ViewBuilder
    private func sheetDestination(for sheet: ActiveSheet) -> some View {
        switch sheet {
        case .mailboxes:
            MailboxesView()
        case .settings:
            SettingsView()
        case .compose(let draft):
            if #available(iOS 18.0, *) {
                ComposeView(draft: draft).presentationSizing(.page)
            } else {
                ComposeView(draft: draft)
            }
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

// Observe toast changes outside the GeometryReader's layout pass. The banner
// stays mounted while the list removes a row or a sheet closes above it.
private struct UndoBanner: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.hearthLayoutMetrics) private var metrics

    var body: some View {
        let reader = metrics.mode == .compact && store.selectedThreadId != nil && store.activeTab != .calendar
        let toastInset: CGFloat = metrics.hasStatusRail ? (reader ? 78 : 20) : 88
        let sendInset: CGFloat = reader ? 78 : HearthActionButton.bottomInset + 4
        let flameOverlapsSend = !reader && !metrics.hasStatusRail
        let flameInset: CGFloat = flameOverlapsSend ? HearthActionButton.buttonSize + 8 : 0
        ZStack(alignment: .bottom) {
            if let toast = store.undoToast, toast.confirmationIcon == nil, !store.isActionMenuOpen {
                undoToastBanner(toast)
                    .frame(maxWidth: metrics.mode == .duo ? 440 : .infinity)
                    .padding(.bottom, store.delivery == nil ? toastInset : sendInset + 58)
                    .id(toast.id)
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .offset(y: 10)))
            }
            if let delivery = store.delivery, store.presentedSheet == nil {
                SendBanner(delivery: delivery)
                    .id(delivery.id)
                    .padding(.trailing, flameInset)
                    .padding(.bottom, sendInset)
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .offset(y: 10)))
            } else if let toast = store.undoToast, let icon = toast.confirmationIcon {
                Label(toast.message, systemImage: icon)
                    .font(HearthTypography.controlBold)
                    .foregroundStyle(palette.paper)
                    .padding(.horizontal, 18)
                    .frame(minHeight: 48)
                    .background(palette.ink, in: Capsule())
                    .shadow(color: Color.black.opacity(palette.isDark ? 0.45 : 0.20), radius: 10, y: 4)
                    .padding(.trailing, flameInset)
                    .padding(.bottom, sendInset)
                    .allowsHitTesting(false)
                    .transition(.opacity)
            }
        }
        .padding(.horizontal, 14)
        .animation(.easeOut(duration: 0.16), value: store.delivery?.id)
        .animation(.easeOut(duration: 0.16), value: store.undoToast?.id)
    }

    private func undoToastBanner(_ toast: UndoToastState) -> some View {
        HStack(spacing: 12) {
            Text(toast.message)
                .font(HearthTypography.control)
                .foregroundStyle(palette.paper)
                .lineLimit(2)

            Spacer(minLength: 8)

            if let label = toast.actionLabel {
                Button {
                    guard store.undoToast?.id == toast.id else { return }
                    store.performToastUndo()
                } label: {
                    Text(label)
                        .font(HearthTypography.controlBold)
                        .foregroundStyle(palette.paper)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(palette.paper.opacity(0.16), in: Capsule())
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("undoToastButton")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, toast.actionLabel == nil ? 14 : 4)
        .background(palette.ink, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .shadow(color: Color.black.opacity(palette.isDark ? 0.45 : 0.22), radius: 12, x: 0, y: 5)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("undoToastBanner")
    }
}

/// Independent of ordinary Undo so archiving a conversation can't hide Undo Send.
private struct SendBanner: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let delivery: GmailDelivery

    var body: some View {
        HStack(spacing: 10) {
            if delivery.seconds > 0 {
                ZStack {
                    Circle().stroke(palette.paper.opacity(0.24), lineWidth: 2)
                    Circle()
                        .trim(from: 0, to: CGFloat(delivery.seconds) / CGFloat(GmailDelivery.undoSeconds))
                        .stroke(palette.paper, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: delivery.seconds)
                    Text("\(delivery.seconds)").font(.caption.bold().monospacedDigit())
                }
                .frame(width: 22, height: 22)
                .accessibilityHidden(true)
            } else {
                ProgressView().controlSize(.small).tint(palette.paper)
            }
            Text("Sending…")
                .font(HearthTypography.control)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .accessibilityValue(delivery.seconds > 0 ? "\(delivery.seconds) seconds to undo" : "")
            if !delivery.submitted {
                Button {
                    store.undoGmailSend(attempt: delivery.id)
                } label: {
                    Text("Undo")
                        .font(HearthTypography.controlBold)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(palette.paper.opacity(0.16), in: Capsule())
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Undo send")
                .accessibilityIdentifier("undoGmailSend")
            }
        }
        .foregroundStyle(palette.paper)
        .padding(.leading, 16)
        .padding(.trailing, delivery.submitted ? 16 : 7)
        .frame(minHeight: 48)
        .background(palette.ink, in: Capsule())
        .shadow(color: Color.black.opacity(palette.isDark ? 0.45 : 0.20), radius: 10, y: 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("gmailSendBanner")
    }
}
