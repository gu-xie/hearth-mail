import SwiftUI

/// Multi-day side-by-side proportional timeline starting at `store.selectedDate`
/// with consistent per-event tone colors, generous bottom scroll padding, and scroll activity reporting.
/// Automatically expands from 3 Days (Compact / Split partner) to 5 Days in full Duo Calendar mode.
public struct ThreeDayView: View {
    public let isSplitPartner: Bool

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics

    private let scrollSpace = "calendarThreeDayScroll"
    private let hourHeight: CGFloat = 68
    private let topPadding: CGFloat = 12

    public init(isSplitPartner: Bool = false) {
        self.isSplitPartner = isSplitPartner
    }

    /// Returns 5 columns in full Duo Calendar mode, and 3 columns in Compact or Split-partner mode.
    public static func dayCount(for layoutMode: HearthLayoutMode, isSplitPartner: Bool = false) -> Int {
        (layoutMode == .duo && !isSplitPartner) ? 5 : 3
    }

    private var usesInlineInspector: Bool {
        layoutMode == .duo && !isSplitPartner
    }

    private var dayCount: Int {
        Self.dayCount(for: layoutMode, isSplitPartner: isSplitPartner)
    }

    private var gutterWidth: CGFloat {
        if usesInlineInspector || metrics.isNarrowCover {
            return 38
        }
        return 42
    }

    private var horizontalPadding: CGFloat {
        if usesInlineInspector || metrics.isNarrowCover {
            return 10
        }
        return 14
    }

    private var days: [Date] {
        let cal = SampleData.referenceCalendar
        let base = cal.startOfDay(for: store.selectedDate)
        return (0..<dayCount).compactMap { cal.date(byAdding: .day, value: $0, to: base) }
    }

    public var body: some View {
        let perDayEvents = days.map { store.events(on: $0) }
        let allVisibleEvents = perDayEvents.flatMap { $0 }
        let bounds = CalendarDateFormatters.hourBounds(for: allVisibleEvents)
        let totalHours = bounds.endHour - bounds.startHour
        let totalHeight = CGFloat(totalHours) * hourHeight + topPadding + 24

        VStack(spacing: 0) {
            // Fixed multi-day column headers (3 Days in Compact, 5 Days in Duo)
            HStack(spacing: 0) {
                Spacer()
                    .frame(width: gutterWidth)

                ForEach(Array(days.enumerated()), id: \.offset) { idx, day in
                    let isToday = SampleData.referenceCalendar.isDate(day, inSameDayAs: SampleData.referenceToday)
                    Text(CalendarDateFormatters.shortWeekdayDay.string(from: day))
                        .font(.system(size: dayCount == 5 ? 11.5 : 12, weight: idx == 0 || isToday ? .semibold : .medium))
                        .foregroundStyle(idx == 0 ? palette.ink : palette.muted)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                        .accessibilityIdentifier("multiDayColumnHeader_\(idx)")
                }
            }
            .padding(.horizontal, horizontalPadding)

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

                    // Multi-day columns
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
                                        let isSelected = usesInlineInspector && store.selectedEventId == event.id

                                        TimelineEventBlock(
                                            event: event,
                                            showTimePrefix: false,
                                            isSelected: isSelected,
                                            compactPadding: dayCount == 5
                                        ) {
                                            if usesInlineInspector {
                                                withAnimation(.easeOut(duration: 0.16)) {
                                                    store.selectedEventId = event.id
                                                }
                                            } else {
                                                store.presentedSheet = .eventDetail(eventId: event.id)
                                            }
                                        }
                                        .frame(width: max(0, colProxy.size.width - (dayCount == 5 ? 4 : 5)), height: height)
                                        .offset(x: dayCount == 5 ? 2 : 3, y: y)
                                    }
                                }
                            }
                            .frame(maxWidth: .infinity, minHeight: totalHeight, maxHeight: totalHeight)
                        }
                    }
                    .frame(height: totalHeight)
                }
                .frame(height: totalHeight)
                .padding(.horizontal, horizontalPadding)
                .padding(.bottom, metrics.hasTrailingCoverCutout ? 24 : 112)
            }
            .coordinateSpace(name: scrollSpace)
        }
        .background(palette.paper)
        .accessibilityIdentifier(dayCount == 5 ? "calendarFiveDayGrid" : "calendarThreeDayGrid")
    }
}
