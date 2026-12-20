import SwiftUI

/// Inline right-hand Event Inspector & Day Summary pane for the full Duo Calendar workspace.
/// Displays details and RSVP controls for `store.selectedEventId`, or a Day Summary for
/// `store.selectedDate` when no specific event is selected, plus a quick "New Event" CTA.
struct EventInspectorPane: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var selectedEvent: CalendarEvent? {
        guard let id = store.selectedEventId else { return nil }
        return store.event(byId: id)
    }

    private var dayEvents: [CalendarEvent] {
        store.events(on: store.selectedDate)
    }

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 18) {
                if let event = selectedEvent {
                    eventInspectorContent(for: event)
                } else {
                    daySummaryContent
                }

                Divider().overlay(palette.line)

                newEventCTA
            }
            .padding(.horizontal, 18)
            .padding(.top, 14)
            .padding(.bottom, metrics.hasStatusRail ? 24 : 112)
        }
        .animation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion), value: store.selectedEventId)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.clear)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("duoCalendarInspectorPane")
    }

    // MARK: - Selected Event Inspector

    private func eventInspectorContent(for event: CalendarEvent) -> some View {
        let colors = palette.eventColors(for: event.tone)

        return VStack(alignment: .leading, spacing: 16) {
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

                Spacer(minLength: 4)

                Button {
                    HearthHaptics.selection()
                    withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                        store.selectedEventId = nil
                    }
                } label: {
                    Text("Day summary")
                        .font(HearthTypography.tag)
                        .foregroundStyle(palette.muted)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .hearthGlass(.ultraThinMaterial, in: Capsule(), elevation: .none)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.95))
                .accessibilityIdentifier("inspectorShowDaySummaryButton")
            }

            Text(event.title)
                .font(HearthTypography.sectionHeading)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)

            VStack(alignment: .leading, spacing: 4) {
                Text(CalendarDateFormatters.formatDetailDate(event.startDate, calendar: store.activeCalendar))
                    .font(HearthTypography.control)
                    .foregroundStyle(palette.ink)

                Text(event.timeDescription(in: store.activeCalendar))
                    .font(HearthTypography.rowPreview)
                    .foregroundStyle(palette.muted)
            }

            if let meeting = event.resolvedMeetingLink {
                MeetingJoinBar(
                    meeting: meeting,
                    accessibilityID: "inspectorJoinMeetingButton",
                    copyAccessibilityID: "inspectorCopyMeetingLinkButton"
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

            EventActions(event: event, inline: true).id(event.id)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("inspectorEventDetail_\(event.id)")
    }

    // MARK: - Day Summary Fallback

    private var daySummaryContent: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("DAY SUMMARY")
                    .font(HearthTypography.caption)
                    .tracking(1.1)
                    .foregroundStyle(palette.muted)

                Text(CalendarDateFormatters.formatFullDayHeading(store.selectedDate, calendar: store.activeCalendar))
                    .font(HearthTypography.sectionHeading)
                    .foregroundStyle(palette.ink)

                Text(daySummarySubtitle)
                    .font(HearthTypography.rowPreview)
                    .foregroundStyle(palette.muted)
            }

            if dayEvents.isEmpty {
                Text("Select a day with events or add a new one below.")
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.muted)
                    .padding(.vertical, 8)
            } else {
                VStack(spacing: 8) {
                    ForEach(dayEvents) { event in
                        daySummaryRow(event)
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("inspectorDaySummary")
    }

    private var daySummarySubtitle: String {
        switch dayEvents.count {
        case 0: return "No events scheduled"
        case 1: return "1 event scheduled"
        default: return "\(dayEvents.count) events scheduled"
        }
    }

    private func daySummaryRow(_ event: CalendarEvent) -> some View {
        let colors = palette.eventColors(for: event.tone)
        let meeting = event.resolvedMeetingLink

        return HStack(spacing: 8) {
            Button {
                HearthHaptics.tap()
                withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                    store.selectedEventId = event.id
                }
            } label: {
                HStack(spacing: 10) {
                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .fill(colors.edge)
                        .frame(width: 3, height: 34)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(event.title)
                            .font(HearthTypography.control)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)

                        Text(summaryTimeText(for: event, compact: meeting != nil))
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 0)

                    if meeting == nil {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(palette.muted)
                    }
                }
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.985))
            .accessibilityIdentifier("inspectorSummaryEvent_\(event.id)")

            if let meeting {
                MeetingJoinPill(
                    meeting: meeting,
                    compact: true,
                    accessibilityID: "inspectorSummaryJoin_\(event.id)"
                )
                .fixedSize()
            }
        }
        .padding(.horizontal, 12)
        .hearthCard(cornerRadius: 14)
    }

    private func summaryTimeText(for event: CalendarEvent, compact: Bool) -> String {
        let cal = store.activeCalendar
        guard compact, !event.isAllDay, cal.isDate(event.startDate, inSameDayAs: event.lastDisplayedDay) else {
            return event.timeDescription(in: cal)
        }
        let startTime = CalendarDateFormatters.formatTimeShort(event.startDate, calendar: cal)
        let endTime = CalendarDateFormatters.formatTimeShort(event.endDate, calendar: cal)
        return "\(startTime) – \(endTime)"
    }

    // MARK: - Shared Inspector Controls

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
                } label: {
                    VStack(spacing: 0) {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text("Related email")
                                .font(HearthTypography.control)
                                .foregroundStyle(palette.ink)
                            Spacer(minLength: 8)
                            HStack(spacing: 4) {
                                Text(subject)
                                    .font(HearthTypography.rowPreview)
                                    .foregroundStyle(palette.ink)
                                    .multilineTextAlignment(.trailing)
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(palette.muted)
                            }
                        }
                        .padding(.vertical, 11)
                        .contentShape(Rectangle())

                        Rectangle()
                            .fill(palette.line)
                            .frame(height: 1)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("inspectorRelatedEmailLink")
            } else {
                detailRow(title: "Related email", value: subject)
            }
        }
    }

    private func detailRow(title: String, value: String) -> some View {
        VStack(spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(title)
                    .font(HearthTypography.control)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                Text(value)
                    .font(HearthTypography.rowPreview)
                    .foregroundStyle(palette.muted)
                    .multilineTextAlignment(.trailing)
            }
            .padding(.vertical, 11)

            Rectangle()
                .fill(palette.line)
                .frame(height: 1)
        }
    }

    private var newEventCTA: some View {
        Button {
            store.isActionMenuOpen = false
            store.presentedSheet = .newEvent(prefillTitle: nil, prefillDate: store.suggestedEventStart)
        } label: {
            Label("New Event", systemImage: "plus")
        }
        .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
        .accessibilityIdentifier("inspectorNewEventButton")
    }
}
