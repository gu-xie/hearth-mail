import SwiftUI

/// Mailboxes drawer/sheet: switch accounts (All, Personal, Studio),
/// browse folders with live counts, live search, and resume saved drafts into Compose.
public struct MailboxesView: View {
    @MainActor static var requestSearchFocus: Bool = false

    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var searchQuery: String = ""
    @State private var searchUnreadOnly: Bool = false
    @State private var searchStarredOnly: Bool = false
    @State private var selectedFolder: MailboxFolder? = nil
    @State private var previewDraft: DraftMessage? = nil
    @State private var previewIsScheduled: Bool = false
    @FocusState private var searchFocused: Bool

    public init() {}

    public var body: some View {
        NavigationStack {
            mailboxHomeView
                .background(palette.paper.ignoresSafeArea())
                .navigationTitle("Mailboxes")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Done") { dismiss() }
                            .font(HearthTypography.control)
                            .foregroundStyle(palette.ink)
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            HearthHaptics.tap()
                            store.startNewDraft()
                        } label: {
                            Image(systemName: "square.and.pencil")
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(palette.ink)
                        }
                        .accessibilityLabel("Compose")
                    }
                }
                .navigationDestination(item: $selectedFolder) { folder in
                    folderDetailView(folder)
                        .background(palette.paper.ignoresSafeArea())
                        .navigationTitle(folder.displayName)
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button {
                                    HearthHaptics.tap()
                                    store.startNewDraft()
                                } label: {
                                    Image(systemName: "square.and.pencil")
                                        .font(.system(size: 16, weight: .medium))
                                        .foregroundStyle(palette.ink)
                                }
                                .accessibilityLabel("Compose")
                            }
                        }
                }
                .sheet(item: $previewDraft) { draft in
                    DraftPreviewSheet(draft: draft, isScheduled: previewIsScheduled) {
                        previewDraft = nil
                        store.unscheduleDraft(id: draft.id)
                    }
                    .hearthSheetChrome(store: store)
                }
                .onAppear {
                    if Self.requestSearchFocus {
                        Self.requestSearchFocus = false
                        searchFocused = true
                    }
                }
        }
        .presentationDragIndicator(.visible)
    }

    // MARK: - Home (Accounts + Live Search + Folders)

    private var mailboxHomeView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                searchBar(placeholder: "Search mail & drafts")

                if store.accounts.count > 1 {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            accountChip(title: "All", accountId: nil)
                            ForEach(store.accounts) { account in
                                accountChip(title: account.name, accountId: account.id)
                            }
                        }
                    }
                }
                if store.connected {
                    Text("Search covers downloaded conversations and local drafts across all connected Gmail accounts.")
                        .font(.footnote).foregroundStyle(palette.muted)
                }
                if !trimmedQuery.isEmpty || searchUnreadOnly || searchStarredOnly {
                    searchFilterChips
                    globalSearchResults
                } else {
                    foldersSection
                    accountsDetailSection
                    settingsShortcutRow
                }
            }
            .padding(18)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private func accountChip(title: String, accountId: String?) -> some View {
        let isSelected = store.selectedAccountId == accountId
        return Button {
            withAnimation(.easeOut(duration: 0.16)) {
                store.selectedAccountId = accountId
            }
        } label: {
            HStack(spacing: 5) {
                if isSelected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 10, weight: .bold))
                }
                Text(title)
            }
        }
        .buttonStyle(HearthChipButtonStyle(isSelected: isSelected, palette: palette))
    }

    private var visibleFolders: [MailboxFolder] {
        MailboxFolder.allCases.filter { !store.connected || $0 != .scheduled }
    }

    private var foldersSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption(selectedAccountTitle.uppercased())

            VStack(spacing: 0) {
                ForEach(Array(visibleFolders.enumerated()), id: \.element.id) { idx, folder in
                    let count = store.folderCount(folder, accountId: store.selectedAccountId)
                    Button {
                        HearthHaptics.tap()
                        if folder == .inbox {
                            store.closeThread()
                            store.selectPrimaryTab(.inbox)
                            store.selectedInboxFilter = .all
                            dismiss()
                        } else {
                            searchQuery = ""
                            selectedFolder = folder
                        }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: folder.systemImage)
                                .font(.system(size: 15))
                                .foregroundStyle(palette.muted)
                                .frame(width: 22)

                            Text(folder.displayName)
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.ink)

                            Spacer()

                            if count > 0 {
                                Text("\(count)")
                                    .font(HearthTypography.timestamp)
                                    .foregroundStyle(palette.muted)
                            }

                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(palette.muted)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 13)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("folder_\(folder.rawValue)")

                    if idx < visibleFolders.count - 1 {
                        Divider().overlay(palette.line).padding(.leading, 48)
                    }
                }
            }
            .hearthCard(cornerRadius: 16)
        }
    }

    private var accountsDetailSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption("ACCOUNTS")

            VStack(spacing: 0) {
                ForEach(Array(store.accounts.enumerated()), id: \.element.id) { idx, account in
                    let count = store.folderCount(.inbox, accountId: account.id)
                    Button {
                        store.selectedAccountId = account.id
                        store.selectedInboxFilter = .all
                        store.selectedThreadId = nil
                        store.selectPrimaryTab(.inbox)
                        dismiss()
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(account.name)
                                    .font(HearthTypography.senderName)
                                    .foregroundStyle(palette.ink)
                                Text("\(account.provider) · \(account.email)")
                                    .font(HearthTypography.timestamp)
                                    .foregroundStyle(palette.muted)
                            }
                            Spacer()
                            Text("\(count)")
                                .font(HearthTypography.timestamp)
                                .foregroundStyle(palette.muted)
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(palette.muted)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if idx < store.accounts.count - 1 || (store.connected && store.services.auth.available) {
                        Divider().overlay(palette.line).padding(.leading, 14)
                    }
                }
                if store.connected && store.services.auth.available {
                    Button {
                        Task { _ = await store.addGoogleAccount() }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "plus.circle.fill")
                                .font(.system(size: 16))
                                .foregroundStyle(palette.ember)
                            Text("Add another Gmail account")
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.ink)
                            Spacer()
                            if store.signingIn {
                                ProgressView().controlSize(.small)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(store.signingIn || store.anyCalendarAuthorizing)
                    .accessibilityIdentifier("mailboxesAddGmailAccount")
                }
            }
            .hearthCard(cornerRadius: 16)
        }
    }

    private var settingsShortcutRow: some View {
        Button {
            store.presentedSheet = .settings
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "gearshape")
                    .font(.system(size: 15))
                    .foregroundStyle(palette.muted)
                    .frame(width: 22)
                Text("Settings & Privacy")
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.ink)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.muted)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 13)
            .hearthCard(cornerRadius: 16)
        }
        .buttonStyle(.plain)
    }

    // MARK: - Live Global Search Results

    private var searchFilterChips: some View {
        HStack(spacing: 8) {
            Button {
                searchUnreadOnly.toggle()
            } label: {
                Label("Unread", systemImage: "envelope.badge")
            }
            .buttonStyle(HearthChipButtonStyle(isSelected: searchUnreadOnly, palette: palette))
            .accessibilityIdentifier("searchFilterUnread")

            Button {
                searchStarredOnly.toggle()
            } label: {
                Label("Starred", systemImage: "star")
            }
            .buttonStyle(HearthChipButtonStyle(isSelected: searchStarredOnly, palette: palette))
            .accessibilityIdentifier("searchFilterStarred")

            Spacer()

            if searchUnreadOnly || searchStarredOnly {
                Button("Clear") {
                    searchUnreadOnly = false
                    searchStarredOnly = false
                }
                .font(HearthTypography.chip)
                .foregroundStyle(palette.muted)
            }
        }
    }

    private func threadMatchesSearch(_ thread: MailThread, query q: String) -> Bool {
        if searchUnreadOnly && !thread.isUnread { return false }
        if searchStarredOnly && !thread.isStarred { return false }
        guard !q.isEmpty else { return true }
        if thread.senderName.lowercased().contains(q) ||
            thread.senderEmail.lowercased().contains(q) ||
            thread.subject.lowercased().contains(q) ||
            thread.preview.lowercased().contains(q) ||
            thread.category.displayName.lowercased().contains(q) {
            return true
        }
        return thread.messages.contains { msg in
            msg.senderName.lowercased().contains(q) ||
            msg.senderEmail.lowercased().contains(q) ||
            msg.body.lowercased().contains(q)
        }
    }

    private func draftMatchesSearch(_ draft: DraftMessage, query q: String) -> Bool {
        if searchUnreadOnly || searchStarredOnly { return false }
        guard !q.isEmpty else { return true }
        return draft.subject.lowercased().contains(q) ||
            draft.to.lowercased().contains(q) ||
            draft.cc.lowercased().contains(q) ||
            draft.bcc.lowercased().contains(q) ||
            draft.plainBody.lowercased().contains(q)
    }

    private var globalSearchResults: some View {
        let q = trimmedQuery.lowercased()
        let matchingThreads = store.threads.filter { thread in
            (store.selectedAccountId == nil || thread.accountId == store.selectedAccountId) &&
            threadMatchesSearch(thread, query: q)
        }
        let matchingDrafts = store.drafts(in: .drafts, accountId: store.selectedAccountId).filter { draft in
            draftMatchesSearch(draft, query: q)
        }

        return VStack(alignment: .leading, spacing: 14) {
            sectionCaption("\(matchingThreads.count) CONVERSATIONS")

            if matchingThreads.isEmpty && matchingDrafts.isEmpty {
                Text(trimmedQuery.isEmpty ? "No matching conversations." : "No matches for “\(trimmedQuery)”.")
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.muted)
                    .padding(.vertical, 16)
            } else {
                if !matchingThreads.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(Array(matchingThreads.enumerated()), id: \.element.id) { idx, thread in
                            threadListRow(thread)
                            if idx < matchingThreads.count - 1 {
                                Divider().overlay(palette.line).padding(.leading, 14)
                            }
                        }
                    }
                    .hearthCard(cornerRadius: 16)
                }

                if !matchingDrafts.isEmpty {
                    sectionCaption("\(matchingDrafts.count) DRAFTS")
                    VStack(spacing: 0) {
                        ForEach(Array(matchingDrafts.enumerated()), id: \.element.id) { idx, draft in
                            draftListRow(draft, folder: .drafts)
                            if idx < matchingDrafts.count - 1 {
                                Divider().overlay(palette.line).padding(.leading, 14)
                            }
                        }
                    }
                    .hearthCard(cornerRadius: 16)
                }
            }
        }
    }

    // MARK: - Folder Detail View

    private func folderDetailView(_ folder: MailboxFolder) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                searchBar(placeholder: "Search \(folder.displayName.lowercased())")

                switch folder {
                case .drafts, .scheduled, .sent:
                    let items = filteredDrafts(in: folder)
                    if items.isEmpty {
                        emptyFolderMessage(folder)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(items.enumerated()), id: \.element.id) { idx, draft in
                                draftListRow(draft, folder: folder)
                                if idx < items.count - 1 {
                                    Divider().overlay(palette.line).padding(.leading, 14)
                                }
                            }
                        }
                        .hearthCard(cornerRadius: 16)
                    }

                default:
                    let items = filteredThreads(in: folder)
                    if items.isEmpty {
                        emptyFolderMessage(folder)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(items.enumerated()), id: \.element.id) { idx, thread in
                                threadListRow(thread)
                                if idx < items.count - 1 {
                                    Divider().overlay(palette.line).padding(.leading, 14)
                                }
                            }
                        }
                        .hearthCard(cornerRadius: 16)
                    }
                }
            }
            .padding(18)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private func filteredThreads(in folder: MailboxFolder) -> [MailThread] {
        let base = store.threads(in: folder, accountId: store.selectedAccountId)
        guard !trimmedQuery.isEmpty else { return base }
        let q = trimmedQuery.lowercased()
        return base.filter {
            $0.senderName.lowercased().contains(q) ||
            $0.senderEmail.lowercased().contains(q) ||
            $0.subject.lowercased().contains(q) ||
            $0.preview.lowercased().contains(q) ||
            $0.messages.contains { $0.body.lowercased().contains(q) }
        }
    }

    private func filteredDrafts(in folder: MailboxFolder) -> [DraftMessage] {
        let base = store.drafts(in: folder, accountId: store.selectedAccountId)
        guard !trimmedQuery.isEmpty else { return base }
        let q = trimmedQuery.lowercased()
        return base.filter {
            $0.subject.lowercased().contains(q) ||
            $0.to.lowercased().contains(q) ||
            $0.cc.lowercased().contains(q) ||
            $0.bcc.lowercased().contains(q) ||
            $0.plainBody.lowercased().contains(q)
        }
    }

    private func threadListRow(_ thread: MailThread) -> some View {
        Button {
            HearthHaptics.tap()
            store.selectPrimaryTab(.inbox)
            store.openThread(thread.id)
            dismiss()
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(thread.senderName)
                        .font(HearthTypography.senderName)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer()
                    if let snoozed = thread.snoozedUntil {
                        HearthTagView(snoozed)
                    } else {
                        Text(thread.timestampLabel)
                            .font(HearthTypography.timestamp)
                            .foregroundStyle(palette.muted)
                    }
                }
                Text(thread.subject)
                    .font(HearthTypography.rowSubject)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Text(thread.preview)
                    .font(HearthTypography.rowPreview)
                    .foregroundStyle(palette.muted)
                    .lineLimit(1)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func draftListRow(_ draft: DraftMessage, folder: MailboxFolder) -> some View {
        Button {
            if folder == .drafts {
                store.openDraft(draft)
            } else {
                previewIsScheduled = (folder == .scheduled)
                previewDraft = draft
            }
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(draft.subject.isEmpty ? "No subject" : draft.subject)
                        .font(HearthTypography.rowSubject)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer()
                    if let when = draft.scheduledFor {
                        HearthTagView(when)
                    } else if folder == .drafts {
                        HearthTagView("Resume")
                    }
                }
                Text(draft.to.isEmpty ? "No recipient" : "To \(draft.to)")
                    .font(HearthTypography.timestamp)
                    .foregroundStyle(palette.muted)
                    .lineLimit(1)
                if !draft.plainBody.isEmpty {
                    Text(draft.plainBody)
                        .font(HearthTypography.rowPreview)
                        .foregroundStyle(palette.muted)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func emptyFolderMessage(_ folder: MailboxFolder) -> some View {
        VStack(spacing: 10) {
            Image(systemName: folder.systemImage)
                .font(.system(size: 30, weight: .light))
                .foregroundStyle(palette.muted)
            Text("Nothing in \(folder.displayName) yet.")
                .font(HearthTypography.body)
                .foregroundStyle(palette.muted)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
    }

    // MARK: - Helpers

    private func searchBar(placeholder: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 14))
                .foregroundStyle(palette.muted)
            TextField(placeholder, text: $searchQuery)
                .font(HearthTypography.body)
                .foregroundStyle(palette.ink)
                .focused($searchFocused)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier("mailboxSearchField")
            if !searchQuery.isEmpty {
                Button {
                    searchQuery = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 14))
                        .foregroundStyle(palette.muted)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .hearthCard(cornerRadius: 12)
    }

    private func sectionCaption(_ title: String) -> some View {
        Text(title)
            .font(HearthTypography.caption)
            .foregroundStyle(palette.muted)
            .tracking(1.1)
            .padding(.leading, 4)
    }

    private var selectedAccountTitle: String {
        if let id = store.selectedAccountId,
           let account = store.accounts.first(where: { $0.id == id }) {
            return account.name
        }
        return "All accounts"
    }

    private var trimmedQuery: String {
        searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

private struct DraftPreviewSheet: View {
    let draft: DraftMessage
    let isScheduled: Bool
    let onMoveToDrafts: () -> Void

    @Environment(\.hearthPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(draft.subject.isEmpty ? "No subject" : draft.subject)
                        .font(HearthTypography.conversationSubject)
                        .foregroundStyle(palette.ink)

                    Text("To \(draft.to.isEmpty ? "No recipient" : draft.to)")
                        .font(HearthTypography.timestamp)
                        .foregroundStyle(palette.muted)

                    if let when = draft.scheduledFor {
                        HearthTagView("Scheduled · \(when)")
                    }

                    Text(draft.plainBody.isEmpty ? "(Empty message)" : draft.plainBody)
                        .font(HearthTypography.letterBody())
                        .foregroundStyle(palette.ink)
                        .padding(.top, 6)

                    if !draft.attachments.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(draft.attachments, id: \.self) { file in
                                HearthTagView(file)
                            }
                        }
                    }

                    if isScheduled {
                        Button("Move to drafts", action: onMoveToDrafts)
                            .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                            .padding(.top, 12)
                    }
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(palette.paper.ignoresSafeArea())
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close") { dismiss() }
                        .font(HearthTypography.control)
                        .foregroundStyle(palette.ink)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
