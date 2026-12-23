import SwiftUI

/// The same consent and selection sheet is reachable during setup, from
/// Settings, and from the calendar header without occupying a permanent row.
struct CalendarSyncButton: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @State private var showing = false
    var compact = false
    var iconOnly = false

    var body: some View {
        Button {
            HearthHaptics.tap()
            showing = true
        } label: {
            if compact {
                if !iconOnly && store.calendarLink == nil && store.calendarProblem == nil && !store.calendarBusy &&
                    store.calendarEvents.isEmpty && store.activeCalendar.isDate(store.selectedDate, inSameDayAs: store.today) {
                    HStack(spacing: 5) {
                        icon
                        Text("Connect").font(.subheadline.weight(.medium)).lineLimit(1)
                    }
                    .frame(minHeight: 44).contentShape(Rectangle())
                } else {
                    icon.frame(width: 44, height: 44).contentShape(Rectangle())
                }
            } else {
                HStack(spacing: 12) {
                    icon.frame(width: 26)
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Google Calendar").font(.body.weight(.medium))
                        Text(subtitle).font(.subheadline).foregroundStyle(palette.muted)
                    }
                    Spacer(minLength: 6)
                    Image(systemName: "chevron.right").font(.footnote).foregroundStyle(palette.muted)
                }
                .padding(14)
                .hearthCard(cornerRadius: 16)
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .foregroundStyle(palette.ink)
        .accessibilityLabel("Google Calendar")
        .accessibilityValue(subtitle)
        .accessibilityIdentifier("googleCalendarSettings")
        .sheet(isPresented: $showing) {
            CalendarSyncSheet()
                .hearthSheetChrome(store: store)
        }
    }

    @ViewBuilder private var icon: some View {
        if store.calendarBusy {
            ProgressView().controlSize(.small)
        } else if store.calendarProblem != nil {
            Image(systemName: "exclamationmark.triangle").foregroundStyle(palette.danger)
        } else {
            Image(systemName: store.calendarLink == nil ? "calendar.badge.plus" : "calendar.badge.checkmark")
                .font(compact ? .body : .title3)
        }
    }

    private var subtitle: String {
        if let failed = store.calendarLink?.failedSourceIDs, !failed.isEmpty {
            return "Some calendars couldn’t refresh"
        }
        if store.calendarProblem != nil { return "Sync needs attention" }
        guard let link = store.calendarLink else { return "Connects automatically with Gmail" }
        if link.selectedIDs.isEmpty { return "Choose calendars to sync" }
        return "\(link.selectedIDs.count) selected · Updated \(link.lastSync.formatted(date: .omitted, time: .shortened))"
    }
}

