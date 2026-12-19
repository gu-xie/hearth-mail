import SwiftUI

/// Root navigation shell for Hearth Mail iOS.
/// - Single-tap header switcher between Inbox and Calendar (no bottom tab bar).
/// - Directional slide transition preserving both Inbox scroll position and Calendar selected date.
/// - Single persistent `HearthActionButton` overlay anchored at identical bottom-right coordinates
///   across Inbox and all Calendar views (muscle memory invariant).
/// - Presents Conversation reader, Undo toast, and all feature sheets cleanly.
public struct RootNavigationView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette

    public init() {}

    private var isInboxActive: Bool {
        store.activeTab == .inbox
    }

    private var activeAccountName: String? {
        guard let accountId = store.selectedAccountId else { return nil }
        return store.accounts.first(where: { $0.id == accountId })?.name
    }

    public var body: some View {
        ZStack(alignment: .bottom) {
            palette.paper.ignoresSafeArea()

            VStack(spacing: 0) {
                headerBar

                // Keep both views mounted so Inbox scroll position and Calendar state are preserved.
                ZStack {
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

            // Undo toast (sits cleanly above the floating Hearth button)
            if let toast = store.undoToast {
                undoToastBanner(toast)
                    .padding(.horizontal, 14)
                    .padding(.bottom, store.selectedThreadId == nil ? 88 : 24)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .zIndex(2)
            }

            // Single persistent floating Hearth Action Button across Inbox & all Calendar views
            if store.selectedThreadId == nil {
                HearthActionButton()
                    .zIndex(3)
            }

            // Conversation reader overlay when a thread is selected
            if let threadId = store.selectedThreadId {
                ConversationView(threadId: threadId)
                    .transition(.move(edge: .trailing))
                    .zIndex(4)
            }
        }
        .animation(.easeOut(duration: 0.22), value: store.selectedThreadId)
        .animation(.spring(response: 0.28, dampingFraction: 0.86), value: store.undoToast?.id)
        .sheet(item: $store.presentedSheet) { sheet in
            sheetDestination(for: sheet)
                .environmentObject(store)
                .applyHearthTheme()
                .preferredColorScheme(store.settings.theme.preferredColorScheme)
        }
    }

    // MARK: - Top Header Switcher

    private var headerBar: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Button {
                switchTab(to: .inbox)
            } label: {
                Text("Inbox")
                    .font(isInboxActive ? HearthTypography.navTitleActive : HearthTypography.navTitleInactive)
                    .foregroundStyle(isInboxActive ? palette.ink : palette.muted)
                    .tracking(isInboxActive ? -1.0 : -0.4)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("rootTab_inbox")
            .accessibilityAddTraits(isInboxActive ? .isSelected : [])

            Button {
                switchTab(to: .calendar)
            } label: {
                Text("Calendar")
                    .font(!isInboxActive ? HearthTypography.navTitleActive : HearthTypography.navTitleInactive)
                    .foregroundStyle(!isInboxActive ? palette.ink : palette.muted)
                    .tracking(!isInboxActive ? -1.0 : -0.4)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("rootTab_calendar")
            .accessibilityAddTraits(!isInboxActive ? .isSelected : [])

            Spacer(minLength: 8)

            HStack(spacing: 6) {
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
        .padding(.horizontal, 17)
        .padding(.top, 6)
        .padding(.bottom, 6)
        .animation(.easeOut(duration: 0.2), value: store.activeTab)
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
            store.activeTab = tab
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
