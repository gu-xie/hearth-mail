import SwiftUI

/// Native bottom sheet for creating a new local calendar event.
/// Validates non-empty title and time conflicts, then adds the event so it appears accurately
/// across Agenda, Timeline, and 3-Day views with a consistent semantic tone.
public struct NewEventSheet: View {
    public let prefillTitle: String?
    public let prefillDate: Date?

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var title: String
    @State private var eventDate: Date
    @State private var durationMinutes: Int = 30
    @State private var location: String = ""
    @State private var calendarName: String = "Personal"
    @State private var validationError: String?

    private let durationOptions = [30, 45, 60, 90]
    private let calendarOptions = ["Personal", "Studio"]

    public init(prefillTitle: String? = nil, prefillDate: Date? = nil) {
        self.prefillTitle = prefillTitle
        self.prefillDate = prefillDate
        _title = State(initialValue: prefillTitle ?? "")

        let cal = SampleData.referenceCalendar
        let baseDate = prefillDate ?? SampleData.referenceToday
        let comps = cal.dateComponents([.year, .month, .day, .hour, .minute], from: baseDate)
        let hasExplicitTime = prefillDate != nil && ((comps.hour ?? 0) != 0 || (comps.minute ?? 0) != 0)
        if hasExplicitTime {
            _eventDate = State(initialValue: baseDate)
        } else {
            let defaultStart = SampleData.makeDate(
                year: comps.year ?? 2026,
                month: comps.month ?? 12,
                day: comps.day ?? 16,
                hour: 13,
                minute: 0
            )
            _eventDate = State(initialValue: defaultStart)
        }
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("New event")
                        .font(HearthTypography.sheetTitle)
                        .foregroundStyle(palette.ink)

                    TextField("Event title", text: $title)
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.ink)
                        .padding(13)
                        .background(palette.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 1)
                        }
                        .accessibilityIdentifier("newEventTitleField")

                    VStack(spacing: 0) {
                        HStack {
                            Text("Date")
                                .font(HearthTypography.control)
                                .foregroundStyle(palette.ink)
                            Spacer()
                            DatePicker(
                                "Date",
                                selection: $eventDate,
                                displayedComponents: .date
                            )
                            .labelsHidden()
                        }
                        .padding(.vertical, 10)

                        Divider().overlay(palette.line)

                        HStack {
                            Text("Starts")
                                .font(HearthTypography.control)
                                .foregroundStyle(palette.ink)
                            Spacer()
                            DatePicker(
                                "Starts",
                                selection: $eventDate,
                                displayedComponents: .hourAndMinute
                            )
                            .labelsHidden()
                        }
                        .padding(.vertical, 10)
                    }
                    .padding(.horizontal, 14)
                    .hearthCard(cornerRadius: 12)

                    VStack(alignment: .leading, spacing: 8) {
                        Text("DURATION")
                            .font(HearthTypography.caption)
                            .tracking(1.0)
                            .foregroundStyle(palette.muted)

                        HStack(spacing: 8) {
                            ForEach(durationOptions, id: \.self) { mins in
                                Button("\(mins) min") {
                                    durationMinutes = mins
                                }
                                .buttonStyle(
                                    HearthChipButtonStyle(
                                        isSelected: durationMinutes == mins,
                                        palette: palette
                                    )
                                )
                            }
                        }
                    }

                    TextField("Location (optional)", text: $location)
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.ink)
                        .padding(13)
                        .background(palette.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 1)
                        }

                    VStack(alignment: .leading, spacing: 8) {
                        Text("CALENDAR")
                            .font(HearthTypography.caption)
                            .tracking(1.0)
                            .foregroundStyle(palette.muted)

                        HStack(spacing: 8) {
                            ForEach(calendarOptions, id: \.self) { name in
                                Button(name) {
                                    calendarName = name
                                }
                                .buttonStyle(
                                    HearthChipButtonStyle(
                                        isSelected: calendarName == name,
                                        palette: palette
                                    )
                                )
                            }
                        }
                    }

                    if let validationError {
                        Text(validationError)
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.danger)
                            .padding(.top, 2)
                    } else {
                        Text("\(durationMinutes) minutes · Local prototype calendar")
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                            .padding(.top, 2)
                    }

                    Button("Add event") {
                        saveEvent()
                    }
                    .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                    .padding(.top, 6)
                    .accessibilityIdentifier("addEventSubmitButton")
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 14)
            }
            .background(palette.paper)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close") {
                        dismiss()
                    }
                    .font(HearthTypography.controlBold)
                    .foregroundStyle(palette.ink)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func saveEvent() {
        let trimmedLocation = location.trimmingCharacters(in: .whitespacesAndNewlines)
        let error = store.addEvent(
            title: title,
            startDate: eventDate,
            durationMinutes: durationMinutes,
            location: trimmedLocation.isEmpty ? nil : trimmedLocation,
            calendarName: calendarName
        )
        if let error {
            validationError = error
        } else {
            validationError = nil
            store.activeTab = .calendar
            dismiss()
        }
    }
}
