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
                            Text(CalendarDateFormatters.formatDetailDate(event.startDate, calendar: store.activeCalendar))
                                .font(HearthTypography.letterBody(large: false))
                                .foregroundStyle(palette.ink)

                            Text(event.timeDescription(in: store.activeCalendar))
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.muted)
                        }

                        if let meeting = event.resolvedMeetingLink {
                            MeetingJoinBar(
                                meeting: meeting,
                                accessibilityID: "detailJoinMeetingButton",
                                copyAccessibilityID: "detailCopyMeetingLinkButton"
                            )
                        }

                        VStack(spacing: 0) {
                            if let location = event.displayLocation, !location.isEmpty {
                                detailRow(title: "Location", value: location)
                            }
                            if let organizer = event.organizer, !organizer.isEmpty {
                                detailRow(title: "Organizer", value: organizer)
                            }
                            detailRow(title: "Reminder", value: event.reminderLabel)
                            if let relatedSubject = event.relatedEmailSubject, !relatedSubject.isEmpty {
                                relatedEmailRow(subject: relatedSubject)
                            }
                        }

                        EventActions(event: event) { dismiss() }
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
            .navigationTitle("Event")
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

    private func relatedEmailRow(subject: String) -> some View {
        let match = store.relatedThread(for: subject)
        return Group {
            if let match {
                Button {
                    HearthHaptics.tap()
                    if store.selectedAccountId != nil && store.selectedAccountId != match.accountId {
                        store.selectedAccountId = nil
                    }
                    if !store.selectedInboxFilter.matches(match) {
                        store.selectedInboxFilter = .all
                    }
                    store.openThread(match.id)
                    if store.activeTab != .split {
                        store.selectPrimaryTab(.inbox)
                    }
                    dismiss()
                } label: {
                    VStack(spacing: 0) {
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            Text("Related email")
                                .font(HearthTypography.control)
                                .foregroundStyle(palette.ink)
                            Spacer()
                            HStack(spacing: 4) {
                                Text(subject)
                                    .font(HearthTypography.body)
                                    .foregroundStyle(palette.ink)
                                    .multilineTextAlignment(.trailing)
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(palette.muted)
                            }
                        }
                        .padding(.vertical, 13)
                        .contentShape(Rectangle())

                        Rectangle()
                            .fill(palette.line)
                            .frame(height: 1)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("relatedEmailLink")
            } else {
                detailRow(title: "Related email", value: subject)
            }
        }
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

}
