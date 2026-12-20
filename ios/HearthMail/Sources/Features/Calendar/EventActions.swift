import SwiftUI
import UIKit

extension CalendarEvent {
    var lastDisplayedDay: Date { isAllDay ? endDate.addingTimeInterval(-1) : endDate }

    var timeDescription: String {
        timeDescription(in: .autoupdatingCurrent)
    }

    func timeDescription(in calendar: Calendar) -> String {
        let single = calendar.isDate(startDate, inSameDayAs: lastDisplayedDay)
        if isAllDay {
            return single
                ? "All day"
                : "All day through \(CalendarDateFormatters.formatFullDayHeading(lastDisplayedDay, calendar: calendar))"
        }
        let startTime = CalendarDateFormatters.formatTimeShort(startDate, calendar: calendar)
        let endTime = CalendarDateFormatters.formatTimeShort(endDate, calendar: calendar)
        if !single {
            let endDay = CalendarDateFormatters.formatFullDayHeading(endDate, calendar: calendar)
            return "\(startTime) – \(endDay) at \(endTime)"
        }
        return "\(startTime) – \(endTime) · \(durationMinutes) min"
    }
}

extension HearthAppStore {
    func relatedThread(for subject: String) -> MailThread? {
        let trimmed = subject.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let exact = threads.first(where: { $0.subject.caseInsensitiveCompare(trimmed) == .orderedSame }) {
            return exact
        }
        return threads.first { $0.subject.localizedCaseInsensitiveContains(trimmed) }
    }
}

/// Prominent one-click Join CTA + Copy Link button for EventDetailSheet and Duo EventInspectorPane.
struct MeetingJoinBar: View {
    let meeting: MeetingLink
    let accessibilityID: String
    let copyAccessibilityID: String

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.openURL) private var openURL

    var body: some View {
        HStack(spacing: 10) {
            Button {
                HearthHaptics.commit()
                openURL(meeting.url)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: meeting.provider.systemImage)
                        .font(.system(size: 14, weight: .semibold))
                    Text(meeting.provider.joinButtonTitle)
                        .lineLimit(1)
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 11, weight: .bold))
                        .opacity(0.72)
                }
            }
            .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
            .accessibilityLabel(meeting.provider.accessibilityJoinLabel)
            .accessibilityIdentifier(accessibilityID)

            Button {
                HearthHaptics.selection()
                UIPasteboard.general.url = meeting.url
                store.showToast(
                    "\(meeting.provider.displayName) link copied",
                    actionLabel: nil,
                    duration: 2.5,
                    confirmationIcon: "doc.on.doc"
                )
            } label: {
                Image(systemName: "doc.on.doc")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .frame(width: 44, height: 44)
                    .hearthGlass(.thinMaterial, in: Circle(), elevation: .resting)
            }
            .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.92))
            .accessibilityLabel("Copy \(meeting.provider.displayName) link")
            .accessibilityIdentifier(copyAccessibilityID)
        }
    }
}

/// Compact Warm Glass one-click Join pill for Agenda rows and Duo Day Summary cards.
struct MeetingJoinPill: View {
    let meeting: MeetingLink
    var compact: Bool = false
    let accessibilityID: String

    @Environment(\.hearthPalette) private var palette
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button {
            HearthHaptics.tap()
            openURL(meeting.url)
        } label: {
            HStack(spacing: 5) {
                Image(systemName: meeting.provider.systemImage)
                    .font(.system(size: compact ? 10 : 10.5, weight: .semibold))
                Text(compact ? meeting.provider.compactJoinTitle : meeting.provider.joinButtonTitle)
                    .font(.system(size: 12, weight: .semibold))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .foregroundStyle(palette.ink)
            .padding(.horizontal, compact ? 9 : 10)
            .padding(.vertical, compact ? 6 : 7)
            .hearthGlass(.thinMaterial, in: Capsule(), elevation: .resting)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.94))
        .accessibilityLabel(meeting.provider.accessibilityJoinLabel)
        .accessibilityIdentifier(accessibilityID)
    }
}