struct CalendarSyncSheet: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var selected: Set<String>?
    @State private var confirmOff = false
    @State private var syncing = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if !store.connections.isEmpty {
                        Label(
                            store.connections.map(\.account.email).joined(separator: ", "),
                            systemImage: "person.crop.circle"
                        )
                        .font(.subheadline).lineLimit(2).truncationMode(.middle)
                    }
                    if let problem = store.calendarProblem {
                        let failedNames = store.calendarLink?.sources
                            .filter { store.calendarLink?.failedSourceIDs?.contains($0.id) == true }
                            .map(\.name) ?? []
                        let message = failedNames.isEmpty
                            ? problem.localizedDescription
                            : "Couldn’t refresh \(failedNames.joined(separator: ", ")). Showing saved events for it. \(problem.localizedDescription)"
                        Label(message, systemImage: "exclamationmark.triangle")
                            .font(.subheadline).foregroundStyle(palette.danger)
                    }
                    if let link = store.calendarLink {
                        sources(link)
                    } else {
                        introduction
                    }
                }
                .frame(maxWidth: 490, alignment: .leading)
                .padding(20)
                .frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
            .background(palette.paper.ignoresSafeArea())
            .foregroundStyle(palette.ink)
            .navigationTitle("Google Calendar")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.disabled(store.anyCalendarAuthorizing)
                }
            }
            .confirmationDialog("Turn off Google Calendar?", isPresented: $confirmOff, titleVisibility: .visible) {
                Button("Turn off and clear cache", role: .destructive) {
                    selected = nil
                    store.turnOffCalendar()
                }
            } message: {
                Text("Google events will be removed from this device. Google keeps the originals. Gmail and local events stay here. Manage Google permissions in your Google Account.")
            }
        }
        .interactiveDismissDisabled(store.anyCalendarAuthorizing)
        .tint(palette.ink)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }

    private var introduction: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("See your Google calendars.").font(HearthTypography.sheetTitle).tracking(-0.4)
            Text("Allow Hearth Mail to read your calendar list and display, create, update, or delete events on calendars you have permission to edit.")
            Label("See events in Agenda, Timeline and multi-day views.", systemImage: "calendar")
            Label("Save events and respond to invitations when you choose.", systemImage: "checkmark.circle")
            Label("Calendar data is stored locally on your device. Hearth Mail does not sell your Google user data.", systemImage: "lock")
            Text("Hearth Mail's use and transfer of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements.")
                .font(.footnote).foregroundStyle(palette.muted)
            Link("Privacy Policy", destination: GoogleSignInDisclosureCard.privacyPolicyURL)
                .font(.footnote.weight(.medium)).foregroundStyle(palette.ink).underline()
            syncButton("Connect Google Calendar", requestAccess: true)
            Text("Optional. You can use Gmail without connecting Calendar.")
                .font(.footnote).foregroundStyle(palette.muted)
        }
    }

    private func sources(_ link: CalendarLink) -> some View {
        let selection = selected ?? link.selectedIDs
        let changes = selection != link.selectedIDs
        let problem = store.calendarProblem
        let reconnect = problem == .calendarPermission || problem == .calendarForbidden
        return VStack(alignment: .leading, spacing: 16) {
            Text("Calendars to sync").font(HearthTypography.sectionHeading)
            VStack(alignment: .leading, spacing: 0) {
                if link.sources.isEmpty {
                    Text("No readable calendars found.").foregroundStyle(palette.muted).padding()
                }
                ForEach(link.sources) { source in
                    if source.id != link.sources.first?.id { Divider() }
                    Button {
                        var ids = selection
                        if !ids.insert(source.id).inserted { ids.remove(source.id) }
                        selected = ids
                    } label: {
                        HStack(spacing: 12) {
                            Circle().fill(palette.eventColors(for: source.tone).edge).frame(width: 10, height: 10)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(source.name).font(.body.weight(.medium)).lineLimit(2)
                                let didFail = link.failedSourceIDs?.contains(source.id) == true
                                Text((source.primary ? "Primary · " : "") + (source.writable ? "Can edit" : "Read only") + (didFail ? " · Couldn’t refresh" : ""))
                                    .font(.caption).foregroundStyle(didFail ? palette.danger : palette.muted)
                            }
                            Spacer()
                            Image(systemName: selection.contains(source.id) ? "checkmark.circle.fill" : "circle")
                                .font(.title3).foregroundStyle(selection.contains(source.id) ? palette.successInk : palette.muted)
                        }
                        .padding(.vertical, 14).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(store.calendarBusy)
                    .accessibilityAddTraits(selection.contains(source.id) ? .isSelected : [])
                }
            }
            .padding(.horizontal, 14)
            .hearthCard(cornerRadius: 16)

            Text("Updated \(link.lastSync.formatted(date: .abbreviated, time: .shortened)). Hearth loads 30 days before and 90 days after the date you’re viewing. Browse other weeks to load more.")
                .font(.footnote).foregroundStyle(palette.muted)
            syncButton(changes ? "Apply selection" : (reconnect ? "Check Google access" : "Sync now"),
                       requestAccess: reconnect, selection: changes ? selection : nil)
            Button("Turn off Calendar sync", role: .destructive) { confirmOff = true }
                .frame(maxWidth: .infinity, minHeight: 44)
                .foregroundStyle(palette.danger)
                .disabled(store.anyCalendarAuthorizing || store.anyCalendarWriting)
        }
    }

    private func syncButton(_ label: String, requestAccess: Bool, selection: Set<String>? = nil) -> some View {
        Button(store.calendarBusy || syncing ? "Syncing…" : label) {
            syncing = true
            store.refreshCalendar(requestAccess: requestAccess, selecting: selection)
            Task {
                await store.calendarWorker?.value
                syncing = false
                if store.calendarProblem == nil { selected = nil }
            }
        }
        .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
        .disabled(store.calendarBusy || store.signingIn || syncing)
        .accessibilityIdentifier("syncGoogleCalendar")
    }
}
