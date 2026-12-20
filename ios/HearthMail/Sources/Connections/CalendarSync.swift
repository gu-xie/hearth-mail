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
    var calendarLink: CalendarLink? {
        // Combine all connected accounts' calendar links when multiple Gmail accounts are connected.
        let activeLinks = connections.compactMap(\.calendarLink)
        guard !activeLinks.isEmpty else { return nil }
        if activeLinks.count == 1 { return activeLinks[0] }
        let sources = activeLinks.flatMap(\.sources)
        let selectedIDs = activeLinks.reduce(into: Set<String>()) { $0.formUnion($1.selectedIDs) }
        let failed = activeLinks.reduce(into: Set<String>()) { $0.formUnion($1.failedSourceIDs ?? []) }
        let newestSync = activeLinks.map(\.lastSync).max() ?? Date()
        return CalendarLink(
            sources: sources,
            selectedIDs: selectedIDs,
            window: activeLinks[0].window,
            lastSync: newestSync,
            failedSourceIDs: failed.isEmpty ? nil : failed
        )
    }

    var calendarBusy: Bool {
        connections.contains { $0.calendarBusy || $0.calendarWriting }
    }

    var anyCalendarAuthorizing: Bool {
        connections.contains(where: \.calendarAuthorizing)
    }

    var anyCalendarWriting: Bool {
        connections.contains(where: \.calendarWriting)
    }

    var calendarProblem: ConnectionError? {
        connections.compactMap(\.calendarProblem).first
    }

    func stopCalendarRead() {
        calendarGeneration = UUID()
        calendarWorker?.cancel()
        calendarWorker = nil
        for idx in connections.indices {
            connections[idx].calendarBusy = false
            connections[idx].calendarAuthorizing = false
        }
    }

    func loadVisibleCalendar() {
        guard let link = calendarLink, !link.covers(selectedDate), connection?.requiresSetup == false else { return }
        refreshCalendar()
    }

    /// Unified connect automatically syncs primary calendars for every connected Google account
    /// without requiring a second opt-in click, while still respecting explicit user opt-out
    /// (`calendarDisabledByUser`) and never escalating OAuth scopes during background refresh.
    func refreshCalendar(requestAccess: Bool = false, selecting selection: Set<String>? = nil, accountID: String? = nil) {
        guard !connections.isEmpty else { return }
        if connections.allSatisfy(\.disconnectPending) {
            connection?.calendarProblem = .storage
            return
        }
        guard !anyCalendarWriting, calendarWorker == nil,
              !requestAccess || !signingIn else { return }

        let targetIndices: [Int]
        if let accountID {
            targetIndices = connections.indices.filter {
                connections[$0].account.id == accountID || connections[$0].account.mailboxID == accountID
            }
        } else {
            targetIndices = connections.indices.filter { idx in
                let conn = connections[idx]
                if conn.disconnectPending { return false }
                if requestAccess { return true }
                return !conn.calendarDisabledByUser
            }
        }
        guard !targetIndices.isEmpty else { return }

        let generation = UUID()
        calendarGeneration = generation
        let date = selectedDate
        let calendar = activeCalendar
        let window = CalendarLink.window(around: date, calendar: calendar)
        let targetAccounts = targetIndices.map { connections[$0].account }

        for idx in targetIndices {
            connections[idx].calendarProblem = nil
            connections[idx].calendarBusy = true
            connections[idx].calendarAuthorizing = requestAccess
            if requestAccess {
                connections[idx].calendarDisabledByUser = false
            }
        }

        calendarWorker = Task { [weak self] in
            guard let self else { return }
            defer {
                if generation == self.calendarGeneration {
                    for idx in self.connections.indices {
                        self.connections[idx].calendarBusy = false
                        self.connections[idx].calendarAuthorizing = false
                    }
                    self.calendarWorker = nil
                    if self.calendarProblem == nil && self.selectedDate != date {
                        self.loadVisibleCalendar()
                    }
                }
            }
            for account in targetAccounts {
                if Task.isCancelled || generation != self.calendarGeneration { return }
                await self.refreshCalendarForAccount(
                    account,
                    generation: generation,
                    requestAccess: requestAccess,
                    selection: selection,
                    window: window,
                    calendar: calendar
                )
            }
        }
    }

    private func refreshCalendarForAccount(
        _ account: GoogleAccount,
        generation: UUID,
        requestAccess: Bool,
        selection: Set<String>?,
        window: DateInterval,
        calendar: Calendar
    ) async {
        guard let session = connection(forGoogleID: account.id), !session.disconnectPending else { return }
        let ownerTag: String? = connections.count > 1 ? account.id : nil
        do {
            let token = try await services.auth.calendarToken(for: account, requestAccess: requestAccess)
            try Task.checkCancellation()
            guard generation == calendarGeneration, connection(forGoogleID: account.id) != nil else { return }
            mutateConnection(forGoogleID: account.id) { $0.calendarAuthorizing = false }
            noteRequest("Google Calendar", "Refresh calendar list and selected schedules")
            let client = services.calendars
            let sources = try await client.sources(token: token, accountID: ownerTag)
            try Task.checkCancellation()
            let initial = Set(sources.filter(\.primary).map(\.id))
            let requested = selection ?? session.calendarLink?.selectedIDs ?? initial
            let selected = requested.intersection(sources.map(\.id))
            var fresh: [CalendarEvent] = []
            var failedSources: Set<String> = []
            var firstFailure: ConnectionError?
            var succeededCount = 0
            for source in sources where selected.contains(source.id) {
                try Task.checkCancellation()
                do {
                    fresh += try await client.events(in: source, window: window, token: token, calendar: calendar)
                    succeededCount += 1
                } catch is CancellationError {
                    throw CancellationError()
                } catch {
                    let reason = error as? ConnectionError ?? .unavailable
                    if reason == .expired || reason == .wrongAccount || reason == .calendarPermission {
                        throw reason
                    }
                    failedSources.insert(source.id)
                    if firstFailure == nil { firstFailure = reason }
                }
            }
            try Task.checkCancellation()
            guard generation == calendarGeneration, connection(forGoogleID: account.id) != nil else { return }
            if !selected.isEmpty && succeededCount == 0, let firstFailure {
                throw firstFailure
            }
            let isSameAccountEvent: (CalendarEvent) -> Bool = { event in
                guard let ref = event.google else { return false }
                if let refOwner = ref.accountID {
                    return refOwner == account.id
                }
                return account.id == self.connections.first?.account.id
            }
            let preservedOther = calendarEvents.filter { !isSameAccountEvent($0) }
            let preservedFailed = calendarEvents.filter { event in
                guard isSameAccountEvent(event), let sourceID = event.google?.sourceID else { return false }
                return failedSources.contains(sourceID)
            }
            calendarEvents = preservedOther + preservedFailed + fresh
            mutateConnection(forGoogleID: account.id) {
                $0.calendarLink = CalendarLink(
                    sources: sources,
                    selectedIDs: selected,
                    window: window,
                    lastSync: Date(),
                    failedSourceIDs: failedSources.isEmpty ? nil : failedSources
                )
                $0.calendarProblem = firstFailure
                $0.calendarDisabledByUser = false
            }
            guard persistMailbox() else { throw ConnectionError.storage }
            validateSelectedEvent()
        } catch is CancellationError { return }
        catch {
            guard generation == calendarGeneration else { return }
            calendarFailure(error, forGoogleID: account.id)
        }
    }

    func turnOffCalendar(accountID: String? = nil) {
        guard !anyCalendarAuthorizing, !anyCalendarWriting else { return }
        stopCalendarRead()
        if let accountID, let target = connection(forAccountID: accountID) {
            mutateConnection(forGoogleID: target.account.id) {
                $0.calendarLink = nil
                $0.calendarProblem = nil
                $0.calendarDisabledByUser = true
            }
            calendarEvents.removeAll { event in
                guard let ref = event.google else { return false }
                return (ref.accountID ?? connections.first?.account.id) == target.account.id
            }
        } else {
            for idx in connections.indices {
                connections[idx].calendarLink = nil
                connections[idx].calendarProblem = nil
                connections[idx].calendarDisabledByUser = true
            }
            calendarEvents.removeAll { $0.google != nil }
        }
        guard persistMailbox() else { connection?.calendarProblem = .storage; return }
        validateSelectedEvent()
    }

    private func validateSelectedEvent() {
        if let selectedEventId, event(byId: selectedEventId) == nil { self.selectedEventId = nil }
    }

    private func calendarFailure(_ error: Error, forGoogleID googleID: String) {
        let reason = error as? ConnectionError ?? .unavailable
        mutateConnection(forGoogleID: googleID) {
            $0.calendarProblem = reason == .cancelled ? nil : reason
            if reason == .expired || reason == .wrongAccount { $0.problem = reason }
        }
    }

    /// Require an explicit edit from a visible event or editor. Reads can be
    /// superseded by writes, never the reverse. No offline write queue.
    func applyCalendarEdit(_ edit: CalendarEdit, sourceID: String, accountID: String? = nil) async -> String? {
        guard !connections.isEmpty else {
            return ConnectionError.calendarForbidden.localizedDescription
        }
        let matchingPair: (MailConnection, GoogleCalendarSource)? = {
            if let accountID, let conn = connection(forAccountID: accountID),
               let src = conn.calendarLink?.writable.first(where: { $0.id == sourceID }) {
                return (conn, src)
            }
            if let refAccount = edit.original?.google?.accountID,
               let conn = connection(forGoogleID: refAccount),
               let src = conn.calendarLink?.writable.first(where: { $0.id == sourceID }) {
                return (conn, src)
            }
            for conn in connections {
                if let src = conn.calendarLink?.writable.first(where: { $0.id == sourceID }) {
                    return (conn, src)
                }
            }
            return nil
        }()
        guard let (current, source) = matchingPair else {
            if connections.contains(where: \.disconnectPending) {
                connection?.calendarProblem = .storage
                return ConnectionError.storage.localizedDescription
            }
            return ConnectionError.calendarForbidden.localizedDescription
        }
        if current.disconnectPending {
            mutateConnection(forGoogleID: current.account.id) { $0.calendarProblem = .storage }
            return ConnectionError.storage.localizedDescription
        }
        guard !current.calendarWriting, !current.calendarAuthorizing, !signingIn else {
            return ConnectionError.calendarForbidden.localizedDescription
        }
        if let original = edit.original {
            guard let reference = original.google, reference.sourceID == source.id,
                  event(byId: original.id)?.google?.etag == reference.etag else {
                return ConnectionError.calendarConflict.localizedDescription
            }
        }
        stopCalendarRead()
        mutateConnection(forGoogleID: current.account.id) { $0.calendarWriting = true }
        let generation = syncGeneration
        var refresh = false
        defer {
            if generation == syncGeneration {
                mutateConnection(forGoogleID: current.account.id) { $0.calendarWriting = false }
                if refresh { refreshCalendar(accountID: current.account.id) }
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
            let calendar = activeCalendar
            switch edit {
            case .save(let input, let id, let old):
                updated = try await client.save(input, in: source, creationID: id, replacing: old?.google,
                                                token: token, calendar: calendar)
            case .delete(let event):
                guard let ref = event.google else { throw ConnectionError.calendarForbidden }
                try await client.delete(ref, in: source, token: token)
                updated = nil
            case .respond(let event, let status):
                guard let ref = event.google else { throw ConnectionError.calendarForbidden }
                updated = try await client.respond(status, to: ref, in: source, token: token, calendar: calendar)
            }
            guard generation == syncGeneration else { throw ConnectionError.wrongAccount }
            calendarEvents.removeAll { $0.id == edit.original?.id || $0.id == updated?.id }
            if let updated { calendarEvents.append(updated) }
            mutateConnection(forGoogleID: current.account.id) { $0.calendarProblem = nil }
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
            calendarFailure(error, forGoogleID: current.account.id)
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
