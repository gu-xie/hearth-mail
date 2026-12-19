import SwiftUI

/// Single-day editorial Agenda list showing events for `store.selectedDate`
/// with consistent per-event tone accent bars and generous bottom scroll padding.
public struct AgendaView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette

    private let scrollSpace = "calendarAgendaScroll"

    public init() {}

    private var dayEvents: [CalendarEvent] {
        store.events(on: store.selectedDate)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(CalendarDateFormatters.fullDayHeading.string(from: store.selectedDate))
                .font(HearthTypography.sectionHeading)
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 17)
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
                            AgendaEventRow(event: event) {
                                store.presentedSheet = .eventDetail(eventId: event.id)
                            }
                        }
                    }
                }
                .padding(.horizontal, 17)
                .padding(.bottom, 112)
            }
            .coordinateSpace(name: scrollSpace)
        }
        .background(palette.paper)
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 6) {
            Divider().overlay(palette.line)
            Text("No events scheduled.")
                .font(HearthTypography.body)
                .foregroundStyle(palette.muted)
                .padding(.top, 20)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct AgendaEventRow: View {
    let event: CalendarEvent
    let onTap: () -> Void

    @Environment(\.hearthPalette) private var palette

    var body: some View {
        let colors = palette.eventColors(for: event.tone)

        Button(action: onTap) {
            VStack(spacing: 0) {
                Rectangle()
                    .fill(palette.line)
                    .frame(height: 1)

                HStack(alignment: .center, spacing: 12) {
                    Text(CalendarDateFormatters.timeShort.string(from: event.startDate))
                        .font(.system(size: 13, weight: .regular))
                        .foregroundStyle(palette.muted)
                        .frame(width: 66, alignment: .leading)

                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .fill(colors.edge)
                        .frame(width: 3)
                        .frame(minHeight: 38)

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(event.title)
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(palette.ink)
                                .multilineTextAlignment(.leading)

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
                            }
                        }

                        Text(subtitleText)
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 0)
                }
                .padding(.vertical, 16)
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("agendaEvent_\(event.id)")
    }

    private var subtitleText: String {
        if let location = event.location, !location.isEmpty {
            return "\(event.durationMinutes) min · \(location)"
        }
        return "\(event.durationMinutes) min"
    }
}
