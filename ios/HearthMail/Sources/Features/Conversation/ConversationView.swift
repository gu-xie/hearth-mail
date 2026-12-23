import SwiftUI
import UIKit

private struct ReaderScrollOffsetKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

/// Shared file-type SF Symbol helper for attachments across message cards and preview sheet.
private func attachmentTypeSymbol(for attachment: MailAttachment) -> String {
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

/// Full conversation reader with expandable elevated cards, frosted top bar & floating action dock,
/// cancellation-safe left-edge swipe back, horizontal pager between adjacent conversations,
/// and integrated Duo Split Calendar return control.
public struct ConversationView: View {
    public let threadId: String
    public let isEmbeddedInSplit: Bool
    private let onInteractiveDismissProgress: ((CGFloat) -> Void)?

    private enum ActiveHorizontalGesture: Equatable {
        case none, edgeBack, pager
    }

    private struct DragGestureTracking {
        var mode: ActiveHorizontalGesture = .none
        var edgeOffset: CGFloat = 0
        var pagerOffset: CGFloat = 0
    }

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.hearthIsEmbeddedInSplit) private var envEmbeddedInSplit
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.displayScale) private var displayScale
    @Environment(\.openURL) private var openURL
    @State private var manuallyExpandedIds: Set<String> = []
    @State private var manuallyCollapsedIds: Set<String> = []
    @State private var allowedRemoteImageMessageIds: Set<String> = []
    @State private var blockedImageCounts: [String: Int] = [:]
    @State private var previewAttachment: MailAttachment? = nil
    @State private var paneWidth: CGFloat = 0
    @State private var isTopBarFrosted: Bool = false

    // Cancellation-safe gesture state + post-release settle offsets
    @GestureState private var dragTracking = DragGestureTracking()
    @State private var settledDismissOffset: CGFloat = 0
    @State private var settledPagerOffset: CGFloat = 0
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

    private var effectivePaneWidth: CGFloat {
        paneWidth > 0 ? paneWidth : metrics.containerSize.width
    }

    private var isCompactReaderPane: Bool {
        effectivePaneWidth > 0 && effectivePaneWidth < HearthLayoutMetrics.compactReaderPaneThreshold
    }

    private var usesIconOnlyStarButton: Bool {
        !isEmbedded || isCompactReaderPane || effectivePaneWidth < 440
    }

    private var readerHorizontalPadding: CGFloat {
        if isEmbedded {
            return isCompactReaderPane ? 14 : 28
        }
        return metrics.isNarrowCover ? 14 : 18
    }

    private var dismissOffset: CGFloat {
        dragTracking.edgeOffset + settledDismissOffset
    }

    private var pagerOffset: CGFloat {
        dragTracking.pagerOffset + settledPagerOffset
    }

    public var body: some View {
        Group {
            if let thread = store.thread(byId: threadId) {
                VStack(spacing: 0) {
                    topBar(thread)

                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            GeometryReader { geo in
                                Color.clear.preference(
                                    key: ReaderScrollOffsetKey.self,
                                    value: geo.frame(in: .named("readerScroll")).minY
                                )
                            }
                            .frame(height: 0)

                            headerSection(thread)
                            messagesSection(thread)
                            if isEmbedded {
                                actionsDock(thread)
                                    .padding(.top, 4)
                            }
                        }
                        .frame(maxWidth: isEmbedded ? 680 : .infinity, alignment: .leading)
                        .padding(.horizontal, readerHorizontalPadding)
                        .padding(.top, isEmbedded ? 12 : 8)
                        .padding(.bottom, isEmbedded ? metrics.bottomScrollClearance : 24)
                        .frame(maxWidth: .infinity, alignment: .center)
                    }
                    .coordinateSpace(name: "readerScroll")
                    .onPreferenceChange(ReaderScrollOffsetKey.self) { offset in
                        let frosted = offset < -4
                        if frosted != isTopBarFrosted {
                            withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                                isTopBarFrosted = frosted
                            }
                        }
                    }
                    .safeAreaInset(edge: .bottom, spacing: 0) {
                        if !isEmbedded {
                            actionsDock(thread)
                                .padding(.horizontal, readerHorizontalPadding)
                                .padding(.top, 6)
                                .padding(.bottom, 10)
                        }
                    }
                }
                .background(
                    GeometryReader { proxy in
                        Color.clear
                            .onAppear { paneWidth = proxy.size.width }
                            .onChange(of: proxy.size.width) { _, newWidth in paneWidth = newWidth }
                    }
                )
                .background {
                    if isEmbedded {
                        Color.clear
                    } else {
                        HearthAmbientBackdrop()
                    }
                }
                .overlay(alignment: .leading) {
                    if dragTracking.mode == .pager, pagerOffset > 14,
                       let prev = store.neighborThreads(for: threadId).previous {
                        pagerPreviewPill(direction: .previous, thread: prev, active: pagerOffset >= pagerThreshold)
                            .padding(.leading, 12)
                            .transition(.opacity)
                    }
                }
                .overlay(alignment: .trailing) {
                    if dragTracking.mode == .pager, pagerOffset < -14,
                       let next = store.neighborThreads(for: threadId).next {
                        pagerPreviewPill(direction: .next, thread: next, active: -pagerOffset >= pagerThreshold)
                            .padding(.trailing, 12)
                            .transition(.opacity)
                    }
                }
                .offset(x: dismissOffset + pagerOffset)
                .shadow(color: dismissOffset > 0 ? Color.black.opacity(0.18) : .clear, radius: 18, x: -6, y: 0)
                .modifier(compactSwipeModifier)
                .onChange(of: dragTracking.edgeOffset) { _, newVal in
                    guard settledDismissOffset == 0 else { return }
                    let width = max(effectivePaneWidth, 320)
                    onInteractiveDismissProgress?(min(1, max(0, newVal / width)))
                }
                .onChange(of: threadId) { _, _ in
                    manuallyExpandedIds.removeAll()
                    manuallyCollapsedIds.removeAll()
                    allowedRemoteImageMessageIds.removeAll()
                    blockedImageCounts.removeAll()
                    settledDismissOffset = 0
                    settledPagerOffset = 0
                    isTopBarFrosted = false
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
                .task(id: thread.id) {
                    await store.hydrateThreadHTMLIfNeeded(threadID: thread.id)
                }
                .sheet(item: $previewAttachment) { attachment in
                    AttachmentPreviewSheet(attachment: attachment)
                        .hearthSheetChrome(store: store)
                }
            } else if isEmbedded {
                ConversationEmptyPaneView()
            } else {
                VStack(spacing: 12) {
                    Text("Conversation no longer available.")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.muted)
                    Button("Back to Inbox") {
                        store.closeThread()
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
                    HearthHaptics.tap()
                    withAnimation(HearthMotion.resolved(HearthMotion.fluid, reduceMotion: reduceMotion)) {
                        store.closeThread()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 14, weight: .semibold))
                        Text("Inbox")
                            .font(HearthTypography.control)
                    }
                    .foregroundStyle(palette.ink)
                    .frame(minHeight: 44)
                    .padding(.trailing, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.95))
                .accessibilityIdentifier("conversationBackButton")
            } else if store.activeTab == .split {
                Button {
                    HearthHaptics.tap()
                    withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                        store.closeThread()
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "calendar")
                            .font(.system(size: 12, weight: .semibold))
                        Text("Calendar")
                            .font(HearthTypography.chip)
                            .lineLimit(1)
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 12)
                    .frame(minHeight: 36)
                    .hearthGlass(.ultraThinMaterial, in: Capsule(), elevation: .none)
                }
                .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.95))
                .accessibilityLabel("Back to Calendar")
                .accessibilityIdentifier("splitBackToCalendarButton")
            } else {
                let msgCount = thread.messages.count
                Text("\(msgCount) \(msgCount == 1 ? "message" : "messages")")
                    .font(HearthTypography.timestamp)
                    .foregroundStyle(palette.muted)
            }

            Spacer(minLength: 4)

            if neighbors.previous != nil || neighbors.next != nil {
                HStack(spacing: 0) {
                    Button {
                        navigateToNeighbor(neighbors.previous, direction: .previous)
                    } label: {
                        Image(systemName: "chevron.up")
                            .font(.system(size: 13, weight: .semibold))
                            .frame(width: 44, height: 44)
                            .foregroundStyle(neighbors.previous != nil ? palette.ink : palette.muted.opacity(0.35))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.92))
                    .disabled(neighbors.previous == nil)
                    .accessibilityLabel("Previous conversation")
                    .accessibilityIdentifier("conversationPrevButton")

                    Button {
                        navigateToNeighbor(neighbors.next, direction: .next)
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 13, weight: .semibold))
                            .frame(width: 44, height: 44)
                            .foregroundStyle(neighbors.next != nil ? palette.ink : palette.muted.opacity(0.35))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.92))
                    .disabled(neighbors.next == nil)
                    .accessibilityLabel("Next conversation")
                    .accessibilityIdentifier("conversationNextButton")
                }
            }

            Button {
                HearthHaptics.tap()
                store.markRead(threadId: thread.id, isRead: thread.isUnread)
            } label: {
                Image(systemName: thread.isUnread ? "envelope.open" : "envelope.badge")
                    .frame(width: 44, height: 44)
                    .foregroundStyle(palette.ink)
                    .contentShape(Rectangle())
            }
            .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.92))
            .accessibilityLabel(thread.isUnread ? "Mark read" : "Mark unread")
            .accessibilityIdentifier("toggleRead")

            Button {
                HearthHaptics.tap()
                store.toggleStar(threadId: thread.id)
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: thread.isStarred ? "star.fill" : "star")
                        .foregroundStyle(thread.isStarred ? palette.ember : palette.muted)
                    if !usesIconOnlyStarButton {
                        Text(thread.isStarred ? "Starred" : "Star")
                            .font(HearthTypography.control)
                            .foregroundStyle(palette.ink)
                    }
                }
                .padding(.horizontal, usesIconOnlyStarButton ? 0 : 12)
                .frame(minWidth: 44, minHeight: 40)
                .hearthGlass(.ultraThinMaterial, in: Capsule(), elevation: .none)
            }
            .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.94))
            .accessibilityLabel(thread.isStarred ? "Remove star" : "Star conversation")
        }
        .padding(.horizontal, isEmbedded ? (isCompactReaderPane ? 14 : 24) : (metrics.isNarrowCover ? 14 : 16))
        .padding(.vertical, 6)
        .background {
            if isTopBarFrosted {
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
            if isTopBarFrosted {
                Rectangle()
                    .fill(palette.hairline)
                    .frame(height: 1 / displayScale)
            }
        }
    }

    // MARK: - Subject & Classification Tags

    private func headerSection(_ thread: MailThread) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(thread.subject)
                .font(HearthTypography.conversationSubject)
                .tracking(-0.4)
                .foregroundStyle(palette.ink)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    Button {
                        HearthHaptics.tap()
                        store.presentedSheet = .reclassify(threadId: thread.id)
                    } label: {
                        HearthTagView(thread.category.displayPath)
                    }
                    .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.95))

                    if thread.needsReply {
                        Button {
                            HearthHaptics.tap()
                            store.presentedSheet = .reclassify(threadId: thread.id)
                        } label: {
                            NeedsReplyBadgeView()
                        }
                        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.95))
                    }

                    if let snoozed = thread.snoozedUntil {
                        HearthTagView("Snoozed · \(snoozed)")
                    }

                    if store.accounts.count > 1,
                       let account = store.accounts.first(where: { $0.id == thread.accountId }) {
                        HearthTagView(account.name)
                    }
                }
                .padding(.vertical, 1)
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

    private func collapsedPreview(for body: String) -> String {
        body
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    @ViewBuilder
    private func messageBodyView(_ message: ThreadMessage, in thread: MailThread) -> some View {
        if let htmlBody = message.htmlBody, HTMLEmailSanitizer.hasRenderableHTML(htmlBody) {
            let allowRemote = (store.settings.loadRemoteImages && !thread.isSuspicious)
                || allowedRemoteImageMessageIds.contains(message.id)
            let blockedCount = allowRemote ? 0 : (blockedImageCounts[message.id] ?? 0)

            VStack(alignment: .leading, spacing: 10) {
                if !allowRemote && blockedCount > 0 {
                    HStack(spacing: 8) {
                        Image(systemName: "photo")
                            .font(.system(size: 13))
                            .foregroundStyle(palette.muted)
                        Text(blockedCount == 1 ? "1 remote image hidden" : "\(blockedCount) remote images hidden")
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                        Spacer(minLength: 4)
                        Button("Load images") {
                            HearthHaptics.tap()
                            allowedRemoteImageMessageIds.insert(message.id)
                        }
                        .font(HearthTypography.chip)
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(palette.chip, in: Capsule())
                        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.95))
                        .accessibilityIdentifier("loadRemoteImages_\(message.id)")
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(
                        palette.paper.opacity(palette.isDark ? 0.45 : 0.75),
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
                }

                HTMLEmailWebView(
                    messageID: message.id,
                    rawHTML: htmlBody,
                    inlineImages: store.inlineImages(for: message),
                    allowRemoteImages: allowRemote,
                    palette: palette,
                    largeText: store.settings.readingTextSize == .large,
                    onOpenLink: handleEmailLink,
                    onBlockedImagesChanged: { count in
                        if blockedImageCounts[message.id] != count {
                            blockedImageCounts[message.id] = count
                        }
                    }
                )
                .task(id: message.id) {
                    await store.resolveInlineImagesIfNeeded(for: message, in: thread)
                }
            }
        } else {
            Text(message.body)
                .font(HearthTypography.letterBody(large: store.settings.readingTextSize == .large))
                .foregroundStyle(palette.ink)
                .lineSpacing(5)
                .textSelection(.enabled)
        }
    }

    private func handleEmailLink(_ url: URL) {
        guard HTMLEmailSanitizer.isSafeExternalURL(url) else { return }
        if url.scheme?.lowercased() == "mailto" {
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            let recipient = (comps?.path ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let subject = comps?.queryItems?.first(where: { $0.name.caseInsensitiveCompare("subject") == .orderedSame })?.value ?? ""
            let body = comps?.queryItems?.first(where: { $0.name.caseInsensitiveCompare("body") == .orderedSame })?.value ?? ""
            let draft = DraftMessage(
                accountId: store.settings.defaultAccountId,
                to: recipient,
                subject: subject,
                plainBody: body
            )
            store.presentedSheet = .compose(draft)
            return
        }
        openURL(url)
    }

    private func messagesSection(_ thread: MailThread) -> some View {
        VStack(spacing: 12) {
            ForEach(thread.messages) { message in
                let isExpanded = isMessageExpanded(message.id, in: thread)
                VStack(alignment: .leading, spacing: 0) {
                    Button {
                        HearthHaptics.selection()
                        withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                            toggleMessage(message.id, in: thread)
                        }
                    } label: {
                        HStack(alignment: .center, spacing: 10) {
                            SenderAvatarView(name: message.senderName, email: message.senderEmail, size: 34)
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
                                Text(isExpanded ? message.recipientSummary : collapsedPreview(for: message.body))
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
                            Image(systemName: "chevron.down")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(palette.muted)
                                .rotationEffect(.degrees(isExpanded ? 180 : 0))
                        }
                        .padding(14)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if isExpanded {
                        Rectangle()
                            .fill(palette.hairline)
                            .frame(height: 1 / displayScale)
                            .padding(.horizontal, 14)

                        VStack(alignment: .leading, spacing: 14) {
                            messageBodyView(message, in: thread)

                            ForEach(message.attachments) { attachment in
                                Button {
                                    HearthHaptics.tap()
                                    previewAttachment = attachment
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: attachmentTypeSymbol(for: attachment))
                                            .font(.system(size: 17))
                                            .foregroundStyle(palette.ember)
                                            .frame(width: 36, height: 36)
                                            .background(palette.chip, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(attachment.filename)
                                                .font(HearthTypography.controlBold)
                                                .foregroundStyle(palette.ink)
                                                .lineLimit(1)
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
                                    .hearthGlass(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous), elevation: .none)
                                }
                                .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.985))
                            }

                            if let suggested = message.suggestedEvent {
                                Button {
                                    HearthHaptics.tap()
                                    store.presentedSheet = .newEvent(
                                        prefillTitle: suggested.title,
                                        prefillDate: suggested.date
                                    )
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: "calendar.badge.plus")
                                            .font(.system(size: 17))
                                            .foregroundStyle(palette.successInk)
                                            .frame(width: 36, height: 36)
                                            .background(palette.chip, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(suggested.label)
                                                .font(HearthTypography.controlBold)
                                                .foregroundStyle(palette.ink)
                                                .lineLimit(1)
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
                                    .hearthGlass(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous), elevation: .none)
                                }
                                .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.985))
                            }

                            if thread.messages.count > 1 {
                                HStack(spacing: 8) {
                                    Spacer()
                                    Button {
                                        HearthHaptics.tap()
                                        store.presentedSheet = .compose(store.makeForwardDraft(for: thread, message: message))
                                    } label: {
                                        Label("Forward this message", systemImage: "arrowshape.turn.up.right")
                                            .font(HearthTypography.chip)
                                            .foregroundStyle(palette.muted)
                                            .padding(.horizontal, 11)
                                            .padding(.vertical, 6)
                                            .background(palette.chip, in: Capsule())
                                    }
                                    .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.95))
                                    .accessibilityIdentifier("forwardMessage_\(message.id)")
                                }
                            }
                        }
                        .padding(14)
                        .transition(.opacity)
                    }
                }
                .clipped()
                .background {
                    if isExpanded {
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .fill(palette.card)
                    } else {
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .fill(palette.card.opacity(palette.isDark ? 0.55 : 0.65))
                    }
                }
                .overlay {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .strokeBorder(
                            LinearGradient(
                                colors: [
                                    palette.isHighContrast ? palette.ink : palette.specularTop,
                                    palette.isHighContrast ? palette.ink : palette.borderSubtle
                                ],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            ),
                            lineWidth: palette.isHighContrast ? 1.25 : 0.85
                        )
                }
                .hearthElevation(isExpanded ? .resting : .none)
            }
        }
    }

    // MARK: - Floating Frosted Glass Action Dock

    private func actionsDock(_ thread: MailThread) -> some View {
        actionsSection(thread)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .hearthGlass(.thinMaterial, in: Capsule(), elevation: .floating)
    }

    private func actionsSection(_ thread: MailThread) -> some View {
        let showReplyAll = store.canReplyAll(for: thread)
        let width = effectivePaneWidth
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
                        if !isEmbedded { store.closeThread() }
                    } label: {
                        Label("Move to Inbox", systemImage: "tray.and.arrow.down")
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .frame(width: 44, height: 44)
                    .background(palette.chip.opacity(0.85), in: Circle())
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
                if !isEmbedded { store.closeThread() }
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
        HearthHaptics.commit()
        let nextNeighbor = store.neighborThreads(for: thread.id).next ?? store.neighborThreads(for: thread.id).previous
        store.archive(threadIds: [thread.id])
        if !isEmbedded, let next = nextNeighbor, store.thread(byId: next.id)?.isInInbox == true {
            withAnimation(HearthMotion.resolved(HearthMotion.fluid, reduceMotion: reduceMotion)) {
                store.openThread(next.id)
            }
        }
    }

    private func navigateToNeighbor(_ target: MailThread?, direction: PagerDirection) {
        guard let target else { return }
        HearthHaptics.selection()
        if reduceMotion {
            settledPagerOffset = 0
            store.openThread(target.id)
            return
        }
        let width = max(effectivePaneWidth, 320)
        let incomingOffset: CGFloat = direction == .next ? width * 0.22 : -width * 0.22
        var swap = Transaction()
        swap.disablesAnimations = true
        withTransaction(swap) {
            store.openThread(target.id)
            settledPagerOffset = incomingOffset
        }
        withAnimation(HearthMotion.fluid) {
            settledPagerOffset = 0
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
        .padding(.horizontal, 13)
        .padding(.vertical, 8)
        .background {
            if active {
                Capsule().fill(palette.ink)
            } else {
                Capsule().fill(.thinMaterial)
                    .overlay { Capsule().fill(palette.glassElevatedTint) }
                    .overlay { Capsule().strokeBorder(palette.specularTop, lineWidth: 0.75) }
            }
        }
        .hearthElevation(.overlay)
        .scaleEffect(active ? 1.04 : 0.96)
        .animation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion), value: active)
        .allowsHitTesting(false)
    }

    private var compactSwipeModifier: some ViewModifier {
        CompactConversationSwipeModifier(
            isEnabled: !isEmbedded,
            legacyGesture: conversationSwipeGesture
        )
    }

    private var conversationSwipeGesture: some Gesture {
        DragGesture(minimumDistance: 16, coordinateSpace: .local)
            .updating($dragTracking) { value, state, transaction in
                let dx = value.translation.width
                let dy = value.translation.height
                if state.mode == .none {
                    guard abs(dx) > abs(dy) * 1.45 else { return }
                    if !isEmbedded && value.startLocation.x <= edgeBackZoneWidth && dx > 0 {
                        state.mode = .edgeBack
                    } else if !isEmbedded {
                        state.mode = .pager
                    } else {
                        return
                    }
                }
                transaction.disablesAnimations = true
                switch state.mode {
                case .edgeBack:
                    state.edgeOffset = max(0, dx)
                case .pager:
                    let neighbors = store.neighborThreads(for: threadId)
                    let hasTarget = dx > 0 ? (neighbors.previous != nil) : (neighbors.next != nil)
                    state.pagerOffset = hasTarget ? max(-140, min(140, dx * 0.65)) : (dx * 0.16)
                case .none:
                    break
                }
            }
            .onChanged { value in
                let width = max(effectivePaneWidth, 320)
                switch dragTracking.mode {
                case .edgeBack:
                    let crossed = dragTracking.edgeOffset >= width * 0.30
                    if crossed && !didTriggerSwipeHaptic {
                        didTriggerSwipeHaptic = true
                        HearthHaptics.threshold()
                    } else if !crossed {
                        didTriggerSwipeHaptic = false
                    }
                case .pager:
                    let neighbors = store.neighborThreads(for: threadId)
                    let dx = value.translation.width
                    let hasTarget = dx > 0 ? (neighbors.previous != nil) : (neighbors.next != nil)
                    let crossed = hasTarget && abs(dragTracking.pagerOffset) >= pagerThreshold
                    if crossed && !didTriggerSwipeHaptic {
                        didTriggerSwipeHaptic = true
                        HearthHaptics.threshold()
                    } else if !crossed {
                        didTriggerSwipeHaptic = false
                    }
                case .none:
                    break
                }
            }
            .onEnded { value in
                let dx = value.translation.width
                let dy = value.translation.height
                let width = max(effectivePaneWidth, 320)
                didTriggerSwipeHaptic = false

                guard !isEmbedded, abs(dx) > abs(dy) * 1.45 else {
                    onInteractiveDismissProgress?(0)
                    return
                }

                if value.startLocation.x <= edgeBackZoneWidth && dx > 0 {
                    let clamped = max(0, dx)
                    let shouldDismiss = clamped >= width * 0.30 || value.predictedEndTranslation.width >= width * 0.48
                    if shouldDismiss {
                        HearthHaptics.tap()
                        settledDismissOffset = clamped
                        withAnimation(reduceMotion ? nil : .spring(response: 0.24, dampingFraction: 0.92), completionCriteria: .removed) {
                            settledDismissOffset = width
                            onInteractiveDismissProgress?(1)
                        } completion: {
                            // Clear selection without triggering RootNavigationView's exit slide a second time.
                            var silent = Transaction()
                            silent.disablesAnimations = true
                            withTransaction(silent) {
                                store.closeThread()
                                settledDismissOffset = 0
                                onInteractiveDismissProgress?(0)
                            }
                        }
                    } else {
                        settledDismissOffset = clamped
                        withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                            settledDismissOffset = 0
                            onInteractiveDismissProgress?(0)
                        }
                    }
                } else {
                    let neighbors = store.neighborThreads(for: threadId)
                    let hasTarget = dx > 0 ? (neighbors.previous != nil) : (neighbors.next != nil)
                    let damped = hasTarget ? max(-140, min(140, dx * 0.65)) : (dx * 0.16)
                    if damped >= pagerThreshold, let prev = neighbors.previous {
                        navigateToNeighbor(prev, direction: .previous)
                    } else if damped <= -pagerThreshold, let next = neighbors.next {
                        navigateToNeighbor(next, direction: .next)
                    } else {
                        settledPagerOffset = damped
                        withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                            settledPagerOffset = 0
                        }
                    }
                }
            }
    }

    private func replyButton(_ thread: MailThread, compact: Bool) -> some View {
        Button {
            HearthHaptics.tap()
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
                        .frame(minWidth: 86, minHeight: 44)
                        .padding(.horizontal, 12)
                }
            }
            .foregroundStyle(palette.paper)
            .background(
                Capsule()
                    .fill(palette.ink)
                    .overlay {
                        Capsule()
                            .strokeBorder(
                                LinearGradient(
                                    colors: [Color.white.opacity(palette.isDark ? 0.14 : 0.22), .clear],
                                    startPoint: .top,
                                    endPoint: .bottom
                                ),
                                lineWidth: 0.75
                            )
                    }
            )
            .hearthElevation(.resting)
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.95))
        .accessibilityLabel("Reply")
        .accessibilityIdentifier("readerReply")
    }

    private func tool(_ title: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button {
            HearthHaptics.tap()
            action()
        } label: {
            Image(systemName: symbol)
                .font(.body)
                .foregroundStyle(palette.ink)
                .frame(width: 44, height: 44)
                .background(palette.chip.opacity(0.85), in: Circle())
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.92))
        .accessibilityLabel(title)
    }
}

