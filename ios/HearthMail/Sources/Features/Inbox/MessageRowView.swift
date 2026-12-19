import SwiftUI
import UIKit

/// High-density Hybrid message row with native spring swipe mechanics
/// (Archive with smooth row collapse, Snooze time-picker sheet, short-swipe cancel)
/// and clean desktop-parity selection highlight in Duo split mode.
public struct MessageRowView: View {
    public let thread: MailThread
    public let swipeDirection: SwipeDirectionSetting
    public let isSelected: Bool
    public let onTap: () -> Void
    public let onInspectClassification: () -> Void
    public let onArchive: () -> Void
    public let onSnooze: () -> Void

    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMetrics) private var metrics
    @State private var dragOffset: CGFloat = 0
    @State private var isDraggingHorizontally: Bool = false
    @State private var didTriggerThresholdHaptic: Bool = false
    @State private var isCollapsing: Bool = false

    private let swipeThreshold: CGFloat = 92
    private let rowHeight: CGFloat = 80

    public init(
        thread: MailThread,
        swipeDirection: SwipeDirectionSetting,
        isSelected: Bool = false,
        onTap: @escaping () -> Void,
        onInspectClassification: @escaping () -> Void,
        onArchive: @escaping () -> Void,
        onSnooze: @escaping () -> Void
    ) {
        self.thread = thread
        self.swipeDirection = swipeDirection
        self.isSelected = isSelected
        self.onTap = onTap
        self.onInspectClassification = onInspectClassification
        self.onArchive = onArchive
        self.onSnooze = onSnooze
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
        return palette.isDark ? palette.ink.opacity(0.78) : palette.ink.opacity(0.82)
    }

    @ViewBuilder
    private var rowBackground: some View {
        if isSelected {
            ZStack {
                palette.selected
                if !palette.isDark {
                    palette.chip.opacity(palette.isHighContrast ? 0.75 : 0.45)
                }
            }
        } else {
            palette.paper
        }
    }

    public var body: some View {
        ZStack(alignment: dragOffset >= 0 ? .leading : .trailing) {
            if dragOffset != 0 || isCollapsing {
                activeBackdropColor
                    .overlay(alignment: dragOffset >= 0 ? .leading : .trailing) {
                        HStack(spacing: 6) {
                            Image(systemName: actionIcon)
                                .font(.system(size: 15, weight: .semibold))
                            Text(actionTitle)
                                .font(HearthTypography.controlBold)
                        }
                        .foregroundStyle(Color.white)
                        .opacity(pastThreshold || isCollapsing ? 1.0 : 0.65)
                        .padding(.horizontal, 18)
                    }
            }

            rowContent
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(height: rowHeight)
                .background(rowBackground)
                .overlay(alignment: .leading) {
                    if isSelected {
                        RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                            .fill(accentBarColor)
                            .frame(width: 3)
                            .padding(.vertical, 8)
                            .transition(.opacity.combined(with: .scale(scale: 0.75, anchor: .leading)))
                    }
                }
                .offset(x: dragOffset)
                .contentShape(Rectangle())
                .onTapGesture {
                    guard abs(dragOffset) < 4 else { return }
                    onTap()
                }
                .simultaneousGesture(swipeGesture)
        }
        .frame(height: isCollapsing ? 0 : rowHeight)
        .clipped()
        .animation(.spring(response: 0.28, dampingFraction: 0.86), value: isCollapsing)
        .animation(.spring(response: 0.20, dampingFraction: 0.88), value: isSelected)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var rowContent: some View {
        VStack(alignment: .leading, spacing: 2) {
            // Line 1: Unread dot, Sender, Star, Needs Reply badge, Timestamp
            HStack(spacing: 6) {
                if thread.isUnread {
                    Circle()
                        .fill(palette.ember)
                        .frame(width: 7, height: 7)
                        .accessibilityLabel("Unread")
                }

                Text(thread.senderName)
                    .font(HearthTypography.senderName)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)

                if thread.isStarred {
                    Image(systemName: "star.fill")
                        .font(.system(size: 10))
                        .foregroundStyle(palette.ember)
                }

                Spacer(minLength: 4)

                if thread.needsReply {
                    Button(action: onInspectClassification) {
                        NeedsReplyBadgeView()
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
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
                    .font(HearthTypography.rowSubject)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)

                Spacer(minLength: 4)

                Button(action: onInspectClassification) {
                    HearthTagView(thread.category.displayName)
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityLabel("Category \(thread.category.displayName). Tap to inspect or reclassify.")
            }

            // Line 3: Single-line preview
            Text(thread.preview)
                .font(HearthTypography.rowPreview)
                .foregroundStyle(palette.muted)
                .lineLimit(1)
        }
        .padding(.horizontal, rowHorizontalPadding)
        .padding(.vertical, 8)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.line)
                .frame(height: 1 / UIScreen.main.scale)
                .padding(.horizontal, rowHorizontalPadding)
        }
    }

    private var swipeGesture: some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .local)
            .onChanged { value in
                let dx = value.translation.width
                let dy = value.translation.height
                if !isDraggingHorizontally {
                    guard abs(dx) > abs(dy) * 1.15 else { return }
                    isDraggingHorizontally = true
                }
                dragOffset = dx

                let crossed = abs(dx) >= swipeThreshold
                if crossed && !didTriggerThresholdHaptic {
                    didTriggerThresholdHaptic = true
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                } else if !crossed {
                    didTriggerThresholdHaptic = false
                }
            }
            .onEnded { value in
                guard isDraggingHorizontally else { return }
                isDraggingHorizontally = false
                didTriggerThresholdHaptic = false

                let dx = value.translation.width
                guard abs(dx) >= swipeThreshold else {
                    withAnimation(.spring(response: 0.3, dampingFraction: 0.8)) {
                        dragOffset = 0
                    }
                    return
                }

                let archiving = (swipeDirection == .rightArchives) ? (dx > 0) : (dx < 0)
                if archiving {
                    let targetX: CGFloat = dx > 0 ? 440 : -440
                    withAnimation(.easeOut(duration: 0.2)) {
                        dragOffset = targetX
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) {
                        withAnimation(.spring(response: 0.26, dampingFraction: 0.88)) {
                            isCollapsing = true
                        }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.22) {
                            onArchive()
                        }
                    }
                } else {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                        dragOffset = 0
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
            if palette.isHighContrast {
                Capsule().strokeBorder(palette.ink.opacity(0.7), lineWidth: 1)
            }
        }
        .lineLimit(1)
    }
}
