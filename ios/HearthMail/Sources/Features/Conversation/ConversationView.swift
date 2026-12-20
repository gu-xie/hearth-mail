import SwiftUI
import UIKit

/// Full conversation reader with expandable messages, star, reclassify label,
/// archive/snooze actions, attachment preview sheet, interactive left-edge swipe back,
/// horizontal swipe between adjacent conversations, and Reply & Forward buttons.
/// Adapts seamlessly between Compact full-screen presentation and Duo split-pane embedding.
public struct ConversationView: View {
    public let threadId: String
    public let isEmbeddedInSplit: Bool
    private let onInteractiveDismissProgress: ((CGFloat) -> Void)?

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.hearthIsEmbeddedInSplit) private var envEmbeddedInSplit
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var manuallyExpandedIds: Set<String> = []
    @State private var manuallyCollapsedIds: Set<String> = []
    @State private var previewAttachment: MailAttachment? = nil
    @State private var paneWidth: CGFloat = 0

    // Interactive gesture states
    private enum ActiveHorizontalGesture {
        case none, edgeBack, pager
    }
    @State private var activeGesture: ActiveHorizontalGesture = .none
    @State private var dismissOffset: CGFloat = 0
    @State private var pagerOffset: CGFloat = 0
    @State private var didTriggerSwipeHaptic: Bool = false

    private let edgeBackZoneWidth: CGFloat = 36
    private let pagerThreshold: CGFloat = 72

    public init(
        threadId: String,
        isEmbeddedInSplit: Bool = false,
        onInteractiveDismissProgress: ((CGFloat) -> Void)? = nil
    ) {
        self.threadId = threadId
        self.isEmbeddedInSplit = isEmbeddedInSplit
        self.onInteractiveDismissProgress = onInteractiveDismissProgress
    }

    private var isEmbedded: Bool {
        isEmbeddedInSplit || envEmbeddedInSplit
    }

    private var isCompactReaderPane: Bool {
        let width = paneWidth > 0 ? paneWidth : metrics.containerSize.width
        return width > 0 && width < HearthLayoutMetrics.compactReaderPaneThreshold
    }

    private var readerHorizontalPadding: CGFloat {
        if isEmbedded {
            return isCompactReaderPane ? 14 : 28
        }
        return metrics.isNarrowCover ? 14 : 18
    }

    public var body: some View {
        Group {
            if let thread = store.thread(byId: threadId) {
                VStack(spacing: 0) {
                    topBar(thread)

                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            headerSection(thread)
                            messagesSection(thread)
                            if isEmbedded { actionsSection(thread) }
                        }
                        .frame(maxWidth: isEmbedded ? 680 : .infinity, alignment: .leading)
                        .padding(.horizontal, readerHorizontalPadding)
                        .padding(.top, isEmbedded ? 12 : 8)
                        .padding(.bottom, isEmbedded ? metrics.bottomScrollClearance : 16)
                        .frame(maxWidth: .infinity, alignment: .center)
                    }
                    if !isEmbedded {
                        Divider().overlay(palette.line)
                        actionsSection(thread)
                            .padding(.horizontal, readerHorizontalPadding)
                            .padding(.vertical, 8)
                    }
                }
                .background(
                    GeometryReader { proxy in
                        Color.clear
                            .onAppear { paneWidth = proxy.size.width }
                            .onChange(of: proxy.size.width) { _, newWidth in paneWidth = newWidth }
                    }
                )
                .background(palette.paper.ignoresSafeArea())
                .overlay(alignment: .leading) {
                    if activeGesture == .pager, pagerOffset > 14, let prev = store.neighborThreads(for: threadId).previous {
                        pagerPreviewPill(direction: .previous, thread: prev, active: pagerOffset >= pagerThreshold)
                            .padding(.leading, 12)
                            .transition(.opacity)
                    }
                }
                .overlay(alignment: .trailing) {
                    if activeGesture == .pager, pagerOffset < -14, let next = store.neighborThreads(for: threadId).next {
                        pagerPreviewPill(direction: .next, thread: next, active: -pagerOffset >= pagerThreshold)
                            .padding(.trailing, 12)
                            .transition(.opacity)
                    }
                }
                .offset(x: dismissOffset + pagerOffset)
                .shadow(color: dismissOffset > 0 ? Color.black.opacity(0.16) : .clear, radius: 14, x: -4, y: 0)
                .simultaneousGesture(conversationSwipeGesture)
                .onChange(of: threadId) { _, _ in
                    manuallyExpandedIds.removeAll()
                    manuallyCollapsedIds.removeAll()
                    dismissOffset = 0
                    pagerOffset = 0
                    activeGesture = .none
                    onInteractiveDismissProgress?(0)
                }
                .onDisappear {
                    onInteractiveDismissProgress?(0)
                }
                .onChange(of: thread.messages.count) { _, _ in
                    if let latest = thread.messages.last {
                        manuallyCollapsedIds.remove(latest.id)
                    }
                }
                .sheet(item: $previewAttachment) { attachment in
                    AttachmentPreviewSheet(attachment: attachment)
                }
            } else if isEmbedded {
                ConversationEmptyPaneView()
            } else {
                VStack(spacing: 12) {
                    Text("Conversation no longer available.")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.muted)
                    Button("Back to Inbox") {
                        store.selectedThreadId = nil
                    }
                    .buttonStyle(HearthChipButtonStyle(isSelected: true, palette: palette))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(palette.paper.ignoresSafeArea())
            }
        }
    }

    // MARK: - Top Bar

    private func topBar(_ thread: MailThread) -> some View {
        let neighbors = store.neighborThreads(for: thread.id)
        return HStack(spacing: 4) {
            if !isEmbedded {
                Button {
                    withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.88)) {
                        store.selectedThreadId = nil
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 14, weight: .semibold))
                        Text("Inbox")
                            .font(HearthTypography.control)
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.vertical, 6)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("conversationBackButton")
            } else {
                let msgCount = thread.messages.count
                Text("\(msgCount) \(msgCount == 1 ? "message" : "messages")")
                    .font(HearthTypography.timestamp)
                    .foregroundStyle(palette.muted)
            }

            Spacer()

            if neighbors.previous != nil || neighbors.next != nil {
                HStack(spacing: 0) {
                    Button {
                        navigateToNeighbor(neighbors.previous, direction: .previous)
                    } label: {
                        Image(systemName: "chevron.up")
                            .font(.system(size: 13, weight: .semibold))
                            .frame(width: 34, height: 36)
                            .foregroundStyle(neighbors.previous != nil ? palette.ink : palette.muted.opacity(0.35))
                    }
                    .buttonStyle(.plain)
                    .disabled(neighbors.previous == nil)
                    .accessibilityLabel("Previous conversation")
                    .accessibilityIdentifier("conversationPrevButton")

                    Button {
                        navigateToNeighbor(neighbors.next, direction: .next)
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 13, weight: .semibold))
                            .frame(width: 34, height: 36)
                            .foregroundStyle(neighbors.next != nil ? palette.ink : palette.muted.opacity(0.35))
                    }
                    .buttonStyle(.plain)
                    .disabled(neighbors.next == nil)
                    .accessibilityLabel("Next conversation")
                    .accessibilityIdentifier("conversationNextButton")
                }
            }

            Button {
                store.markRead(threadId: thread.id, isRead: thread.isUnread)
            } label: {
                Image(systemName: thread.isUnread ? "envelope.open" : "envelope.badge")
                    .frame(width: 44, height: 44)
                    .foregroundStyle(palette.ink)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(thread.isUnread ? "Mark read" : "Mark unread")
            .accessibilityIdentifier("toggleRead")

            Button {
                store.toggleStar(threadId: thread.id)
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: thread.isStarred ? "star.fill" : "star")
                        .foregroundStyle(thread.isStarred ? palette.ember : palette.muted)
                    if !isCompactReaderPane {
                        Text(thread.isStarred ? "Starred" : "Star")
                            .font(HearthTypography.control)
                            .foregroundStyle(palette.ink)
                    }
                }
                .padding(.horizontal, isCompactReaderPane ? 0 : 12)
                .frame(minWidth: 44, minHeight: 36)
                .background(palette.chip, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(thread.isStarred ? "Remove star" : "Star conversation")
        }
        .padding(.horizontal, isEmbedded ? (isCompactReaderPane ? 14 : 24) : (metrics.isNarrowCover ? 14 : 16))
        .padding(.vertical, 8)
        .background(palette.paper)
    }

    // MARK: - Subject & Classification Tags

    private func headerSection(_ thread: MailThread) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(thread.subject)
                .font(HearthTypography.conversationSubject)
                .foregroundStyle(palette.ink)

            HStack(spacing: 6) {
                Button {
                    store.presentedSheet = .reclassify(threadId: thread.id)
                } label: {
                    HearthTagView(thread.category.displayPath)
                }
                .buttonStyle(.plain)

                if thread.needsReply {
                    Button {
                        store.presentedSheet = .reclassify(threadId: thread.id)
                    } label: {
                        NeedsReplyBadgeView()
                    }
                    .buttonStyle(.plain)
                }

                if let snoozed = thread.snoozedUntil {
                    HearthTagView("Snoozed · \(snoozed)")
                }

                if store.accounts.count > 1,
                   let account = store.accounts.first(where: { $0.id == thread.accountId }) {
                    HearthTagView(account.name)
                }
            }
        }
    }

    // MARK: - Expandable Messages

    private func isMessageExpanded(_ messageId: String, in thread: MailThread) -> Bool {
        if messageId == thread.messages.last?.id {
            return !manuallyCollapsedIds.contains(messageId)
        }
        return manuallyExpandedIds.contains(messageId)
    }

    private func toggleMessage(_ messageId: String, in thread: MailThread) {
        if messageId == thread.messages.last?.id {
            if manuallyCollapsedIds.contains(messageId) {
                manuallyCollapsedIds.remove(messageId)
            } else {
                manuallyCollapsedIds.insert(messageId)
            }
        } else {
            if manuallyExpandedIds.contains(messageId) {
                manuallyExpandedIds.remove(messageId)
            } else {
                manuallyExpandedIds.insert(messageId)
            }
        }
    }

    private func messagesSection(_ thread: MailThread) -> some View {
        VStack(spacing: 10) {
            ForEach(thread.messages) { message in
                let isExpanded = isMessageExpanded(message.id, in: thread)
                VStack(alignment: .leading, spacing: 0) {
                    Button {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            toggleMessage(message.id, in: thread)
                        }
                    } label: {
                        HStack(alignment: .center, spacing: 10) {
                            SenderAvatarView(name: message.senderName, email: message.senderEmail, size: 32)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(message.senderName)
                                    .font(HearthTypography.senderName)
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                if isExpanded, !message.senderEmail.isEmpty,
                                   message.senderEmail.caseInsensitiveCompare(message.senderName) != .orderedSame {
                                    Text(message.senderEmail)
                                        .font(HearthTypography.timestamp)
                                        .foregroundStyle(palette.muted)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                Text(isExpanded ? message.recipientSummary : message.body)
                                    .font(HearthTypography.rowPreview)
                                    .foregroundStyle(palette.muted)
                                    .lineLimit(1)
                                if isExpanded, !message.ccRecipients.isEmpty {
                                    Text("Cc: \(message.ccRecipients.joined(separator: ", "))")
                                        .font(HearthTypography.timestamp)
                                        .foregroundStyle(palette.muted)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                            }
                            Spacer()
                            Text(message.timestampLabel)
                                .font(HearthTypography.timestamp)
                                .foregroundStyle(palette.muted)
                            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(palette.muted)
                        }
                        .padding(14)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if isExpanded {
                        Divider().overlay(palette.line).padding(.horizontal, 14)

                        VStack(alignment: .leading, spacing: 14) {
                            Text(message.body)
                                .font(HearthTypography.letterBody(large: store.settings.readingTextSize == .large))
                                .foregroundStyle(palette.ink)
                                .lineSpacing(5)
                                .textSelection(.enabled)

                            ForEach(message.attachments) { attachment in
                                Button {
                                    previewAttachment = attachment
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: "doc.richtext")
                                            .font(.system(size: 18))
                                            .foregroundStyle(palette.ember)
                                            .frame(width: 34, height: 34)
                                            .background(palette.chip, in: RoundedRectangle(cornerRadius: 8, style: .continuous))

                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(attachment.filename)
                                                .font(HearthTypography.controlBold)
                                                .foregroundStyle(palette.ink)
                                            Text(attachment.sizeDescription)
                                                .font(HearthTypography.timestamp)
                                                .foregroundStyle(palette.muted)
                                        }
                                        Spacer()
                                        Text("Preview")
                                            .font(HearthTypography.timestamp)
                                            .foregroundStyle(palette.muted)
                                        Image(systemName: "chevron.right")
                                            .font(.system(size: 11, weight: .semibold))
                                            .foregroundStyle(palette.muted)
                                    }
                                    .padding(12)
                                    .background(palette.paper, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                    .overlay {
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .strokeBorder(palette.line, lineWidth: 1)
                                    }
                                }
                                .buttonStyle(.plain)
                            }

                            if let suggested = message.suggestedEvent {
                                Button {
                                    store.presentedSheet = .newEvent(
                                        prefillTitle: suggested.title,
                                        prefillDate: suggested.date
                                    )
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: "calendar.badge.plus")
                                            .font(.system(size: 18))
                                            .foregroundStyle(palette.successInk)
                                            .frame(width: 34, height: 34)
                                            .background(palette.chip, in: RoundedRectangle(cornerRadius: 8, style: .continuous))

                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(suggested.label)
                                                .font(HearthTypography.controlBold)
                                                .foregroundStyle(palette.ink)
                                            Text("Add to calendar")
                                                .font(HearthTypography.timestamp)
                                                .foregroundStyle(palette.muted)
                                        }
                                        Spacer()
                                        Image(systemName: "chevron.right")
                                            .font(.system(size: 11, weight: .semibold))
                                            .foregroundStyle(palette.muted)
                                    }
                                    .padding(12)
                                    .background(palette.paper, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                    .overlay {
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .strokeBorder(palette.line, lineWidth: 1)
                                    }
                                }
                                .buttonStyle(.plain)
                            }

                            if thread.messages.count > 1 {
                                HStack(spacing: 8) {
                                    Spacer()
                                    Button {
                                        store.presentedSheet = .compose(store.makeForwardDraft(for: thread, message: message))
                                    } label: {
                                        Label("Forward this message", systemImage: "arrowshape.turn.up.right")
                                            .font(HearthTypography.chip)
                                            .foregroundStyle(palette.muted)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 6)
                                            .background(palette.chip, in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("forwardMessage_\(message.id)")
                                }
                            }
                        }
                        .padding(14)
                    }
                }
                .background(isExpanded ? palette.card : palette.paper, in: RoundedRectangle(cornerRadius: 16))
                .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(palette.line, lineWidth: 1) }
            }
        }
    }

    // MARK: - Actions Bar

    private func actionsSection(_ thread: MailThread) -> some View {
        let showReplyAll = store.canReplyAll(for: thread)
        let width = paneWidth > 0 ? paneWidth : metrics.containerSize.width
        let prefersOverflow = dynamicTypeSize.isAccessibilitySize
            || (width > 0 && width < HearthLayoutMetrics.overflowReaderPaneThreshold)
        let spacing: CGFloat = isCompactReaderPane ? 6 : 8

        return Group {
            if prefersOverflow {
                overflowActionRow(thread, showReplyAll: showReplyAll)
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: spacing) {
                        leadingActionTools(thread)
                        Spacer(minLength: 4)
                        if showReplyAll {
                            tool("Reply All", "arrowshape.turn.up.left.2") {
                                store.presentedSheet = .compose(store.makeReplyAllDraft(for: thread))
                            }
                            .accessibilityIdentifier("readerReplyAll")
                        }
                        replyButton(thread, compact: false)
                    }

                    HStack(spacing: 6) {
                        leadingActionTools(thread)
                        Spacer(minLength: 2)
                        if showReplyAll {
                            tool("Reply All", "arrowshape.turn.up.left.2") {
                                store.presentedSheet = .compose(store.makeReplyAllDraft(for: thread))
                            }
                            .accessibilityIdentifier("readerReplyAll")
                        }
                        replyButton(thread, compact: true)
                    }

                    overflowActionRow(thread, showReplyAll: showReplyAll)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("readerActionsBar")
    }

    private func overflowActionRow(_ thread: MailThread, showReplyAll: Bool) -> some View {
        HStack(spacing: 8) {
            Menu {
                if showReplyAll {
                    Button {
                        store.presentedSheet = .compose(store.makeReplyAllDraft(for: thread))
                    } label: {
                        Label("Reply All", systemImage: "arrowshape.turn.up.left.2")
                    }
                }
                Button {
                    store.presentedSheet = .compose(store.makeForwardDraft(for: thread))
                } label: {
                    Label("Forward", systemImage: "arrowshape.turn.up.right")
                }
                if thread.isInInbox {
                    Button {
                        store.presentedSheet = .snooze(threadId: thread.id)
                    } label: {
                        Label("Snooze", systemImage: "clock")
                    }
                    Button {
                        archiveAndAdvance(thread)
                    } label: {
                        Label("Archive", systemImage: "archivebox")
                    }
                } else {
                    Button {
                        store.restoreToInbox(threadId: thread.id)
                        if !isEmbedded { store.selectedThreadId = nil }
                    } label: {
                        Label("Move to Inbox", systemImage: "tray.and.arrow.down")
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .frame(width: 44, height: 44)
                    .background(palette.chip, in: Circle())
            }
            .accessibilityLabel("More actions")
            .accessibilityIdentifier("readerMoreActions")

            Spacer(minLength: 4)

            ViewThatFits(in: .horizontal) {
                replyButton(thread, compact: false)
                replyButton(thread, compact: true)
            }
        }
    }

    @ViewBuilder
    private func leadingActionTools(_ thread: MailThread) -> some View {
        if thread.isInInbox {
            tool("Archive", "archivebox") { archiveAndAdvance(thread) }
            tool("Snooze", "clock") { store.presentedSheet = .snooze(threadId: thread.id) }
        } else {
            tool("Move to Inbox", "tray.and.arrow.down") {
                store.restoreToInbox(threadId: thread.id)
                if !isEmbedded { store.selectedThreadId = nil }
            }
        }
        tool("Forward", "arrowshape.turn.up.right") {
            store.presentedSheet = .compose(store.makeForwardDraft(for: thread))
        }
    }

    // MARK: - Interactive Swipe Navigation & Auto-Advance

    private enum PagerDirection {
        case previous, next
    }

    private func archiveAndAdvance(_ thread: MailThread) {
        let nextNeighbor = store.neighborThreads(for: thread.id).next ?? store.neighborThreads(for: thread.id).previous
        store.archive(threadIds: [thread.id])
        if !isEmbedded, let next = nextNeighbor, store.thread(byId: next.id)?.isInInbox == true {
            store.markRead(threadId: next.id, isRead: true)
            withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.86)) {
                store.selectedThreadId = next.id
            }
        }
    }

    private func navigateToNeighbor(_ target: MailThread?, direction: PagerDirection) {
        guard let target else { return }
        store.markRead(threadId: target.id, isRead: true)
        if reduceMotion {
            pagerOffset = 0
            store.selectedThreadId = target.id
            return
        }
        let width = max(paneWidth, metrics.containerSize.width, 320)
        let exitOffset: CGFloat = direction == .next ? -width * 0.25 : width * 0.25
        withAnimation(.easeOut(duration: 0.12)) {
            pagerOffset = exitOffset
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.11) {
            store.selectedThreadId = target.id
            pagerOffset = -exitOffset
            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                pagerOffset = 0
            }
        }
    }

    private func pagerPreviewPill(direction: PagerDirection, thread: MailThread, active: Bool) -> some View {
        HStack(spacing: 6) {
            if direction == .previous {
                Image(systemName: "chevron.left")
                    .font(.caption.weight(.bold))
            }
            VStack(alignment: direction == .previous ? .leading : .trailing, spacing: 1) {
                Text(direction == .previous ? "Previous" : "Next")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(active ? palette.paper.opacity(0.85) : palette.muted)
                Text(thread.senderName)
                    .font(HearthTypography.chip)
                    .foregroundStyle(active ? palette.paper : palette.ink)
                    .lineLimit(1)
            }
            if direction == .next {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.bold))
            }
        }
        .foregroundStyle(active ? palette.paper : palette.ink)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(active ? palette.ink : palette.card, in: Capsule())
        .overlay {
            Capsule().strokeBorder(palette.line, lineWidth: active ? 0 : 1)
        }
        .shadow(color: Color.black.opacity(0.12), radius: 8, y: 3)
        .scaleEffect(active ? 1.04 : 0.96)
        .animation(reduceMotion ? nil : .spring(response: 0.22, dampingFraction: 0.78), value: active)
        .allowsHitTesting(false)
    }

    private var conversationSwipeGesture: some Gesture {
        DragGesture(minimumDistance: 14, coordinateSpace: .local)
            .onChanged { value in
                let dx = value.translation.width
                let dy = value.translation.height
                let width = max(paneWidth, metrics.containerSize.width, 320)

                if activeGesture == .none {
                    guard abs(dx) > abs(dy) * 1.3 else { return }
                    if !isEmbedded && value.startLocation.x <= edgeBackZoneWidth && dx > 0 {
                        activeGesture = .edgeBack
                    } else {
                        activeGesture = .pager
                    }
                    didTriggerSwipeHaptic = false
                }

                switch activeGesture {
                case .edgeBack:
                    let clamped = max(0, dx)
                    dismissOffset = clamped
                    let progress = min(1, clamped / width)
                    onInteractiveDismissProgress?(progress)
                    let crossed = clamped >= width * 0.30
                    if crossed && !didTriggerSwipeHaptic {
                        didTriggerSwipeHaptic = true
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    } else if !crossed {
                        didTriggerSwipeHaptic = false
                    }

                case .pager:
                    let neighbors = store.neighborThreads(for: threadId)
                    let hasTarget = dx > 0 ? (neighbors.previous != nil) : (neighbors.next != nil)
                    let damped = hasTarget ? max(-140, min(140, dx * 0.65)) : (dx * 0.16)
                    pagerOffset = damped
                    let crossed = hasTarget && abs(damped) >= pagerThreshold
                    if crossed && !didTriggerSwipeHaptic {
                        didTriggerSwipeHaptic = true
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    } else if !crossed {
                        didTriggerSwipeHaptic = false
                    }

                case .none:
                    break
                }
            }
            .onEnded { value in
                let gesture = activeGesture
                activeGesture = .none
                didTriggerSwipeHaptic = false

                let width = max(paneWidth, metrics.containerSize.width, 320)
                switch gesture {
                case .edgeBack:
                    let shouldDismiss = dismissOffset >= width * 0.30 || value.predictedEndTranslation.width >= width * 0.48
                    if shouldDismiss {
                        withAnimation(reduceMotion ? nil : .spring(response: 0.26, dampingFraction: 0.90)) {
                            dismissOffset = width
                            onInteractiveDismissProgress?(1)
                        }
                        DispatchQueue.main.asyncAfter(deadline: .now() + (reduceMotion ? 0 : 0.16)) {
                            store.selectedThreadId = nil
                            dismissOffset = 0
                            onInteractiveDismissProgress?(0)
                        }
                    } else {
                        withAnimation(reduceMotion ? nil : .spring(response: 0.30, dampingFraction: 0.84)) {
                            dismissOffset = 0
                            onInteractiveDismissProgress?(0)
                        }
                    }

                case .pager:
                    let neighbors = store.neighborThreads(for: threadId)
                    if pagerOffset >= pagerThreshold, let prev = neighbors.previous {
                        navigateToNeighbor(prev, direction: .previous)
                    } else if pagerOffset <= -pagerThreshold, let next = neighbors.next {
                        navigateToNeighbor(next, direction: .next)
                    } else {
                        withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.82)) {
                            pagerOffset = 0
                        }
                    }

                case .none:
                    break
                }
            }
    }

    private func replyButton(_ thread: MailThread, compact: Bool) -> some View {
        Button {
            store.startReply(to: thread.id)
        } label: {
            Group {
                if compact {
                    Image(systemName: "arrowshape.turn.up.left")
                        .font(.body.weight(.semibold))
                        .frame(width: 44, height: 44)
                } else {
                    Label("Reply", systemImage: "arrowshape.turn.up.left")
                        .font(HearthTypography.controlBold)
                        .lineLimit(1)
                        .frame(minWidth: 82, minHeight: 44)
                        .padding(.horizontal, 10)
                }
            }
            .foregroundStyle(palette.paper)
            .background(palette.ink, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Reply")
        .accessibilityIdentifier("readerReply")
    }

    private func tool(_ title: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.body)
                .foregroundStyle(palette.ink)
                .frame(width: 44, height: 44)
                .background(palette.chip, in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
    }
}

/// Calm split-pane empty state shown in the Duo reader pane when Inbox Zero is reached
/// or no conversation is currently selected.
public struct ConversationEmptyPaneView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette

    public init() {}

    private var isInboxZero: Bool {
        store.inboxThreads.isEmpty
    }

    private var subtitleText: String {
        if isInboxZero {
            let snoozedCount = store.threads(in: .snoozed, accountId: store.selectedAccountId).count
            if snoozedCount > 0 {
                return "Inbox Zero · \(snoozedCount) snoozed \(snoozedCount == 1 ? "message" : "messages") waiting."
            }
            return "Inbox Zero · Nothing left to triage."
        }
        if store.filteredInboxThreads.isEmpty {
            return "No messages in \(store.selectedInboxFilter.displayName). Switch filters or pick another folder."
        }
        return "Choose a conversation from the list to read and reply."
    }

    public var body: some View {
        VStack(spacing: 14) {
            if isInboxZero {
                Image(systemName: "checkmark.circle")
                    .font(.system(size: 46, weight: .light))
                    .foregroundStyle(palette.successInk)
            } else {
                HearthFlameIcon(size: 34, palette: palette)
                    .opacity(0.65)
            }

            Text(isInboxZero ? "You’re all caught up." : "Select a conversation")
                .font(HearthTypography.sheetTitle)
                .foregroundStyle(palette.ink)

            Text(subtitleText)
                .font(HearthTypography.body)
                .foregroundStyle(palette.muted)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)

            if isInboxZero {
                HStack(spacing: 10) {
                    Button {
                        store.presentedSheet = .history
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "clock.arrow.circlepath")
                            Text("History & undo")
                        }
                        .font(HearthTypography.control)
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .hearthCard(cornerRadius: 12)
                    }
                    .buttonStyle(.plain)

                    Button {
                        withAnimation(.easeInOut(duration: 0.24)) {
                            store.selectPrimaryTab(.calendar)
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "calendar")
                            Text("See your day")
                        }
                        .font(HearthTypography.control)
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .hearthCard(cornerRadius: 12)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.top, 6)
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.paper.ignoresSafeArea())
        .accessibilityIdentifier("conversationEmptyPaneView")
    }
}

