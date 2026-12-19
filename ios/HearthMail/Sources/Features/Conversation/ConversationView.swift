import SwiftUI

/// Full conversation reader with expandable messages, star, reclassify label,
/// archive/snooze actions, attachment preview sheet, and Reply & Forward buttons.
/// Adapts seamlessly between Compact full-screen presentation and Duo split-pane embedding.
public struct ConversationView: View {
    public let threadId: String
    public let isEmbeddedInSplit: Bool

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.hearthIsEmbeddedInSplit) private var envEmbeddedInSplit
    @State private var manuallyExpandedIds: Set<String> = []
    @State private var manuallyCollapsedIds: Set<String> = []
    @State private var previewAttachment: MailAttachment? = nil

    public init(threadId: String, isEmbeddedInSplit: Bool = false) {
        self.threadId = threadId
        self.isEmbeddedInSplit = isEmbeddedInSplit
    }

    private var isEmbedded: Bool {
        isEmbeddedInSplit || envEmbeddedInSplit
    }

    private var readerHorizontalPadding: CGFloat {
        if isEmbedded {
            return 28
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
                                .padding(
                                    .trailing,
                                    (!isEmbedded && metrics.hasTrailingCoverCutout)
                                        ? max(0, metrics.topBandTrailingClearance - readerHorizontalPadding)
                                        : 0
                                )
                                .frame(
                                    minHeight: (!isEmbedded && metrics.hasTrailingCoverCutout)
                                        ? max(0, metrics.coverCutoutClearHeight - 60)
                                        : 0,
                                    alignment: .topLeading
                                )
                            messagesSection(thread)
                            actionsSection(thread)
                        }
                        .frame(maxWidth: isEmbedded ? 680 : .infinity, alignment: .leading)
                        .padding(.horizontal, readerHorizontalPadding)
                        .padding(.top, isEmbedded ? 12 : 8)
                        .padding(.bottom, isEmbedded ? 112 : 44)
                        .frame(maxWidth: .infinity, alignment: .center)
                    }
                }
                .background(palette.paper.ignoresSafeArea())
                .onChange(of: threadId) { _, _ in
                    manuallyExpandedIds.removeAll()
                    manuallyCollapsedIds.removeAll()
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
        HStack {
            if !isEmbedded {
                Button {
                    withAnimation(.easeOut(duration: 0.2)) {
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

            Button {
                store.toggleStar(threadId: thread.id)
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: thread.isStarred ? "star.fill" : "star")
                        .foregroundStyle(thread.isStarred ? palette.ember : palette.muted)
                    Text(thread.isStarred ? "Starred" : "Star")
                        .font(HearthTypography.control)
                        .foregroundStyle(palette.ink)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(palette.chip, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(thread.isStarred ? "Remove star" : "Star conversation")
        }
        .padding(.leading, isEmbedded ? 24 : (metrics.isNarrowCover ? 14 : 16))
        .padding(
            .trailing,
            (!isEmbedded && metrics.hasTrailingCoverCutout)
                ? metrics.topBandTrailingClearance
                : (isEmbedded ? 24 : (metrics.isNarrowCover ? 14 : 16))
        )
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
                            VStack(alignment: .leading, spacing: 2) {
                                Text(message.senderName)
                                    .font(HearthTypography.senderName)
                                    .foregroundStyle(palette.ink)
                                Text(isExpanded ? message.recipientSummary : message.body)
                                    .font(HearthTypography.rowPreview)
                                    .foregroundStyle(palette.muted)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Text(message.timestampLabel)
                                .font(HearthTypography.timestamp)
                                .foregroundStyle(palette.muted)
                            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                .font(.system(size: 11, weight: .semibold))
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
                                            .foregroundStyle(palette.archiveGreen)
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
                        }
                        .padding(14)
                    }
                }
                .hearthCard(cornerRadius: 16)
            }
        }
    }

    // MARK: - Actions Bar

    private func actionsSection(_ thread: MailThread) -> some View {
        VStack(spacing: 10) {
            HStack(spacing: metrics.isNarrowCover ? 6 : 8) {
                if thread.isInInbox {
                    actionPill(title: "Archive", systemImage: "archivebox") {
                        store.archive(threadIds: [thread.id])
                        if layoutMode == .duo && store.selectedThreadId == thread.id {
                            store.selectNextAvailableThread(after: thread.id)
                        }
                    }
                    actionPill(title: "Snooze", systemImage: "clock") {
                        store.presentedSheet = .snooze(threadId: thread.id)
                    }
                } else {
                    actionPill(title: "Move to Inbox", systemImage: "tray.and.arrow.down") {
                        store.restoreToInbox(threadId: thread.id)
                        if !isEmbedded {
                            store.selectedThreadId = nil
                        }
                    }
                }

                actionPill(title: "Forward", systemImage: "arrowshape.turn.up.right") {
                    store.startForward(of: thread.id)
                }
            }

            Button {
                store.startReply(to: thread.id)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "arrowshape.turn.up.left")
                    Text("Reply")
                }
            }
            .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
        }
        .padding(.top, 6)
    }

    private func actionPill(title: String, systemImage: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: systemImage)
                    .font(.system(size: 13))
                Text(title)
                    .font(HearthTypography.control)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .foregroundStyle(palette.ink)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, metrics.isNarrowCover ? 6 : 10)
            .padding(.vertical, 11)
            .background(palette.chip, in: Capsule())
        }
        .buttonStyle(.plain)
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
                    .foregroundStyle(palette.archiveGreen)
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

