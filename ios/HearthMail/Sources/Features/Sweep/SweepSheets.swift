import SwiftUI

// MARK: - Review Sweep Sheet

/// Native bottom sheet to preview suggested sweep batch, toggle individual items,
/// inspect protected mail that stays in Inbox, and archive in one tap.
public struct ReviewSweepSheet: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var selectedIds: Set<String> = []
    @State private var didInitializeSelection: Bool = false

    public init() {}

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("Across all categories · Eligible read mail matching your active rules. Starred mail, deadlines, security alerts, and messages needing a reply stay in your inbox.")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.muted)

                    let eligible = store.suggestedSweepThreads
                    if eligible.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 28, weight: .light))
                                .foregroundStyle(palette.archiveGreen)
                            Text("Nothing to sweep right now.")
                                .font(HearthTypography.senderName)
                                .foregroundStyle(palette.ink)
                            Text("Eligible read newsletters and promotions will appear here for review.")
                                .font(HearthTypography.rowPreview)
                                .foregroundStyle(palette.muted)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(20)
                        .hearthCard(cornerRadius: 16)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(eligible.enumerated()), id: \.element.id) { idx, thread in
                                let isChecked = selectedIds.contains(thread.id)
                                Button {
                                    if isChecked {
                                        selectedIds.remove(thread.id)
                                    } else {
                                        selectedIds.insert(thread.id)
                                    }
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: isChecked ? "checkmark.circle.fill" : "circle")
                                            .font(.system(size: 20))
                                            .foregroundStyle(isChecked ? palette.ink : palette.muted)

                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack {
                                                Text(thread.senderName)
                                                    .font(HearthTypography.senderName)
                                                    .foregroundStyle(palette.ink)
                                                    .lineLimit(1)
                                                Text("· \(thread.timestampLabel)")
                                                    .font(HearthTypography.timestamp)
                                                    .foregroundStyle(palette.muted)
                                            }
                                            Text(thread.subject)
                                                .font(HearthTypography.rowSubject)
                                                .foregroundStyle(palette.muted)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        HearthTagView(thread.category.displayName)
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 12)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if idx < eligible.count - 1 {
                                    Divider().overlay(palette.line).padding(.leading, 46)
                                }
                            }
                        }
                        .hearthCard(cornerRadius: 16)
                    }

                    // Protected mail explanation
                    let protectedList = store.protectedSweepThreads
                    if !protectedList.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("KEPT IN INBOX (PROTECTED)")
                                .font(HearthTypography.caption)
                                .foregroundStyle(palette.muted)
                                .tracking(1.0)
                                .padding(.leading, 4)

                            VStack(spacing: 0) {
                                ForEach(Array(protectedList.enumerated()), id: \.element.thread.id) { idx, item in
                                    HStack(spacing: 10) {
                                        Image(systemName: "shield.checkmark")
                                            .font(.system(size: 15))
                                            .foregroundStyle(palette.archiveGreen)
                                            .frame(width: 22)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(item.thread.senderName)
                                                .font(HearthTypography.controlBold)
                                                .foregroundStyle(palette.ink)
                                            Text("\(item.reason) · \(item.thread.subject)")
                                                .font(HearthTypography.timestamp)
                                                .foregroundStyle(palette.muted)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 11)

                                    if idx < protectedList.count - 1 {
                                        Divider().overlay(palette.line).padding(.leading, 46)
                                    }
                                }
                            }
                            .hearthCard(cornerRadius: 16)
                        }
                    }

                    // Primary Archive batch CTA
                    let activeSelection = eligible.map(\.id).filter { selectedIds.contains($0) }
                    Button {
                        store.applySweep(threadIds: activeSelection, isAutomatic: false)
                        dismiss()
                    } label: {
                        Text(activeSelection.isEmpty ? "Nothing selected" : "Archive \(activeSelection.count) selected")
                    }
                    .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                    .disabled(activeSelection.isEmpty)
                    .opacity(activeSelection.isEmpty ? 0.45 : 1.0)

                    Button {
                        store.presentedSheet = .autoSweep
                    } label: {
                        HStack {
                            Text("Auto-Sweep settings")
                                .font(HearthTypography.control)
                                .foregroundStyle(palette.ink)
                            Spacer()
                            Image(systemName: "arrow.right")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(palette.muted)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 13)
                        .hearthCard(cornerRadius: 14)
                    }
                    .buttonStyle(.plain)
                }
                .padding(18)
            }
            .background(palette.paper.ignoresSafeArea())
            .navigationTitle("Review sweep")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close") { dismiss() }
                        .font(HearthTypography.control)
                        .foregroundStyle(palette.ink)
                }
            }
            .onAppear {
                if !didInitializeSelection {
                    selectedIds = Set(store.suggestedSweepThreads.map(\.id))
                    didInitializeSelection = true
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Auto-Sweep Sheet

/// Configure Suggest / Assist / Automatic modes and intelligent local sweep rules.
public struct AutoSweepSheet: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    public init() {}

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    // Mode selector
                    VStack(alignment: .leading, spacing: 8) {
                        Text("AUTOMATION MODE")
                            .font(HearthTypography.caption)
                            .foregroundStyle(palette.muted)
                            .tracking(1.0)
                            .padding(.leading, 4)

                        HStack(spacing: 4) {
                            ForEach(SweepMode.allCases) { mode in
                                let isSelected = store.sweepMode == mode
                                Button {
                                    withAnimation(.easeOut(duration: 0.16)) {
                                        store.sweepMode = mode
                                    }
                                } label: {
                                    Text(mode.displayName)
                                        .font(isSelected ? HearthTypography.controlBold : HearthTypography.control)
                                        .foregroundStyle(palette.ink)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 9)
                                        .background(
                                            isSelected ? palette.selected : Color.clear,
                                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(3)
                        .background(palette.track, in: RoundedRectangle(cornerRadius: 13, style: .continuous))

                        Text(store.sweepMode.summary)
                            .font(HearthTypography.rowPreview)
                            .foregroundStyle(palette.muted)
                            .padding(.horizontal, 4)
                    }

                    // Intelligent rule toggles
                    VStack(alignment: .leading, spacing: 8) {
                        Text("INTELLIGENT RULES")
                            .font(HearthTypography.caption)
                            .foregroundStyle(palette.muted)
                            .tracking(1.0)
                            .padding(.leading, 4)

                        VStack(spacing: 0) {
                            ForEach(Array(store.sweepRules.enumerated()), id: \.element.id) { idx, rule in
                                Toggle(
                                    isOn: Binding(
                                        get: { rule.isEnabled },
                                        set: { _ in store.toggleSweepRule(id: rule.id) }
                                    )
                                ) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(rule.title)
                                            .font(HearthTypography.controlBold)
                                            .foregroundStyle(palette.ink)
                                        Text(rule.description)
                                            .font(HearthTypography.timestamp)
                                            .foregroundStyle(palette.muted)
                                    }
                                }
                                .tint(palette.archiveGreen)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 12)

                                if idx < store.sweepRules.count - 1 {
                                    Divider().overlay(palette.line).padding(.leading, 14)
                                }
                            }
                        }
                        .hearthCard(cornerRadius: 16)
                    }

                    // Safety guarantee
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "lock.shield")
                            .font(.system(size: 16))
                            .foregroundStyle(palette.archiveGreen)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Archive only · Never deletes mail")
                                .font(HearthTypography.controlBold)
                                .foregroundStyle(palette.ink)
                            Text("Always skips starred mail, deadlines, urgent or suspicious alerts, anything needing a reply, and uncertain matches. Every run is reversible in History.")
                                .font(HearthTypography.timestamp)
                                .foregroundStyle(palette.muted)
                        }
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .hearthCard(cornerRadius: 16)

                    Button {
                        store.simulateNextDayAutoSweep()
                        dismiss()
                    } label: {
                        HStack {
                            Text("Simulate next day Auto-Sweep")
                            Image(systemName: "arrow.right")
                        }
                    }
                    .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                }
                .padding(18)
            }
            .background(palette.paper.ignoresSafeArea())
            .navigationTitle("Auto-Sweep")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .font(HearthTypography.control)
                        .foregroundStyle(palette.ink)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - History & Undo Sheet