/// Truthful attachment metadata sheet (avoids rendering placeholder artwork unrelated to the file).
public struct AttachmentPreviewSheet: View {
    public let attachment: MailAttachment

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    public init(attachment: MailAttachment) {
        self.attachment = attachment
    }

    private var typeSymbol: String {
        let mime = attachment.mimeType.lowercased()
        let name = attachment.filename.lowercased()
        if mime.hasPrefix("image/") || name.hasSuffix(".png") || name.hasSuffix(".jpg") || name.hasSuffix(".jpeg") || name.hasSuffix(".heic") {
            return "photo"
        }
        if mime == "application/pdf" || name.hasSuffix(".pdf") {
            return "doc.richtext"
        }
        if mime.contains("spreadsheet") || name.hasSuffix(".csv") || name.hasSuffix(".xlsx") {
            return "tablecells"
        }
        if mime.contains("zip") || name.hasSuffix(".zip") {
            return "doc.zipper"
        }
        if mime.hasPrefix("text/") || name.hasSuffix(".txt") || name.hasSuffix(".md") {
            return "doc.text"
        }
        return "paperclip"
    }

    private var fileExtensionBadge: String {
        let ext = (attachment.filename as NSString).pathExtension.uppercased()
        if !ext.isEmpty { return ext }
        if let subtype = attachment.mimeType.split(separator: "/").last {
            return String(subtype).uppercased()
        }
        return "FILE"
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(spacing: 14) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .fill(palette.chip)
                                .frame(width: 72, height: 72)
                            Image(systemName: typeSymbol)
                                .font(.system(size: 32, weight: .light))
                                .foregroundStyle(palette.ink)
                        }

