import SwiftUI

/// Settings & Privacy view: Swipe direction, AI sorting, reading text size,
/// calendar defaults, Auto-Sweep defaults, Theme (System/Light/Dark),
/// and "What Left My iPhone" local transparency log.
public struct SettingsView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.dismiss) private var dismiss

    public init() {}

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    appearanceSection
                    mailSection
                    calendarSection
                    organizationSection
                    privacySection
                }
                .padding(.horizontal, 18)
                .padding(.top, metrics.hasTrailingCoverCutout ? max(18, metrics.coverCutoutClearHeight - 58) : 18)
                .padding(.bottom, 18)
            }
            .ignoresSafeArea(.container, edges: metrics.hasTrailingCoverCutout ? .trailing : [])
            .background(palette.paper.ignoresSafeArea())
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .font(HearthTypography.control)
                        .foregroundStyle(palette.ink)
                }
            }
        }
    }

    // MARK: - Appearance

    private var appearanceSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption("APPEARANCE")

            VStack(spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Theme")
                        .font(HearthTypography.controlBold)
                        .foregroundStyle(palette.ink)

                    HStack(spacing: 4) {
                        ForEach(AppThemePreference.allCases) { theme in
                            let isSelected = store.settings.theme == theme
                            Button {
                                withAnimation(.easeOut(duration: 0.16)) {
                                    store.settings.theme = theme
                                }
                            } label: {
                                Text(theme.displayName)
                                    .font(isSelected ? HearthTypography.controlBold : HearthTypography.control)
                                    .foregroundStyle(palette.ink)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 8)
                                    .background(
                                        isSelected ? palette.selected : Color.clear,
                                        in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(3)
                    .background(palette.track, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .padding(14)

                Divider().overlay(palette.line).padding(.leading, 14)

                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("Layout Mode")
                            .font(HearthTypography.controlBold)
                            .foregroundStyle(palette.ink)
                        Spacer()
                        Text(layoutMode == .duo ? "Active: Duo Split" : "Active: Compact")
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                    }

                    HStack(spacing: 4) {
                        ForEach(HearthLayoutPreference.allCases) { pref in
                            let isSelected = store.layoutPreference == pref
                            Button {
                                withAnimation(.easeOut(duration: 0.16)) {
                                    store.layoutPreference = pref
                                }
                            } label: {
                                Text(layoutOptionLabel(for: pref))
                                    .font(isSelected ? HearthTypography.controlBold : HearthTypography.control)
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.82)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 8)
                                    .padding(.horizontal, 4)
                                    .background(
                                        isSelected ? palette.selected : Color.clear,
                                        in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("settingsLayoutMode_\(pref.rawValue)")
                        }
                    }
                    .padding(3)
                    .background(palette.track, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

                    Text("Auto adapts between Closed cover (single-pane) and Open unfolded (Duo split) postures.")
                        .font(HearthTypography.timestamp)
                        .foregroundStyle(palette.muted)
                }
                .padding(14)

                Divider().overlay(palette.line).padding(.leading, 14)

                HStack {
                    Text("Reading text size")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.ink)
                    Spacer()
                    Picker("Reading text size", selection: $store.settings.readingTextSize) {
                        ForEach(ReadingTextSize.allCases) { size in
                            Text(size.displayName).tag(size)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 170)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .hearthCard(cornerRadius: 16)
        }
    }

    private func layoutOptionLabel(for preference: HearthLayoutPreference) -> String {
        switch preference {
        case .auto: return "Auto"
        case .duo: return "iPhone Duo Split"
        case .compact: return "Compact"
        }
    }

    // MARK: - Mail

    private var mailSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption("MAIL")

            VStack(spacing: 0) {
                HStack {
                    Text("Default account")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.ink)
                    Spacer()
                    Picker("Default account", selection: $store.settings.defaultAccountId) {
                        ForEach(store.accounts) { account in
                            Text(account.name).tag(account.id)
                        }
                    }
                    .tint(palette.muted)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)

                Divider().overlay(palette.line).padding(.leading, 14)

                VStack(alignment: .leading, spacing: 6) {
                    Text("Swipe gestures")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.ink)
                    Picker("Swipe gestures", selection: $store.settings.swipeDirection) {
                        ForEach(SwipeDirectionSetting.allCases) { dir in
                            Text(dir.displayName).tag(dir)
                        }
                    }
                    .pickerStyle(.menu)
                    .tint(palette.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)

                Divider().overlay(palette.line).padding(.leading, 14)

                Toggle(isOn: $store.settings.automaticSorting) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("On-device AI sorting")
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.ink)
                        Text("Categorizes incoming mail locally. Cloud AI is off.")
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                    }
                }
                .tint(palette.archiveGreen)
                .padding(.horizontal, 14)
                .padding(.vertical, 11)

                Divider().overlay(palette.line).padding(.leading, 14)

                HStack {
                    Text("Notifications")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.ink)
                    Spacer()
                    Picker("Notifications", selection: $store.settings.notifications) {
                        ForEach(NotificationSetting.allCases) { opt in
                            Text(opt.displayName).tag(opt)
                        }
                    }
                    .tint(palette.muted)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
            .hearthCard(cornerRadius: 16)
        }
    }

    // MARK: - Calendar

    private var calendarSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption("CALENDAR")

            VStack(alignment: .leading, spacing: 8) {
                Text("Default view")
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.ink)

                HStack(spacing: 4) {
                    ForEach(CalendarViewMode.allCases) { mode in
                        let isSelected = store.settings.defaultCalendarMode == mode
                        Button {
                            withAnimation(.easeOut(duration: 0.16)) {
                                store.settings.defaultCalendarMode = mode
                                store.calendarMode = mode
                            }
                        } label: {
                            Text(mode.displayName)
                                .font(isSelected ? HearthTypography.controlBold : HearthTypography.control)
                                .foregroundStyle(palette.ink)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                                .background(
                                    isSelected ? palette.selected : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(3)
                .background(palette.track, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .padding(14)
            .hearthCard(cornerRadius: 16)
        }
    }

    // MARK: - Organization & Auto-Sweep

    private var organizationSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption("ORGANIZATION")

            VStack(spacing: 0) {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Auto-Sweep mode")
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.ink)
                        Text(store.sweepMode.displayName)
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                    }
                    Spacer()
                    Picker("Auto-Sweep mode", selection: $store.sweepMode) {
                        ForEach(SweepMode.allCases) { mode in
                            Text(mode.displayName).tag(mode)
                        }
                    }
                    .tint(palette.muted)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)

                Divider().overlay(palette.line).padding(.leading, 14)

                Button {
                    store.presentedSheet = .autoSweep
                } label: {
                    HStack {
                        Text("Configure Auto-Sweep rules")
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.ink)
                        Spacer()
                        let enabledCount = store.sweepRules.filter(\.isEnabled).count
                        Text("\(enabledCount) active")
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(palette.muted)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 13)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .hearthCard(cornerRadius: 16)
        }
    }

    // MARK: - Privacy & Local Transparency

    private var privacySection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption("PRIVACY & LOCAL STORAGE")

            VStack(spacing: 0) {
                NavigationLink {
                    WhatLeftMyIPhoneView()
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "eye")
                            .font(.system(size: 15))
                            .foregroundStyle(palette.archiveGreen)
                            .frame(width: 22)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("What Left My iPhone")
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.ink)
                            Text("Live local transparency log · \(store.networkLog.count) events")
                                .font(HearthTypography.timestamp)
                                .foregroundStyle(palette.muted)
                        }
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(palette.muted)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 13)
                }
                .buttonStyle(.plain)

                Divider().overlay(palette.line).padding(.leading, 48)

                HStack(spacing: 12) {
                    Image(systemName: "lock")
                        .font(.system(size: 15))
                        .foregroundStyle(palette.muted)
                        .frame(width: 22)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Local storage")
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.ink)
                        Text("Encrypted on device · \(store.drafts.count) drafts · \(store.sentDrafts.count) sent · \(store.scheduledDrafts.count) scheduled")
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                    }
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)

                Divider().overlay(palette.line).padding(.leading, 48)

                Button {
                    store.resetDemo()
                    dismiss()
                } label: {
                    HStack {
                        Text("Reset demo data")
                            .font(HearthTypography.control)
                            .foregroundStyle(palette.danger)
                        Spacer()
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 13)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .hearthCard(cornerRadius: 16)
        }
    }

    private func sectionCaption(_ title: String) -> some View {
        Text(title)
            .font(HearthTypography.caption)
            .foregroundStyle(palette.muted)
            .tracking(1.1)
            .padding(.leading, 4)
    }
}