/// The full-screen sheet and Duo inspector share all mutation safeguards.
struct EventActions: View {
    let event: CalendarEvent
    var inline = false
    var onDeleted: () -> Void = {}
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @State private var editing: CalendarEvent?
    @State private var pendingEvent: CalendarEvent?
    @State private var confirmDelete = false
    @State private var pendingResponse: EventInvitationStatus?
    @State private var problem: String?
    @State private var saving = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let problem { Text(problem).font(.footnote).foregroundStyle(palette.danger) }
            if event.invitationStatus != .none && (event.google == nil || event.google?.responseEmail != nil) {
                responses
            }
            if let ref = event.google {
                if ref.editable {
                    HStack(spacing: 12) {
                        Button("Edit event") { editing = event }
                            .buttonStyle(HearthChipButtonStyle(isSelected: false, palette: palette))
                        Spacer()
                        Button(role: .destructive) { pendingEvent = event; confirmDelete = true } label: {
                            Image(systemName: "trash").frame(width: 44, height: 44)
                        }
                        .foregroundStyle(palette.danger)
                        .accessibilityLabel("Delete event")
                    }
                    if ref.recurring {
                        Text("Only this occurrence will change.").font(.footnote).foregroundStyle(palette.muted)
                    }
                } else if ref.responseEmail == nil {
                    Text("View only in Hearth").font(.footnote).foregroundStyle(palette.muted)
                }
            } else {
                HStack(spacing: 12) {
                    Button("Edit event") {
                        HearthHaptics.tap()
                        editing = event
                    }
                    .buttonStyle(HearthChipButtonStyle(isSelected: false, palette: palette))
                    .accessibilityIdentifier("editLocalEventButton")
                    Spacer()
                    Button(role: .destructive) {
                        HearthHaptics.tap()
                        pendingEvent = event
                        confirmDelete = true
                    } label: {
                        Image(systemName: "trash").frame(width: 44, height: 44)
                    }
                    .foregroundStyle(palette.danger)
                    .accessibilityLabel("Delete event")
                    .accessibilityIdentifier("deleteLocalEventButton")
                }
            }
            if saving { ProgressView().controlSize(.small) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(saving)
        .sheet(item: $editing) { snapshot in
            NewEventSheet(editing: snapshot)
                .hearthSheetChrome(store: store)
        }
        .confirmationDialog(
            event.google != nil ? "Delete from Google Calendar?" : "Delete this event?",
            isPresented: $confirmDelete,
            titleVisibility: .visible
        ) {
            Button(event.google?.recurring == true ? "Delete this occurrence" : "Delete event", role: .destructive) {
                if let pendingEvent {
                    if pendingEvent.google != nil {
                        submit(.delete(pendingEvent), deleting: true)
                    } else {
                        HearthHaptics.commit()
                        store.deleteLocalEvent(id: pendingEvent.id)
                        onDeleted()
                    }
                }
            }
        } message: {
            Text(
                event.google != nil
                    ? "“\(event.title)” will be removed on all your devices."
                    : "“\(event.title)” will be removed from this device."
            )
        }
        .alert("Send your response?", isPresented: Binding(get: { pendingResponse != nil },
                    set: { if !$0 { pendingResponse = nil } }), presenting: pendingResponse) { response in
            Button("Cancel", role: .cancel) {}
            Button("Send response") { if let pendingEvent { submit(.respond(pendingEvent, response)) } }
        } message: { response in
            Text("Google Calendar will share “\(response.displayName)” with the organizer of “\(event.title)”.")
        }
    }

    private var responses: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("YOUR RESPONSE").font(HearthTypography.caption).tracking(1.1).foregroundStyle(palette.muted)
            HStack(spacing: inline ? 8 : 10) {
                responseButton("Accept", .accepted)
                responseButton("Maybe", .maybe)
                responseButton("Decline", .declined)
            }
        }
    }

    private func responseButton(_ title: String, _ status: EventInvitationStatus) -> some View {
        Button(title) {
            if event.google != nil { pendingEvent = event; pendingResponse = status }
            else {
                withAnimation(.easeOut(duration: 0.16)) {
                    store.updateInvitation(eventId: event.id, status: status)
                }
            }
        }
        .buttonStyle(HearthChipButtonStyle(isSelected: status == event.invitationStatus, palette: palette))
        .accessibilityIdentifier((inline ? "inspectorResponse_" : "invitationResponse_") + status.rawValue)
    }

    private func submit(_ change: CalendarEdit, deleting: Bool = false) {
        guard !saving, let ref = event.google else { return }
        saving = true
        Task {
            problem = await store.applyCalendarEdit(change, sourceID: ref.sourceID)
            saving = false
            if deleting && problem == nil { onDeleted() }
        }
    }
}
