import SwiftUI

/// Hybrid Calendar container: month/week navigation, interactive 7-day strip,
/// compact segmented switcher for Agenda / Timeline / 3 Days preserving `selectedDate`.
public struct CalendarView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette

    @State private var modeTransitionDirection: CGFloat = 1

    public init() {}

    private var calendar: Calendar {
        var cal = SampleData.referenceCalendar
        cal.firstWeekday = 2 // Monday
        return cal
    }

    private var weekDates: [Date] {
        let startOfDay = calendar.startOfDay(for: store.selectedDate)
        let weekday = calendar.component(.weekday, from: startOfDay)
        // Monday = 2 -> offset 0; Sunday = 1 -> offset 6
        let daysFromMonday = (weekday - 2 + 7) % 7
        guard let monday = calendar.date(byAdding: .day, value: -daysFromMonday, to: startOfDay) else {
            return [startOfDay]
        }
        return (0..<7).compactMap { calendar.date(byAdding: .day, value: $0, to: monday) }
    }

    public var body: some View {
        VStack(spacing: 0) {
            monthHeader
                .padding(.horizontal, 17)
                .padding(.top, 2)

            weekStrip
                .padding(.horizontal, 14)
                .padding(.top, 6)
                .padding(.bottom, 10)

            modeSwitcher
                .padding(.horizontal, 17)
                .padding(.bottom, 8)

            ZStack {
                switch store.calendarMode {
                case .agenda:
                    AgendaView()
                        .transition(directionalTransition)
                case .timeline:
                    TimelineView()
                        .transition(directionalTransition)
                case .threeDays:
                    ThreeDayView()
                        .transition(directionalTransition)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipped()
        }
        .background(palette.paper)
    }

    private var directionalTransition: AnyTransition {
        .asymmetric(
            insertion: .move(edge: modeTransitionDirection >= 0 ? .trailing : .leading)
                .combined(with: .opacity),
            removal: .move(edge: modeTransitionDirection >= 0 ? .leading : .trailing)
                .combined(with: .opacity)
        )
    }

    // MARK: - Month Header

    private var monthHeader: some View {
        HStack {
            Text(CalendarDateFormatters.monthYear.string(from: store.selectedDate))
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(palette.ink)

            Spacer()

            HStack(spacing: 4) {
                Button {
                    withAnimation(.easeOut(duration: 0.2)) {
                        store.goToPreviousWeek()
                    }
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .frame(width: 36, height: 34)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Previous week")

                Button {
                    withAnimation(.easeOut(duration: 0.2)) {
                        store.goToNextWeek()
                    }
                } label: {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .frame(width: 36, height: 34)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Next week")
            }
        }
    }

    // MARK: - Interactive Week Strip

    private var weekStrip: some View {
        HStack(spacing: 4) {
            ForEach(weekDates, id: \.self) { day in
                let isSelected = calendar.isDate(day, inSameDayAs: store.selectedDate)
                let isToday = calendar.isDate(day, inSameDayAs: SampleData.referenceToday)
                let hasEvents = !store.events(on: day).isEmpty

                Button {
                    withAnimation(.easeOut(duration: 0.16)) {
                        store.selectedDate = day
                    }
                } label: {
                    VStack(spacing: 4) {
                        Text(CalendarDateFormatters.shortWeekday.string(from: day))
                            .font(.system(size: 11, weight: .regular))
                            .foregroundStyle(isSelected ? palette.paper.opacity(0.9) : palette.muted)

                        Text("\(calendar.component(.day, from: day))")
                            .font(.system(size: 15, weight: isSelected || isToday ? .semibold : .medium))
                            .foregroundStyle(isSelected ? palette.paper : palette.ink)

                        Circle()
                            .fill(
                                hasEvents
                                    ? (isSelected ? palette.paper.opacity(0.85) : palette.muted.opacity(0.55))
                                    : Color.clear
                            )
                            .frame(width: 4, height: 4)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 7)
                    .background(
                        isSelected ? palette.ink : Color.clear,
                        in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                    )
                    .overlay {
                        if !isSelected && isToday {
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 1)
                        } else if isSelected && palette.isHighContrast {
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .strokeBorder(palette.ink, lineWidth: 1.5)
                        }
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(CalendarDateFormatters.fullDayHeading.string(from: day))
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
    }

    // MARK: - Compact View Mode Switcher

    private var modeSwitcher: some View {
        HStack(spacing: 3) {
            ForEach(CalendarViewMode.allCases) { mode in
                let isSelected = store.calendarMode == mode
                Button {
                    guard mode != store.calendarMode else { return }
                    let all = CalendarViewMode.allCases
                    let oldIdx = all.firstIndex(of: store.calendarMode) ?? 0
                    let newIdx = all.firstIndex(of: mode) ?? 0
                    modeTransitionDirection = newIdx >= oldIdx ? 1 : -1
                    withAnimation(.easeOut(duration: 0.22)) {
                        store.calendarMode = mode
                    }
                } label: {
                    Text(mode.displayName)
                        .font(.system(size: 13, weight: isSelected ? .semibold : .regular))
                        .foregroundStyle(palette.ink)
                        .frame(maxWidth: .infinity)
                        .frame(height: 32)
                        .background(
                            isSelected ? palette.selected : Color.clear,
                            in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                        )
                        .shadow(
                            color: isSelected ? Color.black.opacity(palette.isDark ? 0.22 : 0.07) : .clear,
                            radius: 3,
                            x: 0,
                            y: 1
                        )
                        .overlay {
                            if isSelected && palette.isHighContrast {
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .strokeBorder(palette.ink, lineWidth: 1)
                            }
                        }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("calendarMode_\(mode.rawValue)")
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
        .padding(3)
        .background(palette.track, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

// MARK: - Shared Calendar Formatting & Scroll Activity Observer

enum CalendarDateFormatters {
    static let monthYear: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US")
        f.dateFormat = "MMMM yyyy"
        return f
    }()

    static let shortWeekday: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US")
        f.dateFormat = "EEE"
        return f
    }()

    static let shortWeekdayDay: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US")
        f.dateFormat = "EEE d"
        return f
    }()

    static let fullDayHeading: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US")
        f.dateFormat = "EEEE, MMM d"
        return f
    }()

    static let detailDate: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US")
        f.dateFormat = "EEEE, MMMM d"
        return f
    }()

    static let timeShort: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US")
        f.dateFormat = "h:mm a"
        return f
    }()

    static func compactHourLabel(_ hour: Int) -> String {
        let h12 = hour % 12 == 0 ? 12 : hour % 12
        return "\(h12)\(hour < 12 ? "AM" : "PM")"
    }

    static func minutesSinceMidnight(_ date: Date) -> Int {
        let comps = SampleData.referenceCalendar.dateComponents([.hour, .minute], from: date)
        return (comps.hour ?? 0) * 60 + (comps.minute ?? 0)
    }

    static func hourBounds(for events: [CalendarEvent]) -> (startHour: Int, endHour: Int) {
        let minEventHour = events.map { minutesSinceMidnight($0.startDate) / 60 }.min() ?? 8
        let maxEventEndHour = events.map {
            let endMin = minutesSinceMidnight($0.startDate) + $0.durationMinutes
            return (endMin + 59) / 60
        }.max() ?? 19
        let start = max(0, min(8, minEventHour))
        let end = min(24, max(19, maxEventEndHour))
        return (start, max(start + 1, end))
    }
}

struct CalendarScrollOffsetKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

struct CalendarScrollTracker: View {
    let coordinateSpaceName: String
    let onScroll: () -> Void

    @State private var lastReportedOffset: CGFloat?

    var body: some View {
        GeometryReader { proxy in
            Color.clear
                .preference(
                    key: CalendarScrollOffsetKey.self,
                    value: proxy.frame(in: .named(coordinateSpaceName)).minY
                )
        }
        .frame(height: 0)
        .onPreferenceChange(CalendarScrollOffsetKey.self) { newOffset in
            if let last = lastReportedOffset, abs(newOffset - last) > 2 {
                onScroll()
            }
            lastReportedOffset = newOffset
        }
    }
}
