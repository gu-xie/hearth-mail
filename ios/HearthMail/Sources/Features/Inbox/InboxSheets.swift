import SwiftUI

/// Inspect why a message was classified and reclassify it (or toggle Needs Reply).
public struct ReclassifySheet: View {
    public let threadId: String

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    public init(threadId: String) {
        self.threadId = threadId
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                if let thread = store.thread(byId: threadId) {
                    VStack(alignment: .leading, spacing: 16) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(thread.senderName)
                                .font(HearthTypography.senderName)
                                .foregroundStyle(palette.ink)

                            Text(thread.subject)
                                .font(HearthTypography.rowSubject)
                                .foregroundStyle(palette.ink)

                            HStack(spacing: 8) {
                                HearthTagView(thread.category.displayPath)
                                if thread.needsReply {
                                    NeedsReplyBadgeView()
                                }
                            }
                            .padding(.top, 2)

                            Text(thread.classificationReason)
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.muted)
                                .padding(.top, 4)

                            if thread.aiConfidence > 0, thread.classificationReason != "Manually sorted", thread.classificationReason != "Automatic sorting off" {
                                let pct = Int((thread.aiConfidence * 100).rounded())
                                Text(store.connected ? "Confidence · \(pct)%" : "Sample confidence · \(pct)%")
                                    .font(HearthTypography.timestamp)
                                    .foregroundStyle(palette.muted)
                            }
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .hearthCard(cornerRadius: 16)

                        VStack(alignment: .leading, spacing: 0) {
                            Text("MOVE TO CATEGORY")
                                .font(HearthTypography.caption)
                                .foregroundStyle(palette.muted)
                                .tracking(1.0)
                                .padding(.bottom, 8)

                            ForEach(MailCategory.allCases) { category in
                                Button {
                                    store.reclassify(threadId: thread.id, to: category)
                                    dismiss()
                                } label: {
                                    HStack {
                                        Text(category.displayPath)
                                            .font(HearthTypography.body)
                                            .foregroundStyle(palette.ink)
                                        Spacer()
                                        if thread.category == category {
                                            Image(systemName: "checkmark")
                                                .font(.system(size: 13, weight: .semibold))
                                                .foregroundStyle(palette.ink)
                                        }
                                    }
                                    .padding(.vertical, 13)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("category_\(category.rawValue)")
                                .accessibilityAddTraits(thread.category == category ? .isSelected : [])

                                if category != MailCategory.allCases.last {
                                    Divider().overlay(palette.line)
                                }
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                        .hearthCard(cornerRadius: 16)

                        Button {
                            store.reclassify(
                                threadId: thread.id,
                                to: thread.category,
                                needsReply: !thread.needsReply
                            )
                            dismiss()
                        } label: {
                            HStack {
                                Image(systemName: "arrowshape.turn.up.left")
                                Text(thread.needsReply ? "Remove Needs Reply" : "Mark as Needs Reply")
                                Spacer()
                            }
                            .font(HearthTypography.control)
                            .foregroundStyle(palette.replyText)
                            .padding(14)
                            .background(palette.replyBackground, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(18)
                } else {
                    Text("Message unavailable.")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.muted)
                        .padding(24)
                }
            }
            .background(palette.paper.ignoresSafeArea())
            .navigationTitle("Classification")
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
        .presentationDragIndicator(.visible)
    }
}

/// Time-picker bottom sheet opened on Snooze swipe or Conversation snooze action.
public struct SnoozeSheet: View {
    public let threadId: String

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var customDate: Date = Date().addingTimeInterval(3600 * 4)
    @State private var showCustomPicker: Bool = false

    private let presets: [(label: String, detail: String, icon: String)] = [
        ("Later today · 5 PM", "Today at 5:00 PM", "sun.haze"),
        ("Tomorrow · 9 AM", "Tomorrow morning", "sunrise"),
        ("This weekend · 10 AM", "Saturday morning", "sparkles"),
        ("Monday · 9 AM", "Start of next week", "calendar")
    ]

    private func presetTitle(at index: Int, wakeDate: Date) -> String {
        if store.connected {
            return wakeDate.formatted(date: .abbreviated, time: .shortened)
        }
        if index == 0, !Calendar.current.isDateInToday(wakeDate) {
            return "Tomorrow · 5 PM"
        }
        return presets[index].label
    }

    private func presetSubtitle(at index: Int, wakeDate: Date) -> String {
        let baseDetail = (index == 0 && !Calendar.current.isDateInToday(wakeDate))
            ? "Tomorrow at 5:00 PM"
            : presets[index].detail
        return store.connected ? "\(baseDetail) · On this device" : baseDetail
    }

    private func wakeTime(_ index: Int) -> Date {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = .current
        let now = Date()
        var time = DateComponents()
        time.hour = [17, 9, 10, 9][index]
        time.minute = 0
        if index == 2 { time.weekday = 7 }
        if index == 3 { time.weekday = 2 }
        let after = index == 1 ? cal.startOfDay(for: now).addingTimeInterval(12 * 3600) : now
        return cal.nextDate(after: after, matching: time, matchingPolicy: .nextTime) ?? now.addingTimeInterval(86400)
    }

    public init(threadId: String) {
        self.threadId = threadId
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let thread = store.thread(byId: threadId) {
                        Text(thread.subject)
                            .font(HearthTypography.rowSubject)
                            .foregroundStyle(palette.muted)
                            .lineLimit(1)

                        if thread.snoozedUntil != nil {
                            Button {
                                store.restoreToInbox(threadId: threadId)
                                dismiss()
                            } label: {
                                Label("Remove snooze", systemImage: "tray.and.arrow.down")
                                    .font(HearthTypography.control)
                                    .foregroundStyle(palette.ink)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(14)
                                    .hearthCard(cornerRadius: 14)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("unsnoozeButton")
                        }
                    }

                    if store.connected {
                        Text("Snooze applies only on this device. Gmail keeps the conversation in your inbox.")
                            .font(.footnote).foregroundStyle(palette.muted)
                    }
                    VStack(spacing: 0) {
                        ForEach(Array(presets.enumerated()), id: \.offset) { index, item in
                            let date = wakeTime(index)
                            let title = presetTitle(at: index, wakeDate: date)
                            let subtitle = presetSubtitle(at: index, wakeDate: date)
                            Button {
                                HearthHaptics.tap()
                                store.snooze(threadId: threadId, until: title, wakeAt: date)
                                dismiss()
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: item.icon)
                                        .font(.system(size: 16))
                                        .foregroundStyle(palette.snoozeInk)
                                        .frame(width: 24)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(title)
                                            .font(HearthTypography.control)
                                            .foregroundStyle(palette.ink)
                                        Text(subtitle)
                                            .font(HearthTypography.timestamp)
                                            .foregroundStyle(palette.muted)
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(palette.muted)
                                }
                                .padding(.vertical, 13)
                                .padding(.horizontal, 14)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("snoozePreset_\(index)")

                            if index < presets.count - 1 {
                                Divider().overlay(palette.line).padding(.leading, 50)
                            }
                        }
                    }
                    .hearthCard(cornerRadius: 16)

                    VStack(alignment: .leading, spacing: 10) {
                        Button {
                            withAnimation(.easeInOut(duration: 0.2)) {
                                showCustomPicker.toggle()
                            }
                        } label: {
                            HStack {
                                Image(systemName: "clock")
                                    .foregroundStyle(palette.snoozeInk)
                                Text("Pick date & time")
                                    .font(HearthTypography.control)
                                    .foregroundStyle(palette.ink)
                                Spacer()
                                Image(systemName: showCustomPicker ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(palette.muted)
                            }
                            .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)

                        if showCustomPicker {
                            DatePicker(
                                "Return to inbox",
                                selection: $customDate,
                                in: Date()...,
                                displayedComponents: [.date, .hourAndMinute]
                            )
                            .datePickerStyle(.compact)
                            .tint(palette.ink)

                            Button("Snooze until selected time") {
                                let formatted = customDate.formatted(date: .abbreviated, time: .shortened)
                                store.snooze(threadId: threadId, until: formatted, wakeAt: customDate)
                                dismiss()
                            }
                            .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                            .padding(.top, 4)
                        }
                    }
                    .padding(14)
                    .hearthCard(cornerRadius: 16)
                }
                .padding(18)
            }
            .background(palette.paper.ignoresSafeArea())
            .navigationTitle("Snooze until")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Cancel") { dismiss() }
                        .font(HearthTypography.control)
                        .foregroundStyle(palette.ink)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
