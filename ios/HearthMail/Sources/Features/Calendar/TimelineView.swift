import SwiftUI
import UIKit

/// Single-day proportional hourly timeline for `store.selectedDate`
/// with consistent per-event tone colors, glowing ember current-time indicator,
/// generous bottom scroll padding, and scroll activity reporting.
public struct TimelineView: View {
    public let isSplitPartner: Bool

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.displayScale) private var displayScale

    private let scrollSpace = "calendarTimelineScroll"
    private let hourHeight: CGFloat = 76
    private let topPadding: CGFloat = 12

    public init(isSplitPartner: Bool = false) {
        self.isSplitPartner = isSplitPartner
    }

    private var usesInlineInspector: Bool {
        layoutMode == .duo && !isSplitPartner
    }

    private var gutterWidth: CGFloat {
        (isSplitPartner || metrics.isNarrowCover) ? 38 : 42
    }

    private var headingInset: CGFloat {
        (isSplitPartner || metrics.isNarrowCover) ? 12 : 17
    }

    private var horizontalPadding: CGFloat {
        (isSplitPartner || metrics.isNarrowCover) ? 10 : 14
    }

    private var dayEvents: [CalendarEvent] {
        store.events(on: store.selectedDate)
    }

    private func nowOffset(calendar: Calendar, startHour: Int, endHour: Int) -> CGFloat? {
        guard calendar.isDate(store.selectedDate, inSameDayAs: store.today) else { return nil }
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
        let layout = ScheduleLayout(day: store.selectedDate, events: dayEvents, calendar: calendar)
        let bounds = ScheduleLayout.bounds([layout])
        let totalHours = bounds.endHour - bounds.startHour
        let totalHeight = CGFloat(totalHours) * hourHeight + topPadding + 24

        VStack(alignment: .leading, spacing: 0) {
            Text(CalendarDateFormatters.formatFullDayHeading(store.selectedDate, calendar: calendar))
                .font(isSplitPartner ? Font.system(size: 18, weight: .semibold, design: .default) : HearthTypography.sectionHeading)
                .tracking(-0.3)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .padding(.horizontal, headingInset)
                .padding(.top, 8)
                .padding(.bottom, 6)

            AllDayStrip(days: [layout], gutter: gutterWidth, inline: usesInlineInspector)
                .padding(.horizontal, horizontalPadding)

            ScrollViewReader { proxy in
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
                            .id("hour_\(hour)")
                        }

                        ScheduleColumn(layout: layout, startHour: bounds.startHour, topPadding: topPadding,
                                       hourHeight: hourHeight, inline: usesInlineInspector, singleDay: true)
                            .padding(.leading, gutterWidth)
                            .frame(height: totalHeight)

                        if let nowY = nowOffset(calendar: calendar, startHour: bounds.startHour, endHour: bounds.endHour) {
                            HStack(spacing: 0) {
                                Spacer().frame(width: gutterWidth - 4)
                                Circle()
                                    .fill(palette.ember)
                                    .frame(width: 8, height: 8)
                                    .shadow(color: palette.isHighContrast ? .clear : palette.emberHalo, radius: 4)
                                Rectangle()
                                    .fill(palette.ember)
                                    .frame(height: 1.5)
                            }
                            .offset(y: nowY - 4)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                        }
                    }
                    .frame(height: totalHeight)
                    .padding(.horizontal, horizontalPadding)
                    .padding(.bottom, metrics.hasStatusRail ? 24 : 112)
                }
                .coordinateSpace(name: scrollSpace)
                .onAppear {
                    let targetHour = max(bounds.startHour, min(bounds.endHour - 1, 8))
                    if targetHour > bounds.startHour {
                        proxy.scrollTo("hour_\(targetHour)", anchor: .top)
                    }
                }
            }
        }
        .background(Color.clear)
    }
}

struct TimelineEventBlock: View {
    let event: CalendarEvent
    let showTimePrefix: Bool
    var isSelected: Bool = false
    var compactPadding: Bool = false
    let onTap: () -> Void

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.openURL) private var openURL

    var body: some View {
        let colors = palette.eventColors(for: event.tone)
        let meeting = event.resolvedMeetingLink
        let detailLine = event.displayLocation ?? meeting?.provider.displayName

        Button {
            HearthHaptics.tap()
            onTap()
        } label: {
            HStack(spacing: 0) {
                Rectangle()
                    .fill(colors.edge)
                    .frame(width: 3.5)

                VStack(alignment: .leading, spacing: 1) {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(blockTitle)
                            .font(compactPadding ? Font.system(size: 11, weight: .medium) : HearthTypography.eventBlock)
                            .foregroundStyle(colors.text)
                            .lineLimit(event.isAllDay ? 1 : (showTimePrefix ? 2 : 3))
                            .minimumScaleFactor(compactPadding ? 0.88 : 1)
                            .multilineTextAlignment(.leading)

                        if meeting != nil && !(showTimePrefix && event.durationMinutes >= 45) {
                            Image(systemName: "video.fill")
                                .font(.system(size: compactPadding ? 8.5 : 9.5, weight: .semibold))
                                .foregroundStyle(colors.text.opacity(0.82))
                        }
                    }

                    if showTimePrefix, let detailLine, !detailLine.isEmpty, event.durationMinutes >= 45 {
                        HStack(spacing: 4) {
                            if let meeting {
                                Image(systemName: meeting.provider.systemImage)
                                    .font(.system(size: 9.5, weight: .semibold))
                                    .foregroundStyle(colors.text.opacity(0.84))
                            }
                            Text(detailLine)
                                .font(.system(size: 11, weight: .regular))
                                .foregroundStyle(colors.text.opacity(0.82))
                                .lineLimit(1)
                        }
                    }
                }
                .padding(.horizontal, compactPadding ? 4 : 6)
                .padding(.vertical, 3)

                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(colors.fill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay {
                if isSelected {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(palette.isHighContrast ? palette.ink : colors.edge, lineWidth: 1.5)
                } else {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(
                            palette.isHighContrast ? palette.ink : palette.specularTop.opacity(0.75),
                            lineWidth: palette.isHighContrast ? 1 : 0.5
                        )
                }
            }
            .hearthElevation(isSelected ? .resting : .none)
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.98))
        .contextMenu {
            if let meeting {
                Button {
                    HearthHaptics.commit()
                    openURL(meeting.url)
                } label: {
                    Label(meeting.provider.joinButtonTitle, systemImage: meeting.provider.systemImage)
                }
                Button {
                    HearthHaptics.selection()
                    UIPasteboard.general.url = meeting.url
                    store.showToast(
                        "\(meeting.provider.displayName) link copied",
                        actionLabel: nil,
                        duration: 2.5,
                        confirmationIcon: "doc.on.doc"
                    )
                } label: {
                    Label("Copy meeting link", systemImage: "doc.on.doc")
                }
            }
        }
        .accessibilityLabel("\(event.title), \(event.timeDescription(in: store.activeCalendar))")
        .accessibilityIdentifier("calendarBlock_\(event.id)")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var blockTitle: String {
        if showTimePrefix {
            return "\(CalendarDateFormatters.formatTimeShort(event.startDate, calendar: store.activeCalendar)) · \(event.title)"
        }
        return event.title
    }
}