/// Calm split-pane empty state shown in the Duo reader pane when Inbox Zero is reached
/// or no conversation is currently selected.
public struct ConversationEmptyPaneView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
                ZStack {
                    Circle()
                        .fill(
                            RadialGradient(
                                colors: [palette.successInk.opacity(0.18), .clear],
                                center: .center,
                                startRadius: 6,
                                endRadius: 44
                            )
                        )
                        .frame(width: 88, height: 88)
                    Image(systemName: "checkmark.circle")
                        .font(.system(size: 46, weight: .light))
                        .foregroundStyle(palette.successInk)
                }
            } else {
                ZStack {
                    Circle()
                        .fill(
                            RadialGradient(
                                colors: [palette.hearthGlow, .clear],
                                center: .center,
                                startRadius: 8,
                                endRadius: 48
                            )
                        )
                        .frame(width: 96, height: 96)
                    HearthFlameIcon(size: 36, palette: palette, glowIntensity: 0.9)
                }
                .padding(10)
                .hearthGlass(.ultraThinMaterial, in: Circle(), elevation: .resting)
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
                        HearthHaptics.tap()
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
                        .hearthCard(cornerRadius: 14)
                    }
                    .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.97))

                    Button {
                        HearthHaptics.tap()
                        withAnimation(HearthMotion.resolved(HearthMotion.fluid, reduceMotion: reduceMotion)) {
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
                        .hearthCard(cornerRadius: 14)
                    }
                    .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.97))
                }
                .padding(.top, 6)
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.clear)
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
                            Image(systemName: attachmentTypeSymbol(for: attachment))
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
                    .hearthCard(cornerRadius: 18)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("MIME type")
                            .font(HearthTypography.caption)
                            .foregroundStyle(palette.muted)
                        Text(attachment.mimeType)
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.ink)

                        if !attachment.previewSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Divider().overlay(palette.hairline).padding(.vertical, 6)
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
                    .hearthCard(cornerRadius: 18)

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

private struct CompactConversationSwipeModifier<LegacyGesture: Gesture>: ViewModifier {
    let isEnabled: Bool
    let legacyGesture: LegacyGesture

    @ViewBuilder
    func body(content: Content) -> some View {
        if !isEnabled {
            content
        } else {
            content.simultaneousGesture(legacyGesture)
        }
    }
}