/// Lists every archive, snooze, and sweep batch with one-tap Undo to restore mail to Inbox.
public struct HistoryUndoSheet: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    public init() {}

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if store.history.isEmpty {
                        VStack(spacing: 10) {
                            Image(systemName: "clock.arrow.circlepath")
                                .font(.system(size: 32, weight: .light))
                                .foregroundStyle(palette.muted)
                            Text("No actions yet.")
                                .font(HearthTypography.senderName)
                                .foregroundStyle(palette.ink)
                            Text("Archived messages, snoozes, and sweeps will appear here so you can undo any batch at any time.")
                                .font(HearthTypography.rowPreview)
                                .foregroundStyle(palette.muted)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(28)
                        .hearthCard(cornerRadius: 16)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(store.history.enumerated()), id: \.element.id) { idx, record in
                                HStack(spacing: 12) {
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text("\(record.actionTitle) · \(record.affectedThreadIds.count)")
                                            .font(HearthTypography.controlBold)
                                            .foregroundStyle(record.isUndone ? palette.muted : palette.ink)
                                        Text(record.affectedSenders.joined(separator: ", "))
                                            .font(HearthTypography.timestamp)
                                            .foregroundStyle(palette.muted)
                                            .lineLimit(2)
                                        Text(record.timestamp.formatted(date: .omitted, time: .shortened))
                                            .font(HearthTypography.tag)
                                            .foregroundStyle(palette.muted.opacity(0.8))
                                    }

                                    Spacer()

                                    if record.isUndone {
                                        HearthTagView("Undone")
                                    } else {
                                        Button("Undo") {
                                            withAnimation(.easeOut(duration: 0.2)) {
                                                store.undoHistory(id: record.id)
                                            }
                                        }
                                        .buttonStyle(HearthChipButtonStyle(isSelected: true, palette: palette))
                                    }
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 13)

                                if idx < store.history.count - 1 {
                                    Divider().overlay(palette.line).padding(.leading, 14)
                                }
                            }
                        }
                        .hearthCard(cornerRadius: 16)
                    }
                }
                .padding(18)
            }
            .background(palette.paper.ignoresSafeArea())
            .navigationTitle("History & Undo")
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
