import SwiftUI

/// Three-day side-by-side proportional timeline starting at `store.selectedDate`
/// with consistent per-event tone colors, generous bottom scroll padding, and scroll activity reporting.
public struct ThreeDayView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette

    private let scrollSpace = "calendarThreeDayScroll"
    private let hourHeight: CGFloat = 68
    private let gutterWidth: CGFloat = 42
    private let topPadding: CGFloat = 12

    public init() {}

    private var days: [Date] {
        let cal = SampleData.referenceCalendar
        let base = cal.startOfDay(for: store.selectedDate)
        return (0..<3).compactMap { cal.date(byAdding: .day, value: $0, to: base) }
    }

    public var body: some View {
        let perDayEvents = days.map { store.events(on: $0) }
        let allVisibleEvents = perDayEvents.flatMap { $0 }
        let bounds = CalendarDateFormatters.hourBounds(for: allVisibleEvents)
        let totalHours = bounds.endHour - bounds.startHour
        let totalHeight = CGFloat(totalHours) * hourHeight + topPadding + 24

        VStack(spacing: 0) {
            // Fixed 3-day column headers
            HStack(spacing: 0) {
                Spacer()
                    .frame(width: gutterWidth)

                ForEach(Array(days.enumerated()), id: \.offset) { idx, day in
                    let isToday = SampleData.referenceCalendar.isDate(day, inSameDayAs: SampleData.referenceToday)
                    Text(CalendarDateFormatters.shortWeekdayDay.string(from: day))
                        .font(.system(size: 12, weight: idx == 0 || isToday ? .semibold : .medium))
                        .foregroundStyle(idx == 0 ? palette.ink : palette.muted)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                }
            }
            .padding(.horizontal, 14)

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

                    // 3 day columns
                    HStack(spacing: 0) {
                        Spacer()
                            .frame(width: gutterWidth)

                        ForEach(Array(days.enumerated()), id: \.offset) { idx, _ in
                            let events = perDayEvents[idx]
                            GeometryReader { colProxy in
                                ZStack(alignment: .topLeading) {
                                    // Column leading divider
                                    Rectangle()
                                        .fill(palette.line)
                                        .frame(width: 1, height: totalHeight)

                                    ForEach(events) { event in
                                        let startMin = CalendarDateFormatters.minutesSinceMidnight(event.startDate)
                                        let offsetMinutes = CGFloat(startMin - bounds.startHour * 60)
                                        let y = topPadding + (offsetMinutes / 60.0) * hourHeight
                                        let height = max(26, (CGFloat(event.durationMinutes) / 60.0) * hourHeight - 2)

                                        TimelineEventBlock(
                                            event: event,
                                            showTimePrefix: false
                                        ) {
                                            store.presentedSheet = .eventDetail(eventId: event.id)
                                        }
                                        .frame(width: max(0, colProxy.size.width - 5), height: height)
                                        .offset(x: 3, y: y)
                                    }
                                }
                            }
                            .frame(maxWidth: .infinity, minHeight: totalHeight, maxHeight: totalHeight)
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
