import SwiftUI

/// Hybrid Calendar container: month/week navigation, interactive 7-day strip,
/// compact segmented switcher for Agenda / Timeline / 3 Days (or 5 Days in Duo) preserving `selectedDate`.
/// - Compact / Closed posture: single-column schedule + sheet-based event detail.
/// - Duo Split partner (`isSplitPartner == true` or `activeTab == .split`): compact header,
///   Agenda/Timeline toggle, clean single-column schedule pairing gracefully beside Inbox.
/// - Duo full Calendar tab: two-column workspace (~65% schedule canvas + ~35% inline Event Inspector / Day Summary).
public struct CalendarView: View {
    public let isSplitPartner: Bool

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics

    @State private var modeTransitionDirection: CGFloat = 1

    public init(isSplitPartner: Bool = false) {
        self.isSplitPartner = isSplitPartner
    }

    private var effectiveIsSplitPartner: Bool {
        isSplitPartner || (layoutMode == .duo && store.activeTab == .split)
    }

    private var usesDuoTwoColumn: Bool {
        layoutMode == .duo && !effectiveIsSplitPartner
    }

    private var visibleModes: [CalendarViewMode] {
        effectiveIsSplitPartner ? [.agenda, .timeline] : CalendarViewMode.allCases
    }

    private var displayedMode: CalendarViewMode {
        if effectiveIsSplitPartner && store.calendarMode == .threeDays {
            return .agenda
        }
        return store.calendarMode
    }

    private var horizontalInset: CGFloat {
        if effectiveIsSplitPartner || metrics.isNarrowCover {
            return 12
        }
        return 17
    }

    private var weekStripHorizontalInset: CGFloat {
        if effectiveIsSplitPartner || metrics.isNarrowCover {
            return 10
        }
        return 14
    }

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
        Group {
            if usesDuoTwoColumn {
                HStack(spacing: 0) {
                    scheduleColumn
                        .frame(maxWidth: .infinity, maxHeight: .infinity)

                    Rectangle()
                        .fill(palette.line)
                        .frame(width: metrics.paneDividerWidth)
                        .ignoresSafeArea(edges: .bottom)

                    EventInspectorPane()
                        .frame(width: metrics.calendarInspectorPaneWidth)
                        .frame(maxHeight: .infinity)
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("duoCalendarWorkspace")
            } else {
                scheduleColumn
            }
        }
        .background(palette.paper)
    }