/// "What Left My iPhone" local network transparency log.
public struct WhatLeftMyIPhoneView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette

    public init() {}

    public var body: some View {
        let externalEntries = store.networkLog.filter { !$0.stayedOnDevice }
        let localEntries = store.networkLog.filter(\.stayedOnDevice)

        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Hearth Mail has no Hearth servers and zero telemetry. Mail sync talks only to your configured provider; sorting, sweep, and writing suggestions run locally on this iPhone.")
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.muted)

                VStack(alignment: .leading, spacing: 8) {
                    Text("PROVIDER SYNC (DEMO)")
                        .font(HearthTypography.caption)
                        .foregroundStyle(palette.muted)
                        .tracking(1.0)
                        .padding(.leading, 4)

                    if externalEntries.isEmpty {
                        Text("No outbound network activity recorded.")
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.muted)
                            .padding(14)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .hearthCard(cornerRadius: 16)
                    } else {
                        logCard(externalEntries)
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    Text("STAYED ON THIS IPHONE")
                        .font(HearthTypography.caption)
                        .foregroundStyle(palette.muted)
                        .tracking(1.0)
                        .padding(.leading, 4)

                    logCard(localEntries)
                }
            }
            .padding(18)
        }
        .background(palette.paper.ignoresSafeArea())
        .navigationTitle("What Left My iPhone")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func logCard(_ entries: [NetworkActivityEntry]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(entries.enumerated()), id: \.element.id) { idx, entry in
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: entry.stayedOnDevice ? "iphone" : "arrow.up.arrow.down")
                        .font(.system(size: 14))
                        .foregroundStyle(entry.stayedOnDevice ? palette.archiveGreen : palette.muted)
                        .frame(width: 22)
                        .padding(.top, 2)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.service)
                            .font(HearthTypography.controlBold)
                            .foregroundStyle(palette.ink)
                        Text(entry.detail)
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                    }

                    Spacer()

                    Text(entry.timestampLabel)
                        .font(HearthTypography.timestamp)
                        .foregroundStyle(palette.muted)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)

                if idx < entries.count - 1 {
                    Divider().overlay(palette.line).padding(.leading, 46)
                }
            }
        }
        .hearthCard(cornerRadius: 16)
    }
}
