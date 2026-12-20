import SwiftUI

/// Multi-day side-by-side proportional timeline starting at `store.selectedDate`
/// with consistent per-event tone colors, glowing ember current-time indicator,
/// generous bottom scroll padding, and scroll activity reporting.
/// Automatically expands from 3 Days to 5 Days only when the usable pane width comfortably fits.
public struct ThreeDayView: View {
    public let isSplitPartner: Bool
    public let availableWidth: CGFloat?

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.displayScale) private var displayScale

    private let scrollSpace = "calendarThreeDayScroll"
    private let hourHeight: CGFloat = 76
    private let topPadding: CGFloat = 12
    public static let minimumFiveDayColumnWidth: CGFloat = 110

    public init(isSplitPartner: Bool = false, availableWidth: CGFloat? = nil) {
        self.isSplitPartner = isSplitPartner
        self.availableWidth = availableWidth
    }

    /// Returns 5 columns in full Duo Calendar mode only when available width comfortably
    /// fits (~>= 110pt per day column); otherwise returns 3 columns.
    public static func dayCount(
        for layoutMode: HearthLayoutMode,
        isSplitPartner: Bool = false,
        availableWidth: CGFloat? = nil
    ) -> Int {
        guard layoutMode == .duo && !isSplitPartner else { return 3 }
        guard let availableWidth, availableWidth > 0 else { return 5 }
        let usableWidth = availableWidth - 20 - 38
        return (usableWidth / 5) >= minimumFiveDayColumnWidth ? 5 : 3
    }

    private var usesInlineInspector: Bool {
        layoutMode == .duo && !isSplitPartner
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

    private func resolvedDayCount(for measuredWidth: CGFloat) -> Int {
        let width = measuredWidth > 0 ? measuredWidth : availableWidth
        return Self.dayCount(for: layoutMode, isSplitPartner: isSplitPartner, availableWidth: width)
    }

    private func days(count: Int, calendar: Calendar) -> [Date] {
        let base = calendar.startOfDay(for: store.selectedDate)
        return (0..<count).compactMap { calendar.date(byAdding: .day, value: $0, to: base) }
    }

    private func nowOffset(for day: Date, calendar: Calendar, startHour: Int, endHour: Int) -> CGFloat? {
        guard calendar.isDate(day, inSameDayAs: store.today) else { return nil }
        let comps: DateComponents
        if store.connected {
            comps = calendar.dateComponents([.hour, .minute], from: Date())
        } else {
            comps = DateComponents(hour: 10, minute: 15)
        }
        let hour = comps.hour ?? 10
        let minute = comps.minute ?? 0
        let fractionalHour = CGFloat(hour) + CGFloat(minute) / 60.0
        guard fractionalHour >= CGFloat(startHour) && fractionalHour <= CGFloat(endHour) else { return nil }
        return topPadding + (fractionalHour - CGFloat(startHour)) * hourHeight
    }

    public var body: some View {
        let calendar = store.activeCalendar
        GeometryReader { proxy in
            let count = resolvedDayCount(for: proxy.size.width)
            let visibleDays = days(count: count, calendar: calendar)
            let layouts = visibleDays.map { ScheduleLayout(day: $0, events: store.events(on: $0), calendar: calendar) }
            let bounds = ScheduleLayout.bounds(layouts)
            let totalHours = bounds.endHour - bounds.startHour
            let totalHeight = CGFloat(totalHours) * hourHeight + topPadding + 24

            VStack(spacing: 0) {
                // Fixed multi-day column headers (3 Days on narrow/constrained panes, 5 Days when wide enough)
                HStack(spacing: 0) {
                    Spacer()
                        .frame(width: gutterWidth)

                    ForEach(Array(visibleDays.enumerated()), id: \.offset) { idx, day in
                        let isToday = calendar.isDate(day, inSameDayAs: store.today)
                        Text(CalendarDateFormatters.formatShortWeekdayDay(day, calendar: calendar))
                            .font(.caption.weight(idx == 0 || isToday ? .semibold : .medium))
                            .foregroundStyle(isToday ? palette.ember : (idx == 0 ? palette.ink : palette.muted))
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 10)
                            .accessibilityIdentifier("multiDayColumnHeader_\(idx)")
                    }
                }
                .padding(.horizontal, horizontalPadding)

                AllDayStrip(days: layouts, gutter: gutterWidth, inline: usesInlineInspector)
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
                                    .fill(palette.hairline)
                                    .frame(height: 1 / displayScale)
                            }
                            .offset(y: y - 6)
                        }

                        // Multi-day columns
                        HStack(spacing: 0) {
                            Spacer()
                                .frame(width: gutterWidth)

                            ForEach(Array(visibleDays.enumerated()), id: \.offset) { idx, day in
                                ZStack(alignment: .topLeading) {
                                    ScheduleColumn(layout: layouts[idx], startHour: bounds.startHour, topPadding: topPadding,
                                                   hourHeight: hourHeight, inline: usesInlineInspector, singleDay: false)

                                    if let nowY = nowOffset(for: day, calendar: calendar, startHour: bounds.startHour, endHour: bounds.endHour) {
                                        HStack(spacing: 0) {
                                            Circle()
                                                .fill(palette.ember)
                                                .frame(width: 7, height: 7)
                                                .shadow(color: palette.isHighContrast ? .clear : palette.emberHalo, radius: 3)
                                                .offset(x: -3.5)
                                            Rectangle()
                                                .fill(palette.ember)
                                                .frame(height: 1.5)
                                        }
                                        .offset(y: nowY - 3.5)
                                        .allowsHitTesting(false)
                                        .accessibilityHidden(true)
                                    }
                                }
                                .overlay(alignment: .leading) {
                                    Rectangle()
                                        .fill(palette.hairline)
                                        .frame(width: 1 / displayScale)
                                }
                                .frame(maxWidth: .infinity, minHeight: totalHeight, maxHeight: totalHeight)
                            }
                        }
                        .frame(height: totalHeight)
                    }
                    .frame(height: totalHeight)
                    .padding(.horizontal, horizontalPadding)
                    .padding(.bottom, metrics.hasStatusRail ? 24 : 112)
                }
                .coordinateSpace(name: scrollSpace)
            }
            .background(Color.clear)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(count == 5 ? "calendarFiveDayGrid" : "calendarThreeDayGrid")
        }
    }
}