                        VStack(spacing: 6) {
                            Text(attachment.filename)
                                .font(HearthTypography.sectionHeading)
                                .foregroundStyle(palette.ink)
                                .multilineTextAlignment(.center)
                            HStack(spacing: 8) {
                                HearthTagView(fileExtensionBadge)
                                Text(attachment.sizeDescription)
                                    .font(HearthTypography.timestamp)
                                    .foregroundStyle(palette.muted)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 28)
                    .padding(.horizontal, 16)
                    .hearthCard(cornerRadius: 16)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("MIME type")
                            .font(HearthTypography.caption)
                            .foregroundStyle(palette.muted)
                        Text(attachment.mimeType)
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.ink)

                        if !attachment.previewSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Divider().overlay(palette.line).padding(.vertical, 6)
                            Text("Details")
                                .font(HearthTypography.caption)
                                .foregroundStyle(palette.muted)
                            Text(attachment.previewSummary)
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.ink)
                        }
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .hearthCard(cornerRadius: 16)

                    Text(
                        store.connected
                            ? "Full attachment downloads open in Gmail. No remote file was written to this device."
                            : "Sample attachment metadata only. Preview stays local in memory."
                    )
                    .font(HearthTypography.timestamp)
                    .foregroundStyle(palette.muted)
                }
                .padding(18)
            }
            .background(palette.paper.ignoresSafeArea())
            .navigationTitle("Attachment")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close") { dismiss() }
                        .font(HearthTypography.control)
                        .foregroundStyle(palette.ink)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
