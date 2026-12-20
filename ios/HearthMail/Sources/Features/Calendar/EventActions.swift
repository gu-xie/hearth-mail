import SwiftUI

extension CalendarEvent {
    var lastDisplayedDay: Date { isAllDay ? endDate.addingTimeInterval(-1) : endDate }

    var timeDescription: String {
        let calendar = SampleData.referenceCalendar
        let day = CalendarDateFormatters.fullDayHeading
        let time = CalendarDateFormatters.timeShort
        let single = calendar.isDate(startDate, inSameDayAs: lastDisplayedDay)
        if isAllDay { return single ? "All day" : "All day through \(day.string(from: lastDisplayedDay))" }
        if !single { return "\(time.string(from: startDate)) – \(day.string(from: endDate)) at \(time.string(from: endDate))" }
        return "\(time.string(from: startDate)) – \(time.string(from: endDate)) · \(durationMinutes) min"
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
            if let url = event.google?.meeting {
                Link(destination: url) { Label("Join Google Meet", systemImage: "video") }
                    .font(HearthTypography.controlBold)
            }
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
            }
            if saving { ProgressView().controlSize(.small) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(saving)
        .sheet(item: $editing) { snapshot in NewEventSheet(editing: snapshot) }
        .confirmationDialog("Delete from Google Calendar?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button(event.google?.recurring == true ? "Delete this occurrence" : "Delete event", role: .destructive) {
                if let pendingEvent { submit(.delete(pendingEvent), deleting: true) }
            }
        } message: {
            Text("“\(event.title)” will be removed on all your devices.")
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
