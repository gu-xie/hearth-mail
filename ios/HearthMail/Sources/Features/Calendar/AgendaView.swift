import SwiftUI

/// Single-day editorial Agenda list showing events for `store.selectedDate`
/// with consistent per-event tone accent bars, elevated Duo selection card,
/// and generous bottom scroll padding.
public struct AgendaView: View {
    public let isSplitPartner: Bool

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let scrollSpace = "calendarAgendaScroll"

    public init(isSplitPartner: Bool = false) {
        self.isSplitPartner = isSplitPartner
    }

    private var usesInlineInspector: Bool {
        layoutMode == .duo && !isSplitPartner
    }

    private var horizontalInset: CGFloat {
        (isSplitPartner || metrics.isNarrowCover) ? 12 : 17
    }

    private var dayEvents: [CalendarEvent] {
        store.events(on: store.selectedDate)
    }

    private var isDateOutsideSyncedWindow: Bool {
        guard store.connected, let link = store.calendarLink else { return false }
        return !link.window.contains(store.selectedDate)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(CalendarDateFormatters.formatFullDayHeading(store.selectedDate, calendar: store.activeCalendar))
                .font(isSplitPartner ? Font.system(size: 18, weight: .semibold, design: .default) : HearthTypography.sectionHeading)
                .tracking(-0.3)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .padding(.horizontal, horizontalInset)
                .padding(.top, 8)
                .padding(.bottom, 10)

            ScrollView(.vertical, showsIndicators: false) {
                CalendarScrollTracker(coordinateSpaceName: scrollSpace) {
                    store.reportScrollActivity()
                }

                LazyVStack(spacing: 0) {
                    if dayEvents.isEmpty {
                        emptyState
                    } else {
                        ForEach(dayEvents) { event in
                            let isSelected = usesInlineInspector && store.selectedEventId == event.id
                            AgendaEventRow(
                                event: event,
                                isSelected: isSelected,
                                compactLayout: isSplitPartner || metrics.isNarrowCover
                            ) {
                                HearthHaptics.tap()
                                if usesInlineInspector {
                                    withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                                        store.selectedEventId = event.id
                                    }
                                } else {
                                    store.presentedSheet = .eventDetail(eventId: event.id)
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, horizontalInset)
                .padding(.bottom, metrics.hasStatusRail ? 24 : 112)
            }
            .coordinateSpace(name: scrollSpace)
        }
        .background(Color.clear)
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 10) {
            Divider().overlay(palette.hairline)
            if isDateOutsideSyncedWindow {
                if store.calendarBusy {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Loading schedule for this date…")
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.muted)
                    }
                    .padding(.top, 20)
                } else {
                    Text("This date hasn’t synced from Google Calendar yet.")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.muted)
                        .padding(.top, 20)
                    Button("Load schedule") {
                        HearthHaptics.tap()
                        store.refreshCalendar()
                    }
                    .buttonStyle(HearthChipButtonStyle(isSelected: false, palette: palette))
                    .accessibilityIdentifier("loadUnsyncedDate")
                }
            } else {
                Text("No events scheduled.")
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.muted)
                    .padding(.top, 20)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct AgendaEventRow: View {
    let event: CalendarEvent
    let isSelected: Bool
    let compactLayout: Bool
    let onTap: () -> Void

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        let colors = palette.eventColors(for: event.tone)
        let meeting = event.resolvedMeetingLink

        VStack(spacing: 0) {
            if !isSelected {
                Rectangle()
                    .fill(palette.hairline)
                    .frame(height: 1 / displayScale)
            }

            HStack(alignment: .center, spacing: compactLayout ? 8 : 8) {
                Button(action: onTap) {
                    HStack(alignment: .center, spacing: compactLayout ? 8 : 10) {
                        Text(event.isAllDay ? "All day" : CalendarDateFormatters.formatTimeShort(event.startDate, calendar: store.activeCalendar))
                            .font(.system(size: compactLayout ? 12 : 13, weight: .regular))
                            .foregroundStyle(palette.muted)
                            .frame(width: compactLayout ? 55 : 60, alignment: .leading)
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)

                        Capsule()
                            .fill(colors.edge)
                            .frame(width: 3.5)
                            .frame(minHeight: 38)

                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(event.title)
                                    .font(.system(size: compactLayout ? 15 : 16, weight: .medium))
                                    .foregroundStyle(palette.ink)
                                    .multilineTextAlignment(.leading)
                                    .layoutPriority(1)

                                if event.invitationStatus != .none {
                                    Text(event.invitationStatus.displayName)
                                        .font(HearthTypography.tag)
                                        .foregroundStyle(
                                            event.invitationStatus == .pending ? palette.replyText : palette.muted
                                        )
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(
                                            event.invitationStatus == .pending ? palette.replyBackground : palette.chip,
                                            in: Capsule()
                                        )
                                        .fixedSize()
                                }
                            }

                            Text(subtitleText)
                                .font(HearthTypography.timestamp)
                                .foregroundStyle(palette.muted)
                                .lineLimit(1)
                        }

                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, compactLayout ? 13 : 16)
                    .contentShape(Rectangle())
                }
                .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.985))
                .accessibilityIdentifier("agendaEvent_\(event.id)")
                .accessibilityAddTraits(isSelected ? .isSelected : [])

                if let meeting {
                    MeetingJoinPill(
                        meeting: meeting,
                        compact: compactLayout,
                        accessibilityID: "agendaJoin_\(event.id)"
                    )
                    .fixedSize()
                }
            }
            .padding(.horizontal, isSelected ? 10 : 0)
            .background {
                if isSelected {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(palette.selected)
                        .overlay {
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(
                                    palette.isHighContrast ? palette.ink : palette.specularTop,
                                    lineWidth: palette.isHighContrast ? 1.25 : 0.75
                                )
                        }
                        .hearthElevation(.resting)
                }
            }
        }
    }

    private var subtitleText: String {
        let duration = event.isAllDay ? nil : "\(event.durationMinutes) min"
        let cleanedLocation = event.displayLocation
        if event.google != nil {
            let parts = [duration, event.calendarName, cleanedLocation]
                .compactMap { $0 }.filter { !$0.isEmpty }
            return parts.isEmpty ? "All day" : parts.joined(separator: " · ")
        }
        let parts = [duration, event.isAllDay ? event.calendarName : nil, cleanedLocation]
            .compactMap { $0 }.filter { !$0.isEmpty }
        return parts.isEmpty ? "All day" : parts.joined(separator: " · ")
    }
}