/// In-memory attachment preview sheet (matches the trail map / document preview study).
public struct AttachmentPreviewSheet: View {
    public let attachment: MailAttachment

    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    public init(attachment: MailAttachment) {
        self.attachment = attachment
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    // Stylised vector trail-map / document preview card
                    ZStack {
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(Color(hex: 0xE6E9DE))

                        Canvas { context, size in
                            var lake = Path()
                            lake.move(to: CGPoint(x: size.width * 0.25, y: 0))
                            lake.addQuadCurve(
                                to: CGPoint(x: size.width * 0.42, y: size.height * 0.48),
                                control: CGPoint(x: size.width * 0.68, y: size.height * 0.3)
                            )
                            lake.addQuadCurve(
                                to: CGPoint(x: size.width * 0.65, y: size.height),
                                control: CGPoint(x: size.width * 0.22, y: size.height * 0.72)
                            )
                            lake.addLine(to: CGPoint(x: size.width, y: size.height))
                            lake.addLine(to: CGPoint(x: size.width, y: 0))
                            lake.closeSubpath()
                            context.fill(lake, with: .color(Color(hex: 0x92BACB)))

                            var trail = Path()
                            trail.move(to: CGPoint(x: size.width * 0.12, y: size.height * 0.88))
                            trail.addQuadCurve(
                                to: CGPoint(x: size.width * 0.24, y: size.height * 0.52),
                                control: CGPoint(x: size.width * 0.36, y: size.height * 0.70)
                            )
                            trail.addQuadCurve(
                                to: CGPoint(x: size.width * 0.32, y: size.height * 0.20),
                                control: CGPoint(x: size.width * 0.14, y: size.height * 0.36)
                            )
                            context.stroke(
                                trail,
                                with: .color(Color(hex: 0x98613F)),
                                style: StrokeStyle(lineWidth: 3.5, lineCap: .round, dash: [6, 5])
                            )

                            let markerRect = CGRect(
                                x: size.width * 0.32 - 6,
                                y: size.height * 0.20 - 6,
                                width: 12,
                                height: 12
                            )
                            context.fill(Path(ellipseIn: markerRect), with: .color(Color(hex: 0x20232A)))
                        }
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))

                        VStack {
                            HStack {
                                Text("North trail")
                                    .font(HearthTypography.caption)
                                    .foregroundStyle(Color(hex: 0x20232A))
                                    .padding(14)
                                Spacer()
                            }
                            Spacer()
                            HStack {
                                Spacer()
                                Text("Lake")
                                    .font(HearthTypography.caption)
                                    .foregroundStyle(Color(hex: 0x20232A))
                                    .padding(16)
                            }
                        }
                    }
                    .frame(height: 240)

                    VStack(alignment: .leading, spacing: 6) {
                        Text(attachment.filename)
                            .font(HearthTypography.senderName)
                            .foregroundStyle(palette.ink)
                        Text("\(attachment.mimeType) · \(attachment.sizeDescription)")
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                        Text(attachment.previewSummary)
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.ink)
                            .padding(.top, 4)
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .hearthCard(cornerRadius: 16)

                    Text("Previewed locally in memory — never written to unencrypted temp storage.")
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
