import SwiftUI

/// Split overnight events at local midnight. Timed items use wall-clock
/// minutes on the grid, while the underlying dates retain their time zones.
struct ScheduleLayout {
    struct Block: Identifiable {
        var id: String { event.id }
        let event: CalendarEvent
        let start: Int
        let end: Int
        var lane = 0
        var lanes = 1
        var cluster = 0
    }

    let allDay: [CalendarEvent]
    let blocks: [Block]

    init(day: Date, events: [CalendarEvent], calendar: Calendar = SampleData.referenceCalendar) {
        let start = calendar.startOfDay(for: day)
        let end = calendar.date(byAdding: .day, value: 1, to: start)!
        let visible = events.filter { $0.startDate < end && $0.endDate > start }
        allDay = visible.filter(\.isAllDay)
        func minute(_ date: Date) -> Int {
            let parts = calendar.dateComponents([.hour, .minute], from: date)
            return (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
        }
        var timed: [Block] = visible.filter { !$0.isAllDay }.map { event in
            let first = event.startDate <= start ? 0 : minute(event.startDate)
            let last = event.endDate >= end ? 1440 : minute(event.endDate)
            return Block(event: event, start: first, end: max(first + 1, last))
        }.sorted { $0.start == $1.start ? $0.end > $1.end : $0.start < $1.start }

        var laneEnds: [Int] = []
        var cluster = 0
        var latest = 0
        // Reserve enough space for short events to avoid overlapping tap targets.
        for index in timed.indices {
            if timed[index].start >= latest {
                for previous in cluster..<index { timed[previous].lanes = laneEnds.count }
                laneEnds.removeAll(keepingCapacity: true)
                cluster = index
            }
            let occupiedUntil = max(timed[index].end, timed[index].start + 21)
            let begins = timed[index].start
            if let lane = laneEnds.firstIndex(where: { $0 <= begins }) {
                timed[index].lane = lane
                laneEnds[lane] = occupiedUntil
            } else {
                timed[index].lane = laneEnds.count
                laneEnds.append(occupiedUntil)
            }
            timed[index].cluster = cluster
            latest = max(latest, occupiedUntil)
        }
        for index in cluster..<timed.count { timed[index].lanes = laneEnds.count }
        blocks = timed
    }

    static func bounds(_ days: [Self]) -> (startHour: Int, endHour: Int) {
        let items = days.flatMap(\.blocks)
        let start = min(items.map(\.start).min() ?? 480, 480)
        let end = max(items.map(\.end).max() ?? 1140, 1140)
        return (start / 60, min(24, (end + 59) / 60))
    }
}

struct ScheduleColumn: View {
    let layout: ScheduleLayout
    let startHour: Int
    let topPadding: CGFloat
    let hourHeight: CGFloat
    let inline: Bool
    let singleDay: Bool
    @EnvironmentObject private var store: HearthAppStore

    var body: some View {
        GeometryReader { geometry in
            let width = geometry.size.width
            ForEach(layout.blocks) { block in
                let laneWidth = width / CGFloat(block.lanes)
                let y = topPadding + CGFloat(block.start - startHour * 60) / 60 * hourHeight
                if laneWidth < 68 && block.lanes > 1 {
                    if block.lane == 0 && layout.blocks[block.cluster].id == block.id {
                        let group = layout.blocks.filter { $0.cluster == block.cluster }
                        let last = group.map(\.end).max() ?? block.end
                        let available = height(block.start, last)
                        Group {
                            if available >= CGFloat(group.count) * 35 {
                                VStack(spacing: 2) {
                                    ForEach(group) { member in
                                        TimelineEventBlock(event: member.event, showTimePrefix: false,
                                            isSelected: inline && store.selectedEventId == member.id, compactPadding: true) {
                                            store.inspect(member.event, inline: inline)
                                        }
                                    }
                                }
                            } else {
                                ScheduleMenu(events: group.map(\.event), inline: inline)
                            }
                        }
                            .frame(width: max(0, width - 4), height: available)
                            .offset(x: 2, y: y)
                    }
                } else {
                    TimelineEventBlock(event: block.event, showTimePrefix: singleDay && laneWidth > 124,
                        isSelected: inline && store.selectedEventId == block.id, compactPadding: laneWidth < 105) {
                        store.inspect(block.event, inline: inline)
                    }
                    .frame(width: max(0, laneWidth - 4), height: height(block.start, block.end))
                    .offset(x: 2 + CGFloat(block.lane) * laneWidth, y: y)
                }
            }
        }
    }

    private func height(_ start: Int, _ end: Int) -> CGFloat {
        max(26, CGFloat(end - start) / 60 * hourHeight - 2)
    }
}

struct AllDayStrip: View {
    let days: [ScheduleLayout]
    let gutter: CGFloat
    let inline: Bool
    @Environment(\.hearthPalette) private var palette

    var body: some View {
        if days.contains(where: { !$0.allDay.isEmpty }) {
            HStack(spacing: 0) {
                Text("All day").font(.caption2).foregroundStyle(palette.muted)
                    .lineLimit(1).minimumScaleFactor(0.7).frame(width: gutter)
                ForEach(days.indices, id: \.self) { index in
                    Group {
                        if days[index].allDay.isEmpty { Color.clear }
                        else { ScheduleMenu(events: days[index].allDay, inline: inline) }
                    }
                    .frame(maxWidth: .infinity).padding(.horizontal, 2)
                }
            }
            .frame(height: 32)
            .padding(.bottom, 6)
        }
    }
}

private struct ScheduleMenu: View {
    let events: [CalendarEvent]
    let inline: Bool
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette

    var body: some View {
        if let first = events.first {
            if events.count == 1 {
                TimelineEventBlock(event: first, showTimePrefix: false,
                    isSelected: inline && store.selectedEventId == first.id, compactPadding: true) {
                    store.inspect(first, inline: inline)
                }
            } else {
                let colors = palette.eventColors(for: first.tone)
                Menu {
                    ForEach(events) { event in
                        Button(event.isAllDay ? event.title : "\(event.startDate.formatted(date: .omitted, time: .shortened))  \(event.title)") {
                            store.inspect(event, inline: inline)
                        }
                    }
                } label: {
                    Text("\(events.count) events").font(.caption.weight(.medium))
                        .foregroundStyle(colors.text).lineLimit(1).minimumScaleFactor(0.7)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(colors.fill, in: RoundedRectangle(cornerRadius: 6))
                }
            }
        }
    }
}

private extension HearthAppStore {
    func inspect(_ event: CalendarEvent, inline: Bool) {
        if inline { withAnimation(.easeOut(duration: 0.16)) { selectedEventId = event.id } }
        else { presentedSheet = .eventDetail(eventId: event.id) }
    }
}
