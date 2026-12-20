import SwiftUI

/// Connected users choose the destination explicitly in the editor. Existing
/// events keep their calendar and date type, including recurring occurrences.
public struct NewEventSheet: View {
    public let prefillTitle: String?
    public let prefillDate: Date?
    private let original: CalendarEvent?

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var title: String
    @State private var eventDate: Date
    @State private var endDate: Date
    @State private var durationMinutes = 30
    @State private var location: String
    @State private var calendarName = "Personal"
    @State private var sourceID: String?
    @State private var allDay: Bool
    @State private var validationError: String?
    @State private var selectedDestination = false
    @State private var saving = false
    @State private var creationID = UUID()
    @State private var confirmOverlap = false
    private var calendar: Calendar { SampleData.referenceCalendar }

    public init(prefillTitle: String? = nil, prefillDate: Date? = nil, editing: CalendarEvent? = nil) {
        self.prefillTitle = prefillTitle
        self.prefillDate = prefillDate
        original = editing
        let date = editing?.startDate ?? prefillDate ?? Date()
        _title = State(initialValue: editing?.title ?? prefillTitle ?? "")
        _eventDate = State(initialValue: date)
        let until = editing.map { $0.isAllDay ? SampleData.referenceCalendar.startOfDay(for: $0.lastDisplayedDay) : $0.endDate }
        _endDate = State(initialValue: until ?? date.addingTimeInterval(1800))
        _location = State(initialValue: editing?.location ?? "")
        _allDay = State(initialValue: editing?.isAllDay == true)
        _sourceID = State(initialValue: editing?.google?.sourceID)
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    textField("Event title", text: $title)
                        .accessibilityIdentifier("newEventTitleField")
                    if store.connected { destination }
                    dates
                    if sourceID == nil { duration }
                    textField("Location (optional)", text: $location)
                    if !store.connected { sampleCalendars }
                    Text(footnote).font(.footnote).foregroundStyle(palette.muted)
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 14)
                .disabled(saving)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(palette.paper.ignoresSafeArea())
            .safeAreaInset(edge: .bottom, spacing: 0) { submit }
            .onAppear {
                guard !selectedDestination else { return }
                if original == nil {
                    sourceID = store.calendarLink?.writable.first(where: \.primary)?.id
                    if prefillDate == nil { eventDate = store.suggestedEventStart }
                }
                selectedDestination = true
            }
            .onChange(of: eventDate) { previous, next in
                validationError = nil
                if allDay {
                    let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: previous),
                                                       to: calendar.startOfDay(for: endDate)).day ?? 0
                    endDate = calendar.date(byAdding: .day, value: max(0, days), to: calendar.startOfDay(for: next)) ?? next
                } else {
                    endDate = next.addingTimeInterval(max(60, endDate.timeIntervalSince(previous)))
                }
            }
            .onChange(of: endDate) { validationError = nil }
            .onChange(of: durationMinutes) { validationError = nil }
            .onChange(of: title) { validationError = nil }
            .onChange(of: sourceID) {
                validationError = nil
                if sourceID == nil { allDay = false }
            }
            .onChange(of: allDay) {
                endDate = allDay ? calendar.startOfDay(for: eventDate) : eventDate.addingTimeInterval(1800)
            }
            .navigationTitle(original == nil ? "New event" : "Edit event")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close") { dismiss() }
                        .font(HearthTypography.controlBold).foregroundStyle(palette.ink).disabled(saving)
                }
            }
            .alert("Another event overlaps", isPresented: $confirmOverlap) {
                Button("Cancel", role: .cancel) {}
                Button("Save anyway") { saveEvent(allowOverlap: true) }
            } message: {
                Text("This time is already booked on one of your calendars.")
            }
        }
        .interactiveDismissDisabled(saving)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }

    private var selectedSource: GoogleCalendarSource? {
        store.calendarLink?.writable.first { $0.id == sourceID }
    }

    private var destination: some View {
        HStack(spacing: 12) {
            Image(systemName: "calendar").foregroundStyle(palette.muted)
            Text("Calendar").font(HearthTypography.control)
            Spacer(minLength: 4)
            Menu {
                if let link = store.calendarLink {
                    Section("Google Calendar") {
                        ForEach(link.writable) { source in
                            Button {
                                sourceID = source.id
                            } label: {
                                if source.id == sourceID { Label(source.name, systemImage: "checkmark") }
                                else { Text(source.name) }
                            }
                        }
                    }
                }
                Button {
                    sourceID = nil
                } label: { Label("On this device", systemImage: sourceID == nil ? "checkmark" : "iphone") }
            } label: {
                HStack(spacing: 6) {
                    if let selectedSource {
                        Circle().fill(palette.eventColors(for: selectedSource.tone).edge).frame(width: 8, height: 8)
                    }
                    Text(sourceID == nil ? "On this device" : selectedSource?.name ?? "Unavailable")
                        .lineLimit(1).truncationMode(.middle)
                    if original == nil && store.calendarLink?.writable.isEmpty == false {
                        Image(systemName: "chevron.up.chevron.down").font(.caption)
                    }
                }
                .font(HearthTypography.controlBold)
                .frame(minHeight: 44)
            }
            .disabled(original != nil || store.calendarLink?.writable.isEmpty != false)
            .accessibilityIdentifier("eventDestination")
        }
        .foregroundStyle(palette.ink)
        .padding(.horizontal, 14)
        .padding(.vertical, 4)
        .hearthCard(cornerRadius: 12)
    }

    private var dates: some View {
        VStack(spacing: 0) {
            if sourceID != nil && original == nil {
                Toggle("All day", isOn: $allDay).tint(palette.sendEmerald).padding(.vertical, 10)
                Divider()
            }
            DatePicker("Date", selection: $eventDate, displayedComponents: .date)
                .padding(.vertical, 10)
            if !allDay {
                Divider()
                DatePicker("Starts", selection: $eventDate, displayedComponents: .hourAndMinute)
                    .padding(.vertical, 10)
            }
            if sourceID != nil {
                Divider()
                if allDay {
                    DatePicker("Through", selection: $endDate, in: calendar.startOfDay(for: eventDate)...,
                               displayedComponents: .date).padding(.vertical, 10)
                } else {
                    DatePicker("Ends", selection: $endDate, displayedComponents: [.date, .hourAndMinute])
                        .padding(.vertical, 10)
                }
            }
        }
        .font(HearthTypography.control)
        .foregroundStyle(palette.ink)
        .padding(.horizontal, 14)
        .hearthCard(cornerRadius: 12)
    }

    private func textField(_ label: String, text: Binding<String>) -> some View {
        TextField(label, text: text)
            .font(HearthTypography.body)
            .foregroundStyle(palette.ink)
            .padding(13)
            .background(palette.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(palette.line, lineWidth: 1) }
    }

    private var duration: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("DURATION").font(HearthTypography.caption).tracking(1.0).foregroundStyle(palette.muted)
            HStack(spacing: 8) {
                ForEach([30, 45, 60, 90], id: \.self) { mins in
                    Button("\(mins) min") { durationMinutes = mins }
                        .buttonStyle(HearthChipButtonStyle(isSelected: durationMinutes == mins, palette: palette))
                }
            }
        }
    }

    private var sampleCalendars: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("CALENDAR").font(HearthTypography.caption).tracking(1.0).foregroundStyle(palette.muted)
            HStack(spacing: 8) {
                ForEach(["Personal", "Studio"], id: \.self) { name in
                    Button(name) { calendarName = name }
                        .buttonStyle(HearthChipButtonStyle(isSelected: calendarName == name, palette: palette))
                }
            }
        }
    }

    private var footnote: String {
        if !store.connected { return "This event stays in your sample calendar until you reset or restart." }
        if sourceID == nil { return "Saved only on this device. This event won’t be uploaded to Google." }
        if original?.google?.recurring == true { return "Changes apply to this occurrence only in Google Calendar." }
        return "Saves to Google Calendar. No guests will be invited."
    }

    private var submit: some View {
        VStack(spacing: 8) {
            if let validationError {
                Text(validationError).font(HearthTypography.control).foregroundStyle(palette.danger)
                    .accessibilityIdentifier("eventValidation")
            }
            Button(saving ? "Saving…" : (original == nil ? "Add event" : "Save changes")) { saveEvent() }
                .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                .disabled(saving || (sourceID != nil && selectedSource == nil))
                .accessibilityIdentifier("addEventSubmitButton")
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(palette.paper)
        .overlay(alignment: .top) { Divider() }
    }

    private func saveEvent(allowOverlap: Bool = false) {
        guard !saving else { return }
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let place = location.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { validationError = "Enter an event title."; return }
        guard let sourceID else {
            validationError = store.addEvent(title: name, startDate: eventDate, durationMinutes: durationMinutes,
                location: place.isEmpty ? nil : place, calendarName: store.connected ? "On this device" : calendarName)
            if validationError == nil { finish() }
            return
        }
        let start = allDay ? calendar.startOfDay(for: eventDate) : eventDate
        let end = allDay ? calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: endDate))! : endDate
        guard end > start else { validationError = "Choose an end after the start."; return }
        if !allowOverlap && !allDay && store.calendarEvents.contains(where: {
            $0.id != original?.id && $0.blocksTime && $0.startDate < end && $0.endDate > start
        }) {
            confirmOverlap = true
            return
        }
        let input = GoogleEventInput(title: name, start: start, end: end, location: place, allDay: allDay)
        saving = true
        Task {
            validationError = await store.applyCalendarEdit(.save(input, creationID: creationID, replacing: original),
                                                            sourceID: sourceID)
            saving = false
            if validationError == nil { finish() }
        }
    }

    private func finish() {
        if original == nil && store.activeTab != .split { store.selectPrimaryTab(.calendar) }
        dismiss()
    }
}
