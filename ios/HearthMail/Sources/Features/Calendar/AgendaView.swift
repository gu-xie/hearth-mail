import SwiftUI

/// Single-day editorial Agenda list showing events for `store.selectedDate`
/// with consistent per-event tone accent bars and generous bottom scroll padding.
public struct AgendaView: View {
    public let isSplitPartner: Bool

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics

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

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(CalendarDateFormatters.fullDayHeading.string(from: store.selectedDate))
                .font(isSplitPartner ? Font.system(size: 19, weight: .regular, design: .serif) : HearthTypography.sectionHeading)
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
                                if usesInlineInspector {
                                    withAnimation(.easeOut(duration: 0.16)) {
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
                .padding(.bottom, metrics.hasTrailingCoverCutout ? 24 : 112)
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
    let isSelected: Bool
    let compactLayout: Bool
    let onTap: () -> Void

    @Environment(\.hearthPalette) private var palette

    var body: some View {
        let colors = palette.eventColors(for: event.tone)

        Button(action: onTap) {
            VStack(spacing: 0) {
                Rectangle()
                    .fill(palette.line)
                    .frame(height: 1)

                HStack(alignment: .center, spacing: compactLayout ? 9 : 12) {
                    Text(event.isAllDay ? "All day" : CalendarDateFormatters.timeShort.string(from: event.startDate))
                        .font(.system(size: compactLayout ? 12 : 13, weight: .regular))
                        .foregroundStyle(palette.muted)
                        .frame(width: compactLayout ? 58 : 66, alignment: .leading)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)

                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .fill(colors.edge)
                        .frame(width: 3)
                        .frame(minHeight: 38)

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(event.title)
                                .font(.system(size: compactLayout ? 15 : 16, weight: .medium))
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
                .padding(.horizontal, isSelected ? 8 : 0)
                .padding(.vertical, compactLayout ? 13 : 16)
                .background(
                    isSelected ? palette.selected : Color.clear,
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("agendaEvent_\(event.id)")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var subtitleText: String {
        if event.google != nil {
            return [event.isAllDay ? nil : "\(event.durationMinutes) min", event.calendarName, event.location]
                .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        }
        if let location = event.location, !location.isEmpty {
            return "\(event.durationMinutes) min · \(location)"
        }
        return "\(event.durationMinutes) min"
    }
}
