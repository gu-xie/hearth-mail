import Foundation

enum CalendarEdit {
    case save(GoogleEventInput, creationID: UUID, replacing: CalendarEvent?)
    case delete(CalendarEvent)
    case respond(CalendarEvent, EventInvitationStatus)

    var original: CalendarEvent? {
        switch self {
        case .save(_, _, let event): event
        case .delete(let event), .respond(let event, _): event
        }
    }

    var description: String {
        switch self {
        case .save(_, _, let event): event == nil ? "Add event" : "Update event"
        case .delete: "Delete event"
        case .respond: "Respond to invitation"
        }
    }
}

extension HearthAppStore {
    var calendarLink: CalendarLink? { connection?.calendarLink }
    var calendarBusy: Bool { connection?.calendarBusy == true || connection?.calendarWriting == true }

    func stopCalendarRead() {
        calendarGeneration = UUID()
        calendarWorker?.cancel()
        calendarWorker = nil
        connection?.calendarBusy = false
        connection?.calendarAuthorizing = false
    }

    func loadVisibleCalendar() {
        guard let link = calendarLink, !link.covers(selectedDate), connection?.requiresSetup == false else { return }
        refreshCalendar()
    }

    /// The first request is always an explicit opt-in. Sync never opens OAuth
    /// or inherits new subscriptions from Google without the user's selection.
    func refreshCalendar(requestAccess: Bool = false, selecting selection: Set<String>? = nil) {
        guard let session = connection, session.calendarLink != nil || requestAccess,
              !session.calendarWriting, calendarWorker == nil,
              !requestAccess || !signingIn else { return }
        let account = session.account
        let generation = UUID()
        calendarGeneration = generation
        let date = selectedDate
        let window = CalendarLink.window(around: date)
        connection?.calendarProblem = nil
        connection?.calendarBusy = true
        connection?.calendarAuthorizing = requestAccess
        calendarWorker = Task { [weak self] in
            guard let self else { return }
            defer {
                if generation == self.calendarGeneration {
                    self.connection?.calendarBusy = false
                    self.connection?.calendarAuthorizing = false
                    self.calendarWorker = nil
                    if self.connection?.calendarProblem == nil && self.selectedDate != date {
                        self.loadVisibleCalendar()
                    }
                }
            }
            do {
                let token = try await self.services.auth.calendarToken(for: account, requestAccess: requestAccess)
                try Task.checkCancellation()
                guard generation == self.calendarGeneration else { return }
                self.connection?.calendarAuthorizing = false
                self.noteRequest("Google Calendar", "Refresh calendar list and selected schedules")
                let client = self.services.calendars
                let sources = try await client.sources(token: token)
                try Task.checkCancellation()
                let initial = Set(sources.filter(\.primary).map(\.id))
                let requested = selection ?? session.calendarLink?.selectedIDs ?? initial
                let selected = requested.intersection(sources.map(\.id))
                var fresh: [CalendarEvent] = []
                for source in sources where selected.contains(source.id) {
                    try Task.checkCancellation()
                    fresh += try await client.events(in: source, window: window, token: token)
                }
                try Task.checkCancellation()
                guard generation == self.calendarGeneration, self.connection?.account.id == account.id else { return }
                // Never mix pages from two refreshes, and never remove local
                // events created while a network request was in flight.
                self.calendarEvents = self.calendarEvents.filter { $0.google == nil } + fresh
                self.connection?.calendarLink = CalendarLink(sources: sources, selectedIDs: selected,
                                                             window: window, lastSync: Date())
                guard self.persistMailbox() else { throw ConnectionError.storage }
                self.validateSelectedEvent()
            } catch is CancellationError { return }
            catch {
                guard generation == self.calendarGeneration else { return }
                self.calendarFailure(error)
            }
        }
    }

    func turnOffCalendar() {
        guard connection?.calendarAuthorizing != true, connection?.calendarWriting != true else { return }
        stopCalendarRead()
        connection?.calendarLink = nil
        connection?.calendarProblem = nil
        calendarEvents.removeAll { $0.google != nil }
        guard persistMailbox() else { connection?.calendarProblem = .storage; return }
        validateSelectedEvent()
    }

    private func validateSelectedEvent() {
        if let selectedEventId, event(byId: selectedEventId) == nil { self.selectedEventId = nil }
    }

    private func calendarFailure(_ error: Error) {
        let reason = error as? ConnectionError ?? .unavailable
        connection?.calendarProblem = reason == .cancelled ? nil : reason
        if reason == .expired || reason == .wrongAccount { connection?.problem = reason }
    }

    /// Require an explicit edit from a visible event or editor. Reads can be
    /// superseded by writes, never the reverse. No offline write queue.
    func applyCalendarEdit(_ edit: CalendarEdit, sourceID: String) async -> String? {
        guard let current = connection, !current.calendarWriting, !current.calendarAuthorizing, !signingIn,
              let source = calendarLink?.writable.first(where: { $0.id == sourceID }) else {
            return ConnectionError.calendarForbidden.localizedDescription
        }
        if let original = edit.original {
            guard let reference = original.google, reference.sourceID == source.id,
                  event(byId: original.id)?.google?.etag == reference.etag else {
                return ConnectionError.calendarConflict.localizedDescription
            }
        }
        stopCalendarRead()
        connection?.calendarWriting = true
        let generation = syncGeneration
        var refresh = false
        defer {
            if generation == syncGeneration {
                connection?.calendarWriting = false
                if refresh { refreshCalendar() }
                else { loadVisibleCalendar() }
            }
        }
        do {
            let token = try await services.auth.calendarToken(for: current.account, requestAccess: false)
            try Task.checkCancellation()
            guard generation == syncGeneration else { throw ConnectionError.wrongAccount }
            let client = services.calendars
            let updated: CalendarEvent?
            noteRequest("Google Calendar", edit.description)
            switch edit {
            case .save(let input, let id, let old):
                updated = try await client.save(input, in: source, creationID: id, replacing: old?.google, token: token)
            case .delete(let event):
                guard let ref = event.google else { throw ConnectionError.calendarForbidden }
                try await client.delete(ref, in: source, token: token)
                updated = nil
            case .respond(let event, let status):
                guard let ref = event.google else { throw ConnectionError.calendarForbidden }
                updated = try await client.respond(status, to: ref, in: source, token: token)
            }
            guard generation == syncGeneration else { throw ConnectionError.wrongAccount }
            calendarEvents.removeAll { $0.id == edit.original?.id || $0.id == updated?.id }
            if let updated { calendarEvents.append(updated) }
            connection?.calendarProblem = nil
            guard persistMailbox() else {
                refresh = true
                showToast("Saved to Google. Refreshing the local copy.", actionLabel: nil)
                return nil
            }
            switch edit {
            case .save:
                if let updated { selectedDate = updated.startDate; selectedEventId = updated.id }
                showToast("Saved to Google Calendar", actionLabel: nil)
            case .delete:
                validateSelectedEvent()
                showToast("Removed from Google Calendar", actionLabel: nil)
            case .respond:
                showToast("Response saved to Google Calendar", actionLabel: nil)
            }
            return nil
        } catch {
            guard generation == syncGeneration else { return ConnectionError.wrongAccount.localizedDescription }
            calendarFailure(error)
            let reason = error as? ConnectionError
            refresh = reason == .calendarConflict || reason == .missing
            if refresh { return ConnectionError.calendarConflict.localizedDescription }
            if reason == .offline || reason == .unavailable || reason == .invalidResponse {
                return "Google didn’t confirm the change. Check your calendar before trying again."
            }
            return ConnectionError.describe(error)
        }
    }
}
