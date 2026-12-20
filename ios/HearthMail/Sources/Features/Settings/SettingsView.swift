import SwiftUI

/// Settings & Privacy view: Swipe direction, AI sorting, reading text size,
/// calendar defaults, Auto-Sweep defaults, Theme (System/Light/Dark),
/// and "What Left My iPhone" local transparency log.
public struct SettingsView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.dismiss) private var dismiss

    @State private var confirmReset = false
    @State private var showGuide = false
    @State private var reviewDownloaded = false
    @State private var confirmTargets: Set<PendingModelConsentTarget> = []
    @State private var confirmProfileID = UUID()

    public init() {}

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    AccountSettings()
                    VStack(alignment: .leading, spacing: 8) {
                        sectionCaption(store.connected ? "AI MODELS" : "PREVIEW AI MODELS")
                        ModelLinks()
                        let targets = store.unclassifiedTargetsForCurrentModel
                        if !targets.isEmpty {
                            let conversationCount = Set(targets.map(\.threadID)).count
                            Button("Sort downloaded mail (\(conversationCount))") {
                                confirmTargets = Set(targets)
                                confirmProfileID = store.profile(.decision).revision
                                reviewDownloaded = true
                            }
                            .font(.subheadline.weight(.medium))
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("sortDownloaded")
                            .confirmationDialog(
                                "Sort \(Set(confirmTargets.map(\.threadID)).count) conversations?",
                                isPresented: $reviewDownloaded,
                                titleVisibility: .visible
                            ) {
                                Button("Sort with \(store.profile(.decision).model)") {
                                    store.classifyDownloaded(confirmTargets, profileID: confirmProfileID)
                                }
                            } message: {
                                Text("Send each subject and up to 1,200 characters of message text to \(store.profile(.decision).host). Your provider may charge for these requests.")
                            }
                        }
                        if let issue = store.connection?.modelProblem {
                            Text(issue).font(.footnote).foregroundStyle(palette.danger)
                            Button("Retry sorting") { store.retryDecisions() }
                        }
                    }
                    appearanceSection
                    mailSection
                    calendarSection
                    organizationSection
                    privacySection
                    if !store.connected { demoSection }
                    else {
                        let info = Bundle.main.infoDictionary
                        let version = info?["CFBundleShortVersionString"] as? String ?? ""
                        let build = info?["CFBundleVersion"] as? String ?? ""
                        Text("Hearth Mail \(version) (\(build)) · Connected beta")
                            .font(.footnote)
                            .foregroundStyle(palette.muted)
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 18)
            }
            .background(palette.paper.ignoresSafeArea())
            .sheet(isPresented: $showGuide) {
                BetaGuide(buttonTitle: "Back to Settings") { showGuide = false }
            }
            .confirmationDialog("Reset sample mail and events?", isPresented: $confirmReset, titleVisibility: .visible) {
                Button("Reset demo", role: .destructive) { store.resetDemo() }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("This clears drafts, sent messages and activity, and restores the sample sweep rules. Your display and mail preferences stay the same.")
            }
            .navigationDestination(for: ModelRole.self) { ModelEditor(role: $0) }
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
                            .accessibilityAddTraits(isSelected ? .isSelected : [])
                        }
                    }
                    .padding(3)
                    .background(palette.track, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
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

    private var demoSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption("OFFLINE PREVIEW")
            VStack(spacing: 0) {
                Button { showGuide = true } label: {
                    Label("How to test the preview", systemImage: "questionmark.circle")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                }
                Divider()
                Button {
                    store.presentedSheet = nil
                    _ = store.simulateIncomingMail()
                } label: {
                    Label("Add sample mail", systemImage: "envelope.badge")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                }
                Divider()
                Button(role: .destructive) { confirmReset = true } label: {
                    Label("Reset sample data", systemImage: "arrow.counterclockwise")
                        .foregroundStyle(palette.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                }
            }
            .font(HearthTypography.body)
            .foregroundStyle(palette.ink)
            .hearthCard()
            let info = Bundle.main.infoDictionary
            let version = info?["CFBundleShortVersionString"] as? String ?? ""
            let build = info?["CFBundleVersion"] as? String ?? ""
            Text("Hearth Mail \(version) (\(build)) · Sample data only")
                .font(.footnote)
                .foregroundStyle(palette.muted)
        }
    }

    // MARK: - Mail

    private var mailSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption("MAIL")

            VStack(spacing: 0) {
                if !store.connected {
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

                }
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

                if !store.connected {
                    Divider().overlay(palette.line).padding(.leading, 14)

                    Toggle(isOn: $store.settings.automaticSorting) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Automatic sorting")
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.ink)
                            Text("Labels new sample mail using local rules.")
                                .font(HearthTypography.timestamp)
                                .foregroundStyle(palette.muted)
                        }
                    }
                    .tint(palette.archiveGreen)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)
                }
            }
            .hearthCard(cornerRadius: 16)
        }
    }

    // MARK: - Calendar

    private var calendarSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption("CALENDAR")
            if store.connected { CalendarSyncButton() }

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
                            Text(mode == .threeDays && layoutMode == .duo ? "5 Days" : mode.displayName)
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
                if !store.connected {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Auto-Sweep mode")
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.ink)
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

                }
                Button {
                    store.presentedSheet = .autoSweep
                } label: {
                    HStack {
                        Text(store.connected ? "Review sweep rules" : "Configure Auto-Sweep rules")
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
                            .foregroundStyle(palette.successInk)
                            .frame(width: 22)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("What Left My iPhone")
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.ink)
                            Text(store.connected ? "This session · \(store.networkLog.count) events" : "Demo activity · \(store.networkLog.count) events")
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
                        Text(store.connected ? "On this device" : "Temporary data")
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.ink)
                        Text(store.connected ? "Protected mail cache, drafts and calendar" : "This session · \(store.drafts.count) drafts · \(store.sentDrafts.count) sent · \(store.scheduledDrafts.count) scheduled")
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                    }
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)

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
                Text(store.connected
                    ? "Recent sync and model requests in this session. The log excludes mail content and credentials."
                    : "Sample sync entries are illustrative. Model tests use fictional text.")
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.muted)

                VStack(alignment: .leading, spacing: 8) {
                    Text(store.connected ? "MAIL, CALENDAR & MODEL REQUESTS" : "SAMPLE SYNC & MODEL TESTS")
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

                    if localEntries.isEmpty {
                        Text("No local actions logged yet.").foregroundStyle(palette.muted)
                    } else { logCard(localEntries) }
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
                        .foregroundStyle(entry.stayedOnDevice ? palette.successInk : palette.muted)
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
