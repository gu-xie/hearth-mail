import SwiftUI

/// Full Compose / Reply / Forward sheet for Hearth Mail iOS.
/// - Rich-text editing with HTML round-trip persistence across Light & Dark modes.
/// - Desktop-parity formatting toolbar & selection-aware Ask AI review panel.
/// - Manual-only Send (`UserInitiatedSend`) with emerald Send button & Undo Send toast.
public struct ComposeView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.dismiss) private var dismiss

    @State private var draft: DraftMessage
    @StateObject private var editorController = RichTextEditorController()

    @State private var showCcBcc: Bool
    @State private var activeProposal: RewriteProposal? = nil
    @State private var aiNotice: String? = nil
    @State private var validationError: String? = nil

    @State private var showLinkSheet: Bool = false
    @State private var linkURLInput: String = ""
    @State private var linkTextInput: String = ""
    @State private var linkError: String? = nil

    @State private var showAttachSheet: Bool = false
    @State private var showSendLaterSheet: Bool = false
    @State private var customScheduleDate: Date = Date().addingTimeInterval(3600 * 3)
    @State private var showDiscardConfirmation: Bool = false

    public init(draft: DraftMessage) {
        _draft = State(initialValue: draft)
        _showCcBcc = State(initialValue: !draft.cc.isEmpty || !draft.bcc.isEmpty)
    }

    private var sheetTitle: String {
        if draft.replyToThreadId != nil {
            return "Reply"
        }
        if draft.subject.hasPrefix("Fwd:") {
            return "Forward"
        }
        return "Compose"
    }

    private var selectedAccount: MailAccount? {
        store.accounts.first { $0.id == draft.accountId } ?? store.accounts.first
    }

    private var contentHorizontalPadding: CGFloat {
        metrics.isNarrowCover ? 12 : 16
    }

    public var body: some View {
        VStack(spacing: 0) {
            topBar

            Divider()
                .overlay(palette.line)

            GeometryReader { geo in
                let isWideDuo = geo.size.width >= 620 || (layoutMode == .duo && geo.size.width >= 540)
                if isWideDuo {
                    duoComposeLayout(totalWidth: geo.size.width)
                } else {
                    compactComposeLayout
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.paper.ignoresSafeArea())
        .sheet(isPresented: $showLinkSheet) {
            insertLinkSheet
                .presentationDetents([.height(270)])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showAttachSheet) {
            sampleAttachmentsSheet
                .presentationDetents([.height(300)])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showSendLaterSheet) {
            sendLaterSheet
                .presentationDetents([.medium])
                .presentationDragIndicator(.visible)
        }
        .confirmationDialog(
            "Discard this draft?",
            isPresented: $showDiscardConfirmation,
            titleVisibility: .visible
        ) {
            Button("Discard draft", role: .destructive) {
                store.discardDraft(id: draft.id)
                dismissCompose()
            }
            Button("Keep writing", role: .cancel) {}
        }
    }

    // MARK: - Duo Two-Column Studio Layout (~62% Editor / ~38% Ask AI Studio)

    private func duoComposeLayout(totalWidth: CGFloat) -> some View {
        let editorColumnWidth = floor(totalWidth * 0.62)

        return HStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if let error = validationError {
                        validationBanner(error)
                            .padding(.horizontal, 18)
                            .padding(.top, 10)
                    }

                    headerFields
                        .padding(.horizontal, 18)

                    Divider()
                        .overlay(palette.line)

                    FormatToolbarView(
                        formatState: editorController.formatState,
                        onCommand: { command in
                            editorController.execute(command)
                        },
                        onRequestLink: {
                            linkURLInput = ""
                            linkTextInput = ""
                            linkError = nil
                            showLinkSheet = true
                        }
                    )
                    .padding(.horizontal, 14)
                    .background(palette.paper)

                    Divider()
                        .overlay(palette.line)

                    RichTextEditorView(
                        controller: editorController,
                        initialPlainText: draft.plainBody,
                        initialHTML: draft.htmlBody,
                        placeholder: "Write a message…",
                        palette: palette,
                        largeText: store.settings.readingTextSize == .large,
                        onContentChange: { plain, html in
                            draft.plainBody = plain
                            draft.htmlBody = html
                            validationError = nil
                        }
                    )
                    .frame(
                        maxWidth: .infinity,
                        minHeight: max(editorController.dynamicHeight, 240),
                        alignment: .topLeading
                    )
                    .padding(.horizontal, 18)

                    if !draft.attachments.isEmpty {
                        attachmentChipsRow
                            .padding(.horizontal, 18)
                            .padding(.bottom, 12)
                    }

                    bottomActionRow
                        .padding(.horizontal, 18)
                        .padding(.top, 16)

                    Button("Discard draft", role: .destructive) {
                        showDiscardConfirmation = true
                    }
                    .font(HearthTypography.control)
                    .foregroundStyle(palette.danger)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 14)
                    .padding(.top, 4)
                    .padding(.bottom, 28)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollDismissesKeyboard(.interactively)
            .frame(width: editorColumnWidth)
            .frame(maxHeight: .infinity)

            Rectangle()
                .fill(palette.line)
                .frame(width: 1)
                .ignoresSafeArea(edges: .bottom)

            ScrollView {
                AskAIPanelView(
                    hasSelection: editorController.hasSelection,
                    hasDraftBody: !draft.plainBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                    proposal: activeProposal,
                    noticeMessage: aiNotice,
                    isDuoStudio: true,
                    onSelectAction: { action in
                        handleAIRequest(action)
                    },
                    onApplyProposal: { proposal in
                        applyAIProposal(proposal)
                    },
                    onKeepOriginal: {
                        activeProposal = nil
                        aiNotice = nil
                    }
                )
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(palette.paper)
        }
        .accessibilityIdentifier("duoComposeWorkspace")
    }

    // MARK: - Compact Stacked Layout

    private var compactComposeLayout: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if let error = validationError {
                    validationBanner(error)
                        .padding(.horizontal, contentHorizontalPadding)
                        .padding(.top, 10)
                }

                headerFields
                    .padding(.leading, contentHorizontalPadding)
                    .padding(
                        .trailing,
                        metrics.hasTrailingCoverCutout ? metrics.topBandTrailingClearance : contentHorizontalPadding
                    )

                Divider()
                    .overlay(palette.line)

                FormatToolbarView(
                    formatState: editorController.formatState,
                    onCommand: { command in
                        editorController.execute(command)
                    },
                    onRequestLink: {
                        linkURLInput = ""
                        linkTextInput = ""
                        linkError = nil
                        showLinkSheet = true
                    }
                )
                .padding(.horizontal, metrics.isNarrowCover ? 8 : 12)
                .background(palette.paper)

                Divider()
                    .overlay(palette.line)

                RichTextEditorView(
                    controller: editorController,
                    initialPlainText: draft.plainBody,
                    initialHTML: draft.htmlBody,
                    placeholder: "Write a message…",
                    palette: palette,
                    largeText: store.settings.readingTextSize == .large,
                    onContentChange: { plain, html in
                        draft.plainBody = plain
                        draft.htmlBody = html
                        validationError = nil
                    }
                )
                .frame(maxWidth: .infinity, minHeight: editorController.dynamicHeight, alignment: .topLeading)
                .padding(.horizontal, contentHorizontalPadding)

                if !draft.attachments.isEmpty {
                    attachmentChipsRow
                        .padding(.horizontal, contentHorizontalPadding)
                        .padding(.bottom, 12)
                }

                AskAIPanelView(
                    hasSelection: editorController.hasSelection,
                    hasDraftBody: !draft.plainBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                    proposal: activeProposal,
                    noticeMessage: aiNotice,
                    isDuoStudio: false,
                    onSelectAction: { action in
                        handleAIRequest(action)
                    },
                    onApplyProposal: { proposal in
                        applyAIProposal(proposal)
                    },
                    onKeepOriginal: {
                        activeProposal = nil
                        aiNotice = nil
                    }
                )
                .padding(.horizontal, contentHorizontalPadding)
                .padding(.top, 4)

                bottomActionRow
                    .padding(.horizontal, contentHorizontalPadding)
                    .padding(.top, 16)

                Button("Discard draft", role: .destructive) {
                    showDiscardConfirmation = true
                }
                .font(HearthTypography.control)
                .foregroundStyle(palette.danger)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
                .padding(.top, 4)
                .padding(.bottom, 28)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    // MARK: - Top Bar

    private var topBar: some View {
        HStack(spacing: 12) {
            Button("Close") {
                if hasUnsavedContent {
                    persistDraftState()
                }
                dismissCompose()
            }
            .font(HearthTypography.control)
            .foregroundStyle(palette.muted)

            Spacer()

            Text(sheetTitle)
                .font(HearthTypography.sectionHeading)
                .foregroundStyle(palette.ink)

            Spacer()

            Button {
                handleSend()
            } label: {
                HStack(spacing: 5) {
                    Text("Send")
                    Image(systemName: "arrow.up")
                        .font(.system(size: 12, weight: .bold))
                }
            }
            .buttonStyle(HearthSendButtonStyle(palette: palette))
            .accessibilityLabel("Send message")
        }
        .padding(.leading, 16)
        .padding(.trailing, metrics.hasTrailingCoverCutout ? metrics.topBandTrailingClearance : 16)
        .padding(.vertical, 12)
        .background(palette.paper)
    }

    // MARK: - Header Fields

    private var headerFields: some View {
        VStack(spacing: 0) {
            // From selector + Cc/Bcc toggle
            HStack(spacing: 10) {
                Text("From")
                    .font(HearthTypography.timestamp)
                    .foregroundStyle(palette.muted)
                    .frame(width: 52, alignment: .leading)

                Menu {
                    ForEach(store.accounts) { account in
                        Button {
                            draft.accountId = account.id
                        } label: {
                            HStack {
                                Text("\(account.name) · \(account.email)")
                                if account.id == draft.accountId {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(selectedAccount.map { "\($0.name) (\($0.email))" } ?? "Personal")
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(palette.muted)
                    }
                }

                Spacer()

                Button(showCcBcc ? "Hide Cc/Bcc" : "Cc / Bcc") {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        showCcBcc.toggle()
                    }
                }
                .font(HearthTypography.timestamp)
                .foregroundStyle(palette.muted)
            }
            .frame(minHeight: 42)

            Divider().overlay(palette.line)

            fieldRow(
                label: "To",
                placeholder: "recipient@example.com",
                text: $draft.to,
                isEmail: true
            )

            if showCcBcc {
                Divider().overlay(palette.line)
                fieldRow(
                    label: "Cc",
                    placeholder: "cc@example.com",
                    text: $draft.cc,
                    isEmail: true
                )

                Divider().overlay(palette.line)
                fieldRow(
                    label: "Bcc",
                    placeholder: "bcc@example.com",
                    text: $draft.bcc,
                    isEmail: true
                )
            }

            Divider().overlay(palette.line)

            fieldRow(
                label: "Subject",
                placeholder: "Subject",
                text: $draft.subject,
                isEmail: false
            )
        }
    }

    @ViewBuilder
    private func fieldRow(
        label: String,
        placeholder: String,
        text: Binding<String>,
        isEmail: Bool
    ) -> some View {
        HStack(spacing: 10) {
            Text(label)
                .font(HearthTypography.timestamp)
                .foregroundStyle(palette.muted)
                .frame(width: 52, alignment: .leading)

            TextField(
                "",
                text: text,
                prompt: Text(placeholder).foregroundStyle(palette.muted)
            )
            .font(HearthTypography.body)
            .foregroundStyle(palette.ink)
            .keyboardType(isEmail ? .emailAddress : .default)
            .textInputAutocapitalization(isEmail ? .never : .sentences)
            .autocorrectionDisabled(isEmail)
            .onChange(of: text.wrappedValue) { _, _ in
                validationError = nil
            }
        }
        .frame(minHeight: 42)
    }

    // MARK: - Attachments & Bottom Tools

    private var attachmentChipsRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(draft.attachments, id: \.self) { filename in
                    HStack(spacing: 6) {
                        Image(systemName: "paperclip")
                            .font(.system(size: 11, weight: .semibold))
                        Text(filename)
                            .font(HearthTypography.chip)
                        Button {
                            draft.attachments.removeAll { $0 == filename }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 10, weight: .bold))
                                .padding(2)
                        }
                        .accessibilityLabel("Remove \(filename)")
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(palette.chip, in: Capsule())
                    .overlay {
                        if palette.isHighContrast {
                            Capsule().strokeBorder(palette.ink, lineWidth: 1)
                        }
                    }
                }
            }
        }
    }

    private var bottomActionRow: some View {
        HStack(spacing: metrics.isNarrowCover ? 6 : 8) {
            toolPill(title: "Attach", systemName: "paperclip") {
                showAttachSheet = true
            }

            toolPill(title: "Send later", systemName: "clock") {
                guard validateBeforeSending() else { return }
                showSendLaterSheet = true
            }

            toolPill(title: "Save draft", systemName: "tray.and.arrow.down") {
                persistDraftState()
                store.showToast("Draft saved", actionLabel: nil, action: .none, duration: 2.2)
                dismissCompose()
            }
        }
    }

    @ViewBuilder
    private func toolPill(
        title: String,
        systemName: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: systemName)
                    .font(.system(size: 12, weight: .medium))
                Text(title)
                    .font(HearthTypography.chip)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .foregroundStyle(palette.ink)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
            .padding(.horizontal, metrics.isNarrowCover ? 6 : 10)
            .background(palette.chip, in: Capsule())
            .overlay {
                if palette.isHighContrast {
                    Capsule().strokeBorder(palette.ink, lineWidth: 1)
                }
            }
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func validationBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.circle")
                .foregroundStyle(palette.danger)
            Text(message)
                .font(HearthTypography.control)
                .foregroundStyle(palette.ink)
            Spacer()
        }
        .padding(10)
        .background(palette.diffRemovedBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    // MARK: - Sub-sheets

    private var insertLinkSheet: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Insert link")
                    .font(HearthTypography.sectionHeading)
                    .foregroundStyle(palette.ink)
                Spacer()
                Button("Close") { showLinkSheet = false }
                    .font(HearthTypography.control)
                    .foregroundStyle(palette.muted)
            }

            TextField(
                "",
                text: $linkURLInput,
                prompt: Text("https://example.com").foregroundStyle(palette.muted)
            )
            .font(HearthTypography.body)
            .foregroundStyle(palette.ink)
            .keyboardType(.URL)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled(true)
            .padding(12)
            .background(palette.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(palette.line, lineWidth: 1)
            }

            if !editorController.hasSelection {
                TextField(
                    "",
                    text: $linkTextInput,
                    prompt: Text("Link text (optional)").foregroundStyle(palette.muted)
                )
                .font(HearthTypography.body)
                .foregroundStyle(palette.ink)
                .padding(12)
                .background(palette.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(palette.line, lineWidth: 1)
                }
            }

            if let err = linkError {
                Text(err)
                    .font(HearthTypography.timestamp)
                    .foregroundStyle(palette.danger)
            }

            Button("Insert") {
                applyLink()
            }
            .buttonStyle(HearthPrimaryButtonStyle(palette: palette))

            Spacer(minLength: 0)
        }
        .padding(20)
        .background(palette.paper.ignoresSafeArea())
    }

    private var sampleAttachmentsSheet: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Sample attachments")
                    .font(HearthTypography.sectionHeading)
                    .foregroundStyle(palette.ink)
                Spacer()
                Button("Done") { showAttachSheet = false }
                    .font(HearthTypography.control)
                    .foregroundStyle(palette.muted)
            }

            Text("Add synthetic demo files to this draft.")
                .font(HearthTypography.timestamp)
                .foregroundStyle(palette.muted)

            VStack(spacing: 0) {
                ForEach(SampleData.sampleAttachments, id: \.self) { filename in
                    let isAttached = draft.attachments.contains(filename)
                    Button {
                        if isAttached {
                            draft.attachments.removeAll { $0 == filename }
                        } else {
                            draft.attachments.append(filename)
                        }
                    } label: {
                        HStack {
                            Image(systemName: "doc")
                                .foregroundStyle(palette.muted)
                            Text(filename)
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.ink)
                            Spacer()
                            Image(systemName: isAttached ? "checkmark.circle.fill" : "plus.circle")
                                .foregroundStyle(isAttached ? palette.sendEmerald : palette.muted)
                        }
                        .padding(.vertical, 12)
                    }
                    .buttonStyle(.plain)

                    if filename != SampleData.sampleAttachments.last {
                        Divider().overlay(palette.line)
                    }
                }
            }
            .padding(.horizontal, 14)
            .hearthCard(cornerRadius: 14)

            Spacer(minLength: 0)
        }
        .padding(20)
        .background(palette.paper.ignoresSafeArea())
    }

    private var sendLaterSheet: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Send later")
                    .font(HearthTypography.sectionHeading)
                    .foregroundStyle(palette.ink)
                Spacer()
                Button("Close") { showSendLaterSheet = false }
                    .font(HearthTypography.control)
                    .foregroundStyle(palette.muted)
            }

            VStack(spacing: 0) {
                ForEach(["Today · 5:00 PM", "Tomorrow · 9:00 AM", "Monday · 8:00 AM"], id: \.self) { preset in
                    Button {
                        scheduleCurrentDraft(for: preset)
                    } label: {
                        HStack {
                            Image(systemName: "clock")
                                .foregroundStyle(palette.muted)
                            Text(preset)
                                .font(HearthTypography.body)
                                .foregroundStyle(palette.ink)
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(palette.muted)
                        }
                        .padding(.vertical, 13)
                    }
                    .buttonStyle(.plain)

                    Divider().overlay(palette.line)
                }

                HStack {
                    DatePicker(
                        "Custom time",
                        selection: $customScheduleDate,
                        in: Date()...,
                        displayedComponents: [.date, .hourAndMinute]
                    )
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.ink)
                }
                .padding(.vertical, 8)
            }
            .padding(.horizontal, 14)
            .hearthCard(cornerRadius: 14)

            Button("Schedule for selected time") {
                let fmt = DateFormatter()
                fmt.dateStyle = .medium
                fmt.timeStyle = .short
                scheduleCurrentDraft(for: fmt.string(from: customScheduleDate))
            }
            .buttonStyle(HearthPrimaryButtonStyle(palette: palette))

            Text("Review scheduled messages in Mailboxes before they leave.")
                .font(HearthTypography.timestamp)
                .foregroundStyle(palette.muted)

            Spacer(minLength: 0)
        }
        .padding(20)
        .background(palette.paper.ignoresSafeArea())
    }

    // MARK: - Actions

    private var hasUnsavedContent: Bool {
        !draft.to.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !draft.subject.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !draft.plainBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !draft.attachments.isEmpty
    }

    private func syncDraftFromEditor() {
        let plain = editorController.currentPlainText()
        let html = editorController.currentHTML()
        if !plain.isEmpty || draft.plainBody.isEmpty {
            draft.plainBody = plain
            draft.htmlBody = html.isEmpty ? nil : html
        }
    }

    private func persistDraftState() {
        syncDraftFromEditor()
        store.saveDraft(draft)
    }

    private func validateBeforeSending() -> Bool {
        syncDraftFromEditor()
        guard HearthAppStore.isValidRecipientList(draft.to) else {
            validationError = "Enter a valid recipient address (e.g. maya@example.com)."
            return false
        }
        if !draft.cc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            !HearthAppStore.isValidRecipientList(draft.cc) {
            validationError = "Enter a valid Cc email address."
            return false
        }
        if !draft.bcc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            !HearthAppStore.isValidRecipientList(draft.bcc) {
            validationError = "Enter a valid Bcc email address."
            return false
        }
        if draft.plainBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draft.attachments.isEmpty {
            validationError = "Add a message or attachment before sending."
            return false
        }
        validationError = nil
        return true
    }

    private func handleSend() {
        guard validateBeforeSending() else { return }
        guard let request = UserInitiatedSend(draft: draft, userConfirmedSend: true) else { return }
        if store.send(request) {
            dismissCompose()
        }
    }

    private func scheduleCurrentDraft(for label: String) {
        syncDraftFromEditor()
        showSendLaterSheet = false
        store.scheduleDraft(draft, for: label)
        dismissCompose()
    }

    private func applyLink() {
        let trimmed = linkURLInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        guard lower.hasPrefix("https://") || lower.hasPrefix("http://") || lower.hasPrefix("mailto:") else {
            linkError = "Use an http://, https://, or mailto: address."
            return
        }
        editorController.execute(.insertLink(url: trimmed, text: linkTextInput))
        showLinkSheet = false
    }

    private func handleAIRequest(_ action: RewriteAction) {
        syncDraftFromEditor()
        let selectedRange: NSRange? = editorController.hasSelection ? editorController.selectedRange : nil
        let fullText = draft.plainBody

        if let proposal = store.suggestRewrite(
            action: action,
            fullText: fullText,
            selectedRange: selectedRange,
            subject: draft.subject
        ) {
            aiNotice = nil
            activeProposal = proposal
        } else {
            activeProposal = nil
            if fullText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                aiNotice = "Write a message first, or try Follow-up / Decline politely."
            } else {
                aiNotice = "No changes suggested for this text."
            }
        }
    }

    private func applyAIProposal(_ proposal: RewriteProposal) {
        editorController.replaceText(in: proposal.selectionRange, with: proposal.proposedText)
        syncDraftFromEditor()
        activeProposal = nil
        aiNotice = nil
    }

    private func dismissCompose() {
        if case .compose(let openDraft) = store.presentedSheet, openDraft.id == draft.id {
            store.presentedSheet = nil
        }
        dismiss()
    }
}
