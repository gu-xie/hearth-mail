import SwiftUI

/// Bottom sheet for inspecting a calendar event and responding to invitations (Accept / Maybe / Decline).
public struct EventDetailSheet: View {
    public let eventId: String

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    public init(eventId: String) {
        self.eventId = eventId
    }

    private var event: CalendarEvent? {
        store.event(byId: eventId)
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                if let event {
                    let colors = palette.eventColors(for: event.tone)

                    VStack(alignment: .leading, spacing: 18) {
                        HStack(spacing: 8) {
                            Circle()
                                .fill(colors.edge)
                                .frame(width: 9, height: 9)
                            HearthTagView(event.calendarName)
                            if event.invitationStatus != .none {
                                HearthTagView(
                                    event.invitationStatus.displayName,
                                    isNeedsReply: event.invitationStatus == .pending
                                )
                            }
                        }

                        Text(event.title)
                            .font(HearthTypography.sheetTitle)
                            .foregroundStyle(palette.ink)

                        VStack(alignment: .leading, spacing: 4) {
                            Text(CalendarDateFormatters.detailDate.string(from: event.startDate))
                                .font(HearthTypography.letterBody(large: false))
                                .foregroundStyle(palette.ink)

                            Text(
                                "\(CalendarDateFormatters.timeShort.string(from: event.startDate)) – \(CalendarDateFormatters.timeShort.string(from: event.endDate)) · \(event.durationMinutes) min"
                            )
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.muted)
                        }

                        VStack(spacing: 0) {
                            if let location = event.location, !location.isEmpty {
                                detailRow(title: "Location", value: location)
                            }
                            if let organizer = event.organizer, !organizer.isEmpty {
                                detailRow(title: "Organizer", value: organizer)
                            }
                            detailRow(title: "Reminder", value: event.reminderLabel)
                            if let relatedSubject = event.relatedEmailSubject, !relatedSubject.isEmpty {
                                detailRow(title: "Related email", value: relatedSubject)
                            }
                        }

                        if event.invitationStatus != .none {
                            invitationControls(for: event)
                        }
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 16)
                } else {
                    Text("Event no longer available.")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.muted)
                        .padding(24)
                }
            }
            .background(palette.paper)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close") {
                        dismiss()
                    }
                    .font(HearthTypography.controlBold)
                    .foregroundStyle(palette.ink)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func detailRow(title: String, value: String) -> some View {
        VStack(spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(title)
                    .font(HearthTypography.control)
                    .foregroundStyle(palette.ink)
                Spacer()
                Text(value)
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.muted)
                    .multilineTextAlignment(.trailing)
            }
            .padding(.vertical, 13)

            Rectangle()
                .fill(palette.line)
                .frame(height: 1)
        }
    }

    private func invitationControls(for event: CalendarEvent) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("YOUR RESPONSE")
                .font(HearthTypography.caption)
                .tracking(1.1)
                .foregroundStyle(palette.muted)

            HStack(spacing: 10) {
                responseButton("Accept", status: .accepted, current: event.invitationStatus, eventId: event.id)
                responseButton("Maybe", status: .maybe, current: event.invitationStatus, eventId: event.id)
                responseButton("Decline", status: .declined, current: event.invitationStatus, eventId: event.id)
            }
        }
        .padding(.top, 4)
    }

    private func responseButton(
        _ title: String,
        status: EventInvitationStatus,
        current: EventInvitationStatus,
        eventId: String
    ) -> some View {
        Button(title) {
            withAnimation(.easeOut(duration: 0.16)) {
                store.updateInvitation(eventId: eventId, status: status)
            }
        }
        .buttonStyle(HearthChipButtonStyle(isSelected: current == status, palette: palette))
        .accessibilityIdentifier("invitationResponse_\(status.rawValue)")
    }
}