    private var scheduleColumn: some View {
        VStack(spacing: 0) {
            monthHeader
                .padding(.horizontal, horizontalInset)
                .padding(.top, metrics.hasTrailingCoverCutout ? 8 : 2)

            weekStrip
                .padding(.horizontal, weekStripHorizontalInset)
                .padding(.top, effectiveIsSplitPartner ? 4 : 6)
                .padding(.bottom, effectiveIsSplitPartner ? 8 : 10)

            modeSwitcher
                .padding(.horizontal, horizontalInset)
                .padding(.bottom, 8)

            if store.connection?.calendarProblem != nil && store.calendarLink != nil {
                Button {
                    store.refreshCalendar()
                } label: {
                    let cached = store.calendarLink?.window.contains(store.selectedDate) == true
                    Label(cached ? "Showing saved events · Retry sync" : "This week hasn’t synced · Retry",
                          systemImage: "arrow.clockwise").font(.footnote.weight(.medium))
                        .foregroundStyle(palette.danger).padding(.bottom, 8)
                }
                .accessibilityIdentifier("retryCalendarSync")
            }
            ZStack {
                switch displayedMode {
                case .agenda:
                    AgendaView(isSplitPartner: effectiveIsSplitPartner)
                        .transition(directionalTransition)
                case .timeline:
                    TimelineView(isSplitPartner: effectiveIsSplitPartner)
                        .transition(directionalTransition)
                case .threeDays:
                    ThreeDayView(isSplitPartner: effectiveIsSplitPartner)
                        .transition(directionalTransition)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipped()
            .refreshable {
                guard store.calendarLink != nil else { return }
                store.refreshCalendar()
                await store.calendarWorker?.value
            }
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
        HStack(spacing: 6) {
            Text(CalendarDateFormatters.monthYear.string(from: store.selectedDate))
                .font(.system(size: effectiveIsSplitPartner ? 14 : 15, weight: .semibold))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.85)

            Spacer(minLength: 0)

            if store.connected { CalendarSyncButton(compact: true) }
            if !calendar.isDate(store.selectedDate, inSameDayAs: store.today) {
                Button("Today") {
                    withAnimation(.easeOut(duration: 0.16)) { store.goToToday() }
                }
                .buttonStyle(HearthChipButtonStyle(isSelected: false, palette: palette))
                .accessibilityIdentifier("calendarToday")
            }

            HStack(spacing: 0) {
                Button {
                    withAnimation(.easeOut(duration: 0.2)) {
                        store.goToPreviousWeek()
                    }
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: effectiveIsSplitPartner ? 14 : 15, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Previous week")

                Button {
                    withAnimation(.easeOut(duration: 0.2)) {
                        store.goToNextWeek()
                    }
                } label: {
                    Image(systemName: "chevron.right")
                        .font(.system(size: effectiveIsSplitPartner ? 14 : 15, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Next week")
            }
        }
    }

    // MARK: - Interactive Week Strip

    private var weekStrip: some View {
        HStack(spacing: effectiveIsSplitPartner || metrics.isNarrowCover ? 2 : 4) {
            ForEach(weekDates, id: \.self) { day in
                let isSelected = calendar.isDate(day, inSameDayAs: store.selectedDate)
                let isToday = calendar.isDate(day, inSameDayAs: store.today)
                let hasEvents = !store.events(on: day).isEmpty

                Button {
                    withAnimation(.easeOut(duration: 0.16)) {
                        store.selectedDate = day
                    }
                } label: {
                    VStack(spacing: effectiveIsSplitPartner ? 3 : 4) {
                        Text(CalendarDateFormatters.shortWeekday.string(from: day))
                            .font(.system(size: effectiveIsSplitPartner ? 10 : 11, weight: .regular))
                            .foregroundStyle(isSelected ? palette.paper.opacity(0.9) : palette.muted)
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)

                        Text("\(calendar.component(.day, from: day))")
                            .font(.system(size: effectiveIsSplitPartner ? 14 : 15, weight: isSelected || isToday ? .semibold : .medium))
                            .foregroundStyle(isSelected ? palette.paper : palette.ink)
                            .lineLimit(1)

                        Circle()
                            .fill(
                                hasEvents
                                    ? (isSelected ? palette.paper.opacity(0.85) : palette.muted.opacity(0.55))
                                    : Color.clear
                            )
                            .frame(width: 4, height: 4)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, effectiveIsSplitPartner ? 5 : 7)
                    .background(
                        isSelected ? palette.ink : Color.clear,
                        in: RoundedRectangle(cornerRadius: effectiveIsSplitPartner ? 14 : 18, style: .continuous)
                    )
                    .overlay {
                        if !isSelected && isToday {
                            RoundedRectangle(cornerRadius: effectiveIsSplitPartner ? 14 : 18, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 1)
                        } else if isSelected && palette.isHighContrast {
                            RoundedRectangle(cornerRadius: effectiveIsSplitPartner ? 14 : 18, style: .continuous)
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

    private func label(for mode: CalendarViewMode) -> String {
        if mode == .threeDays && usesDuoTwoColumn {
            return "5 Days"
        }
        return mode.displayName
    }

    private var modeSwitcher: some View {
        HStack(spacing: 3) {
            ForEach(visibleModes) { mode in
                let isSelected = displayedMode == mode
                Button {
                    guard mode != displayedMode else { return }
                    let oldIdx = visibleModes.firstIndex(of: displayedMode) ?? 0
                    let newIdx = visibleModes.firstIndex(of: mode) ?? 0
                    modeTransitionDirection = newIdx >= oldIdx ? 1 : -1
                    withAnimation(.easeOut(duration: 0.22)) {
                        store.calendarMode = mode
                    }
                } label: {
                    Text(label(for: mode))
                        .font(.system(size: 13, weight: isSelected ? .semibold : .regular))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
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
        let normalized = hour % 24
        let h12 = normalized % 12 == 0 ? 12 : normalized % 12
        return "\(h12)\(normalized < 12 ? "AM" : "PM")"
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
