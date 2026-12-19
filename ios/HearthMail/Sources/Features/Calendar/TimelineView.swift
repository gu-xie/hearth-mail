import SwiftUI

/// Single-day proportional hourly timeline for `store.selectedDate`
/// with consistent per-event tone colors, generous bottom scroll padding, and scroll activity reporting.
public struct TimelineView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette

    private let scrollSpace = "calendarTimelineScroll"
    private let hourHeight: CGFloat = 68
    private let gutterWidth: CGFloat = 42
    private let topPadding: CGFloat = 12

    public init() {}

    private var dayEvents: [CalendarEvent] {
        store.events(on: store.selectedDate)
    }

    public var body: some View {
        let bounds = CalendarDateFormatters.hourBounds(for: dayEvents)
        let totalHours = bounds.endHour - bounds.startHour
        let totalHeight = CGFloat(totalHours) * hourHeight + topPadding + 24

        VStack(alignment: .leading, spacing: 0) {
            Text(CalendarDateFormatters.fullDayHeading.string(from: store.selectedDate))
                .font(HearthTypography.sectionHeading)
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 17)
                .padding(.top, 8)
                .padding(.bottom, 6)

            ScrollView(.vertical, showsIndicators: false) {
                CalendarScrollTracker(coordinateSpaceName: scrollSpace) {
                    store.reportScrollActivity()
                }

                ZStack(alignment: .topLeading) {
                    // Hourly grid lines & labels
                    ForEach(0...totalHours, id: \.self) { offset in
                        let hour = bounds.startHour + offset
                        let y = topPadding + CGFloat(offset) * hourHeight

                        HStack(alignment: .center, spacing: 6) {
                            Text(CalendarDateFormatters.compactHourLabel(hour))
                                .font(HearthTypography.hourLabel)
                                .foregroundStyle(palette.muted)
                                .frame(width: gutterWidth - 6, alignment: .trailing)

                            Rectangle()
                                .fill(palette.line)
                                .frame(height: 1)
                        }
                        .offset(y: y - 6)
                    }

                    // Event column
                    GeometryReader { proxy in
                        let columnWidth = max(0, proxy.size.width - gutterWidth)
                        ZStack(alignment: .topLeading) {
                            ForEach(dayEvents) { event in
                                let startMin = CalendarDateFormatters.minutesSinceMidnight(event.startDate)
                                let offsetMinutes = CGFloat(startMin - bounds.startHour * 60)
                                let y = topPadding + (offsetMinutes / 60.0) * hourHeight
                                let height = max(26, (CGFloat(event.durationMinutes) / 60.0) * hourHeight - 2)

                                TimelineEventBlock(
                                    event: event,
                                    showTimePrefix: true
                                ) {
                                    store.presentedSheet = .eventDetail(eventId: event.id)
                                }
                                .frame(width: max(0, columnWidth - 4), height: height)
                                .offset(x: gutterWidth + 2, y: y)
                            }
                        }
                    }
                    .frame(height: totalHeight)
                }
                .frame(height: totalHeight)
                .padding(.horizontal, 14)
                .padding(.bottom, 112)
            }
            .coordinateSpace(name: scrollSpace)
        }
        .background(palette.paper)
    }
}

struct TimelineEventBlock: View {
    let event: CalendarEvent
    let showTimePrefix: Bool
    let onTap: () -> Void

    @Environment(\.hearthPalette) private var palette

    var body: some View {
        let colors = palette.eventColors(for: event.tone)

        Button(action: onTap) {
            HStack(spacing: 0) {
                Rectangle()
                    .fill(colors.edge)
                    .frame(width: 3)

                VStack(alignment: .leading, spacing: 1) {
                    Text(blockTitle)
                        .font(HearthTypography.eventBlock)
                        .foregroundStyle(colors.text)
                        .lineLimit(showTimePrefix ? 2 : 3)
                        .multilineTextAlignment(.leading)

                    if showTimePrefix, let location = event.location, !location.isEmpty, event.durationMinutes >= 45 {
                        Text(location)
                            .font(.system(size: 11, weight: .regular))
                            .foregroundStyle(colors.text.opacity(0.82))
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 3)

                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(colors.fill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay {
                if palette.isHighContrast {
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .strokeBorder(palette.ink, lineWidth: 1)
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("calendarBlock_\(event.id)")
    }

    private var blockTitle: String {
        if showTimePrefix {
            return "\(CalendarDateFormatters.timeShort.string(from: event.startDate)) · \(event.title)"
        }
        return event.title
    }
}
