import SwiftUI
import UIKit

/// High-density Hybrid message row with cancellation-safe spring swipe mechanics
/// (Archive with smooth row collapse, Snooze time-picker sheet, short-swipe cancel)
/// and Warm Glass elevated card selection in Duo split mode.
public struct MessageRowView: View {
    public let thread: MailThread
    public let swipeDirection: SwipeDirectionSetting
    public let isSelected: Bool
    public let accountBadge: String?
    public let onTap: () -> Void
    public let onInspectClassification: () -> Void
    public let onArchive: () -> Void
    public let onSnooze: () -> Void
    public let onToggleStar: (() -> Void)?
    public let onToggleRead: (() -> Void)?
    public let onRestoreToInbox: (() -> Void)?

    private struct SwipeGestureState {
        var translation: CGFloat = 0
        var isHorizontal: Bool = false
    }

    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMetrics) private var metrics
    @GestureState private var activeSwipe = SwipeGestureState()
    @State private var commitOffset: CGFloat = 0
    @State private var didTriggerThresholdHaptic: Bool = false
    @State private var isArchiving = false
    @State private var suppressTapUntil = ContinuousClock.now
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let swipeThreshold: CGFloat = 92
    @ScaledMetric(relativeTo: .subheadline) private var rowHeight: CGFloat = 80
    @Environment(\.displayScale) private var displayScale
    @Environment(\.dynamicTypeSize) private var typeSize

    public init(
        thread: MailThread,
        swipeDirection: SwipeDirectionSetting,
        isSelected: Bool = false,
        accountBadge: String? = nil,
        onTap: @escaping () -> Void,
        onInspectClassification: @escaping () -> Void,
        onArchive: @escaping () -> Void,
        onSnooze: @escaping () -> Void,
        onToggleStar: (() -> Void)? = nil,
        onToggleRead: (() -> Void)? = nil,
        onRestoreToInbox: (() -> Void)? = nil
    ) {
        self.thread = thread
        self.swipeDirection = swipeDirection
        self.isSelected = isSelected
        self.accountBadge = accountBadge
        self.onTap = onTap
        self.onInspectClassification = onInspectClassification
        self.onArchive = onArchive
        self.onSnooze = onSnooze
        self.onToggleStar = onToggleStar
        self.onToggleRead = onToggleRead
        self.onRestoreToInbox = onRestoreToInbox
    }

    private var dragOffset: CGFloat {
        activeSwipe.translation + commitOffset
    }

    private var isArchiveGesture: Bool {
        switch swipeDirection {
        case .rightArchives:
            return dragOffset >= 0
        case .leftArchives:
            return dragOffset < 0
        }
    }

    private var activeBackdropColor: Color {
        isArchiveGesture ? palette.archiveGreen : palette.snoozeSlate
    }

    private var actionTitle: String {
        isArchiveGesture ? "Archive" : "Later"
    }

    private var actionIcon: String {
        isArchiveGesture ? "archivebox" : "clock"
    }

    private var pastThreshold: Bool {
        abs(dragOffset) >= swipeThreshold
    }

    private var rowHorizontalPadding: CGFloat {
        metrics.isNarrowCover ? 12 : 16
    }

    private var accentBarColor: Color {
        if palette.isHighContrast {
            return palette.ink
        }
        return palette.ember
    }

    private var isCompactBadgePane: Bool {
        typeSize.isAccessibilitySize
            || (metrics.mode == .duo && (metrics.inboxListPaneWidth < 320 || metrics.splitLeftPaneWidth < 360))
    }

    public var body: some View {
        ZStack(alignment: dragOffset >= 0 ? .leading : .trailing) {
            if abs(dragOffset) > 0.5 || isArchiving {
                activeBackdropColor
                    .overlay(alignment: dragOffset >= 0 ? .leading : .trailing) {
                        HStack(spacing: 6) {
                            Image(systemName: actionIcon)
                                .font(.system(size: 15, weight: .semibold))
                            Text(actionTitle)
                                .font(HearthTypography.controlBold)
                        }
                        .foregroundStyle(Color.white)
                        .scaleEffect(pastThreshold || isArchiving ? 1.04 : 0.92)
                        .opacity(pastThreshold || isArchiving ? 1.0 : 0.72)
                        .animation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion), value: pastThreshold)
                        .padding(.horizontal, 18)
                    }
            }

            rowContent
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(minHeight: rowHeight)
                .background {
                    if isSelected {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(palette.selected)
                            .overlay {
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .strokeBorder(
                                        LinearGradient(
                                            colors: [
                                                palette.isHighContrast ? palette.ink : palette.specularTop,
                                                palette.isHighContrast ? palette.ink : palette.borderSubtle
                                            ],
                                            startPoint: .topLeading,
                                            endPoint: .bottomTrailing
                                        ),
                                        lineWidth: palette.isHighContrast ? 1.25 : 0.75
                                    )
                            }
                            .hearthElevation(.resting)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                    } else {
                        Color.clear
                    }
                }
                .overlay(alignment: .leading) {
                    if isSelected {
                        Capsule()
                            .fill(accentBarColor)
                            .frame(width: 3)
                            .shadow(color: palette.isHighContrast ? .clear : palette.emberHalo, radius: 4, y: 0)
                            .padding(.leading, 9)
                            .padding(.vertical, 12)
                            .transition(.opacity.combined(with: .scale(scale: 0.75, anchor: .leading)))
                    }
                }
                .offset(x: dragOffset)
                .contentShape(Rectangle())
                .onTapGesture {
                    guard allowsTap else { return }
                    HearthHaptics.tap()
                    onTap()
                }
                .simultaneousGesture(swipeGesture)
        }
        .frame(minHeight: rowHeight)
        .clipped()
        .allowsHitTesting(!isArchiving)
        .animation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion), value: isSelected)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(voiceOverSummary)
        .accessibilityIdentifier("thread_\(thread.id)")
        .accessibilityAddTraits(isSelected ? [.isSelected, .isButton] : .isButton)
        .accessibilityAction { onTap() }
        .accessibilityAction(named: "Archive") { onArchive() }
        .accessibilityAction(named: "Snooze") { onSnooze() }
        .accessibilityAction(named: thread.isStarred ? "Remove star" : "Star") { onToggleStar?() }
        .accessibilityAction(named: thread.isUnread ? "Mark read" : "Mark unread") { onToggleRead?() }
        .accessibilityAction(named: "Change category") { onInspectClassification() }
        .contextMenu {
            if thread.isInInbox {
                Button { onArchive() } label: { Label("Archive", systemImage: "archivebox") }
                Button { onSnooze() } label: { Label("Snooze", systemImage: "clock") }
            } else if let onRestoreToInbox {
                Button { onRestoreToInbox() } label: { Label("Move to Inbox", systemImage: "tray.and.arrow.down") }
            }
            if let onToggleStar {
                Button { onToggleStar() } label: {
                    Label(thread.isStarred ? "Remove star" : "Star", systemImage: thread.isStarred ? "star.slash" : "star")
                }
            }
            if let onToggleRead {
                Button { onToggleRead() } label: {
                    Label(thread.isUnread ? "Mark read" : "Mark unread",
                          systemImage: thread.isUnread ? "envelope.open" : "envelope.badge")
                }
            }
            Divider()
            Button { onInspectClassification() } label: {
                Label("Change category", systemImage: "tag")
            }
        }
    }

    private var voiceOverSummary: String {
        [
            thread.isUnread ? "Unread" : nil,
            thread.senderName,
            thread.isStarred ? "Starred" : nil,
            thread.needsReply ? "Needs Reply" : nil,
            thread.subject,
            thread.category.displayPath,
            thread.timestampLabel,
            thread.preview
        ].compactMap { $0 }.joined(separator: ", ")
    }

    private var rowContent: some View {
        VStack(alignment: .leading, spacing: 2.5) {
            // Line 1: Unread dot, Sender, Star, Needs Reply badge, Timestamp
            HStack(spacing: 6) {
                Text(thread.senderName)
                    .font(.subheadline.weight(thread.isUnread ? .bold : .medium))
                    .overlay(alignment: .leading) {
                        if thread.isUnread {
                            Circle()
                                .fill(palette.ember)
                                .frame(width: 6, height: 6)
                                .shadow(color: palette.isHighContrast ? .clear : palette.emberHalo, radius: 3, y: 0)
                                .offset(x: -10)
                        }
                    }
                    .accessibilityLabel(thread.isUnread ? "Unread, \(thread.senderName)" : thread.senderName)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .layoutPriority(1)

                if thread.isStarred {
                    Image(systemName: "star.fill")
                        .font(.system(size: 10))
                        .foregroundStyle(palette.ember)
                }

                if let accountBadge, !accountBadge.isEmpty {
                    Text(accountBadge)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.muted)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(palette.chip, in: Capsule())
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if thread.needsReply {
                    Button(action: inspectLabel) {
                        ViewThatFits(in: .horizontal) {
                            NeedsReplyBadgeView().fixedSize()
                            Image(systemName: "arrowshape.turn.up.left.fill")
                                .foregroundStyle(palette.replyText)
                                .font(.caption)
                                .padding(4)
                                .background(palette.replyBackground, in: Circle())
                        }
                        .frame(maxWidth: isCompactBadgePane ? 26 : nil)
                        .accessibilityLabel("Needs Reply")
                    }
                    .buttonStyle(.plain)
                }

                Text(thread.timestampLabel)
                    .font(HearthTypography.timestamp)
                    .foregroundStyle(palette.muted)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }

            // Line 2: Serif Subject sharing the line with right-aligned subtle category label
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(thread.subject)
                    .font(.system(.callout, design: .serif))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)

                Spacer(minLength: 4)

                Button(action: inspectLabel) {
                    HearthTagView(thread.category.displayName)
                        .contentShape(Rectangle().inset(by: -7))
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityLabel("Category \(thread.category.displayName). Tap to inspect or reclassify.")
            }

            // Line 3: Single-line preview
            Text(thread.preview)
                .font(.footnote)
                .foregroundStyle(palette.muted)
                .lineLimit(1)
        }
        .padding(.leading, max(17, rowHorizontalPadding))
        .padding(.trailing, rowHorizontalPadding)
        .padding(.vertical, 7)
        .overlay(alignment: .bottom) {
            if !isSelected {
                Rectangle()
                    .fill(palette.hairline)
                    .frame(height: 1 / displayScale)
                    .padding(.horizontal, rowHorizontalPadding)
            }
        }
    }

    private var allowsTap: Bool {
        !activeSwipe.isHorizontal && !isArchiving && abs(dragOffset) < 4 && ContinuousClock.now >= suppressTapUntil
    }

    private func inspectLabel() {
        // A label moves under the finger while a swipe is in progress. SwiftUI
        // may deliver its button action just after the drag recognizer ends.
        guard allowsTap else { return }
        HearthHaptics.tap()
        onInspectClassification()
    }

    private var swipeGesture: some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .global)
            .updating($activeSwipe) { value, state, transaction in
                let dx = value.translation.width
                let dy = value.translation.height
                if !state.isHorizontal {
                    guard abs(dx) > abs(dy) * 1.15 else { return }
                    state.isHorizontal = true
                }
                transaction.disablesAnimations = true
                state.translation = dx
            }
            .onChanged { value in
                let dx = value.translation.width
                let dy = value.translation.height
                guard activeSwipe.isHorizontal || abs(dx) > abs(dy) * 1.15 else { return }
                let crossed = abs(dx) >= swipeThreshold
                if crossed && !didTriggerThresholdHaptic {
                    didTriggerThresholdHaptic = true
                    HearthHaptics.threshold()
                } else if !crossed {
                    didTriggerThresholdHaptic = false
                }
            }
            .onEnded { value in
                let dx = value.translation.width
                let dy = value.translation.height
                let wasHorizontal = activeSwipe.isHorizontal || abs(dx) > abs(dy) * 1.15
                didTriggerThresholdHaptic = false
                guard wasHorizontal else { return }
                suppressTapUntil = .now.advanced(by: .milliseconds(260))

                guard abs(dx) >= swipeThreshold else {
                    commitOffset = dx
                    withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                        commitOffset = 0
                    }
                    return
                }

                let archiving = (swipeDirection == .rightArchives) ? (dx > 0) : (dx < 0)
                if archiving {
                    HearthHaptics.commit()
                    isArchiving = true
                    commitOffset = dx
                    let distance = max(metrics.containerSize.width, 440)
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18), completionCriteria: .removed) {
                        commitOffset = dx > 0 ? distance : -distance
                    } completion: {
                        // A lazy stack may reuse this exact row when Undo is tapped.
                        // Let the list close the gap and leave no collapsed row behind.
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
                            onArchive()
                        }
                        var reset = Transaction()
                        reset.disablesAnimations = true
                        withTransaction(reset) {
                            commitOffset = 0
                            isArchiving = false
                        }
                    }
                } else {
                    HearthHaptics.tap()
                    commitOffset = dx
                    withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                        commitOffset = 0
                    }
                    onSnooze()
                }
            }
    }
}

/// Monochrome amber Needs Reply pill using SF Symbol instead of emoji glyph.
public struct NeedsReplyBadgeView: View {
    @Environment(\.hearthPalette) private var palette

    public init() {}

    public var body: some View {
        HStack(spacing: 3) {
            Image(systemName: "arrowshape.turn.up.left")
                .font(.system(size: 9.5, weight: .semibold))
            Text("Needs Reply")
                .font(HearthTypography.tag)
        }
        .foregroundStyle(palette.replyText)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(palette.replyBackground, in: Capsule())
        .overlay {
            Capsule().strokeBorder(
                palette.isHighContrast ? palette.ink.opacity(0.7) : palette.replyText.opacity(0.18),
                lineWidth: palette.isHighContrast ? 1 : 0.6
            )
        }
        .lineLimit(1)
    }
}
