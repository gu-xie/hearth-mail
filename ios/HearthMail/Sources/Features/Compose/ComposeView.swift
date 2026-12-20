import SwiftUI

/// Full Compose / Reply / Forward sheet for Hearth Mail iOS.
/// - Rich-text editing with HTML round-trip persistence across Light & Dark modes.
/// - Desktop-parity formatting toolbar & selection-aware Ask AI review panel.
/// - Sending is explicit. Connected mail has a foreground delay before submission to Gmail.
public struct ComposeView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.hearthLayoutMode) private var layoutMode
    @Environment(\.hearthLayoutMetrics) private var metrics
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.displayScale) private var displayScale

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
    @State private var showDiscardConfirmation = false
    @State private var confirmResend = false
    @State private var showingAssistant = false
    @State private var request: Task<Void, Never>?
    @State private var requestID = UUID()
    @State private var editingModel = false
    @State private var assistantRange: NSRange?
    @State private var proposedBody: String?
    @State private var proposedSelectionRange: NSRange?
    @State private var proposedProvenance: String = "ON DEVICE"
    @State private var lastSavedSnapshot: DraftMessage
    private enum RecipientField: Hashable { case to, cc, bcc }
    @FocusState private var focusedRecipientField: RecipientField?

    public init(draft: DraftMessage) {
        _draft = State(initialValue: draft)
        _lastSavedSnapshot = State(initialValue: draft)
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

            if let error = validationError ?? store.sendWarning(for: draft.id) {
                validationBanner(error)
                    .padding(.horizontal, contentHorizontalPadding)
                    .padding(.top, 8)
            }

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
        .interactiveDismissDisabled(draft != lastSavedSnapshot)
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .background {
                autoSaveDraftOnBackground()
            }
        }
        .onDisappear { cancelRequest() }
        .alert("Send this message again?", isPresented: $confirmResend) {
            Button("Cancel", role: .cancel) {}
            Button("Send again", role: .destructive) { handleSend(retryConfirmed: true) }
        } message: {
            Text("Gmail may have received the last attempt. If the message is already in Gmail’s Sent folder this will send a second copy.")
        }
        .onChange(of: showingAssistant) { _, visible in
            if !visible {
                cancelRequest()
                activeProposal = nil
                aiNotice = nil
                assistantRange = nil
                proposedBody = nil
                proposedSelectionRange = nil
                proposedProvenance = "ON DEVICE"
            }
        }
        .onChange(of: editorController.selectedRange) { _, newRange in
            guard !showingAssistant, activeProposal != nil else { return }
            let current = newRange.length > 0 ? newRange : nil
            if current != proposedSelectionRange {
                aiNotice = "Your selection changed. Ask again to update this suggestion."
            }
        }
        .sheet(isPresented: $showingAssistant) {
            ScrollView {
                VStack(spacing: 14) {
                    assistantPanel(studio: false)
                    if !store.connected {
                        Text("This preview uses sample rewrites. Nothing leaves your device.")
                            .font(.footnote)
                            .foregroundStyle(palette.muted)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 20)
                .padding(.bottom, 18)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(palette.paper.ignoresSafeArea())
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .hearthSheetChrome(store: store)
        }
        .sheet(isPresented: $showLinkSheet) {
            ScrollView {
                insertLinkSheet
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
            .background(palette.paper.ignoresSafeArea())
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .hearthSheetChrome(store: store)
        }
        .sheet(isPresented: $showAttachSheet) {
            ScrollView {
                sampleAttachmentsSheet
            }
            .scrollBounceBehavior(.basedOnSize)
            .background(palette.paper.ignoresSafeArea())
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .hearthSheetChrome(store: store)
        }
        .sheet(isPresented: $showSendLaterSheet) {
            ScrollView { sendLaterSheet }
                .background(palette.paper.ignoresSafeArea())
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .hearthSheetChrome(store: store)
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
        let editorRatio: CGFloat = totalWidth < 640 ? 0.58 : 0.62
        let editorColumnWidth = floor(totalWidth * editorRatio)

        return HStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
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
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollDismissesKeyboard(.interactively)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                bottomActionRow
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background {
                        if palette.isHighContrast || reduceTransparency {
                            palette.paper
                        } else {
                            ZStack {
                                Rectangle().fill(.ultraThinMaterial)
                                palette.glassTint
                            }
                        }
                    }
                    .overlay(alignment: .top) {
                        Rectangle()
                            .fill(palette.hairline)
                            .frame(height: 1 / displayScale)
                    }
            }
            .frame(width: editorColumnWidth)
            .frame(maxHeight: .infinity)

            HearthPaneDivider()
                .ignoresSafeArea(edges: .bottom)

            ScrollView {
                assistantPanel(studio: true)
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(palette.paper)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("duoComposeWorkspace")
    }

    // MARK: - Compact Stacked Layout

    private var compactComposeLayout: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                headerFields
                    .padding(.horizontal, contentHorizontalPadding)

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

            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            HStack(spacing: 6) {
                if !store.connected {
                    toolPill(title: "Attach", systemName: "paperclip") { showAttachSheet = true }
                }
                toolPill(title: "Ask AI", systemName: "sparkles") {
                    assistantRange = editorController.hasSelection ? editorController.selectedRange : nil
                    showingAssistant = true
                }
                if !store.connected {
                    toolPill(title: "Later", systemName: "clock") {
                        if validateBeforeSending() { showSendLaterSheet = true }
                    }
                    .accessibilityLabel("Send later")
                    .accessibilityIdentifier("sendLaterButton")
                }
                toolPill(title: store.connected ? "Save draft" : "Save", systemName: "tray.and.arrow.down") {
                    saveAndClose()
                }
                .accessibilityLabel("Save draft")
            }
            .padding(.horizontal, contentHorizontalPadding)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity)
            .background {
                if palette.isHighContrast || reduceTransparency {
                    palette.paper.ignoresSafeArea(edges: .horizontal)
                } else {
                    ZStack {
                        Rectangle().fill(.ultraThinMaterial)
                        palette.glassTint
                    }
                    .ignoresSafeArea(edges: .horizontal)
                }
            }
            .overlay(alignment: .top) {
                Rectangle()
                    .fill(palette.hairline)
                    .frame(height: 1 / displayScale)
                    .ignoresSafeArea(edges: .horizontal)
            }
        }
    }

    private func assistantPanel(studio: Bool) -> some View {
        let config = store.profile(.drafting)
        let selection = studio ? editorController.hasSelection : assistantRange != nil
        return VStack(alignment: .leading, spacing: 14) {
            if store.connected {
                if config.provider.network {
                    Label(config.model, systemImage: "sparkles").font(.headline).lineLimit(2)
                    Text("A request shares your instruction and \(selection ? "the selected text" : "the draft body") with \(config.host).")
                        .font(.footnote).foregroundStyle(palette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    Label("Drafting is off", systemImage: "text.cursor").font(.headline)
                    Text("Choose a drafting model to preview edits here. Nothing is sent until you ask for a suggestion.")
                        .font(.subheadline).foregroundStyle(palette.muted)
                    Button("Set up drafting") { editingModel = true }
                        .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                }
            }
            if let request {
                HStack {
                    ProgressView()
                    Text("Writing…").font(.subheadline)
                    Spacer()
                    Button("Cancel") { request.cancel(); cancelRequest() }
                }
                .padding(.vertical, 12)
            } else if !store.connected || config.provider.network {
                reviewPanel(studio: studio)
            }
        }
        .foregroundStyle(palette.ink)
        .sheet(isPresented: $editingModel) {
            NavigationStack {
                ModelEditor(role: .drafting)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { editingModel = false } }
                    }
            }
            .hearthSheetChrome(store: store)
        }
    }

    private func reviewPanel(studio: Bool) -> some View {
        AskAIPanelView(
            hasSelection: studio ? editorController.hasSelection : assistantRange != nil,
            hasDraftBody: !draft.plainBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            proposal: activeProposal,
            noticeMessage: aiNotice,
            isDuoStudio: studio,
            isSample: !store.connected,
            provenanceLabel: proposedProvenance,
            onSelectAction: handleAIRequest,
            onApplyProposal: applyAIProposal,
            onKeepOriginal: {
                activeProposal = nil
                aiNotice = nil
                proposedBody = nil
                proposedSelectionRange = nil
                proposedProvenance = "ON DEVICE"
                showingAssistant = false
            },
            onDismiss: studio ? nil : { showingAssistant = false }
        )
    }

    // MARK: - Top Bar

    private var topBar: some View {
        HStack(spacing: 6) {
            Button {
                syncDraftFromEditor()
                if draft != lastSavedSnapshot && (hasUnsavedContent || store.drafts.contains(where: { $0.id == draft.id })) {
                    guard persistDraftState() else { return }
                    store.showToast(savedMessage, actionLabel: nil)
                }
                dismissCompose()
            } label: {
                Image(systemName: "chevron.down")
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Close and keep draft")
            .accessibilityIdentifier("closeCompose")
            .font(HearthTypography.control)
            .foregroundStyle(palette.muted)

            VStack(alignment: .leading, spacing: 1) {
                Text(sheetTitle)
                    .font(HearthTypography.sectionHeading)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                Text(store.connected ? "Gmail" : "Demo only")
                    .font(.caption2)
                    .foregroundStyle(palette.muted)
            }
            .foregroundStyle(palette.ink)

            Spacer(minLength: 0)

            Menu {
                Button {
                    saveAndClose()
                } label: { Label("Save draft", systemImage: "tray.and.arrow.down") }
                Button(role: .destructive) { showDiscardConfirmation = true } label: {
                    Label("Discard draft", systemImage: "trash")
                }
            } label: {
                Image(systemName: "ellipsis.circle")
                    .font(.title3)
                    .foregroundStyle(palette.ink)
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel("Draft options")

            Button { handleSend() } label: {
                HStack(spacing: 5) {
                    Text("Send")
                    Image(systemName: "arrow.up").font(.system(size: 12, weight: .bold))
                }
            }
            .buttonStyle(HearthSendButtonStyle(palette: palette))
            .disabled(request != nil || store.delivery != nil)
            .accessibilityLabel("Send message")
            .accessibilityHint(store.connected ? "You have five seconds to undo before Gmail receives your message." : "Sample only")
        }
        .padding(.leading, 8)
        .padding(.trailing, 16)
        .padding(.vertical, 6)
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

                if store.accounts.count <= 1 {
                    Text(selectedAccount?.email ?? "Gmail")
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                } else {
                    Menu {
                        ForEach(store.accounts) { account in
                            Button {
                                draft.accountId = account.id
                                draft.googleOwnerID = store.resolveGoogleConnection(forAccountID: account.id)?.account.id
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
                            ViewThatFits(in: .horizontal) {
                                Text(selectedAccount.map { "\($0.name) (\($0.email))" } ?? "Personal").fixedSize()
                                Text(selectedAccount?.email ?? "Personal").fixedSize()
                                Text(selectedAccount?.name ?? "Personal")
                            }
                            .font(HearthTypography.body)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(palette.muted)
                        }
                    }
                    .accessibilityIdentifier("composeFromPicker")
                }
                Spacer()

                Button(showCcBcc ? "Hide Cc/Bcc" : "Cc / Bcc") {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        showCcBcc.toggle()
                    }
                }
                .font(HearthTypography.timestamp)
                .foregroundStyle(palette.muted)
                .fixedSize()
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .frame(minHeight: 42)

            Divider().overlay(palette.line)

            fieldRow(
                label: "To",
                placeholder: "recipient@example.com",
                text: $draft.to,
                isEmail: true,
                recipientField: .to
            )
            recipientSuggestionBar(for: .to, text: $draft.to)

            if showCcBcc {
                Divider().overlay(palette.line)
                fieldRow(
                    label: "Cc",
                    placeholder: "cc@example.com",
                    text: $draft.cc,
                    isEmail: true,
                    recipientField: .cc
                )
                recipientSuggestionBar(for: .cc, text: $draft.cc)

                Divider().overlay(palette.line)
                fieldRow(
                    label: "Bcc",
                    placeholder: "bcc@example.com",
                    text: $draft.bcc,
                    isEmail: true,
                    recipientField: .bcc
                )
                recipientSuggestionBar(for: .bcc, text: $draft.bcc)
            }

            Divider().overlay(palette.line)

            fieldRow(
                label: "Subject",
                placeholder: "Subject",
                text: $draft.subject,
                isEmail: false,
                recipientField: nil
            )
        }
    }

    @ViewBuilder
    private func recipientSuggestionBar(for field: RecipientField, text: Binding<String>) -> some View {
        let suggestions = focusedRecipientField == field ? store.contactSuggestions(matching: text.wrappedValue) : []
        Group {
            if !suggestions.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(suggestions) { contact in
                            Button {
                                HearthHaptics.selection()
                                applyContactSuggestion(contact, to: text)
                            } label: {
                                HStack(spacing: 6) {
                                    SenderAvatarView(name: contact.name, email: contact.email, size: 22)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(contact.name)
                                            .font(HearthTypography.chip)
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                        if contact.name.caseInsensitiveCompare(contact.email) != .orderedSame {
                                            Text(contact.email)
                                                .font(.caption2)
                                                .foregroundStyle(palette.muted)
                                                .lineLimit(1)
                                        }
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .frame(minHeight: 44)
                                .hearthGlass(.ultraThinMaterial, in: Capsule(), elevation: .none)
                            }
                            .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.95))
                            .accessibilityIdentifier("contactSuggestion_\(contact.email)")
                        }
                    }
                    .padding(.vertical, 4)
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .animation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion), value: suggestions.map(\.email))
    }

    private func applyContactSuggestion(_ contact: SyncedContact, to text: Binding<String>) {
        var parts = text.wrappedValue.split(separator: ",", omittingEmptySubsequences: false).map {
            String($0).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if parts.isEmpty {
            parts = [contact.email]
        } else {
            parts[parts.count - 1] = contact.email
        }
        let joined = parts.filter { !$0.isEmpty }.joined(separator: ", ")
        text.wrappedValue = joined + ", "
        validationError = nil
    }

    @ViewBuilder
    private func fieldRow(
        label: String,
        placeholder: String,
        text: Binding<String>,
        isEmail: Bool,
        recipientField: RecipientField?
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
            .accessibilityLabel(label)
            .keyboardType(isEmail ? .emailAddress : .default)
            .textInputAutocapitalization(isEmail ? .never : .sentences)
            .autocorrectionDisabled(isEmail)
            .focused($focusedRecipientField, equals: recipientField)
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
            if !store.connected {
                toolPill(title: "Attach", systemName: "paperclip") { showAttachSheet = true }
                toolPill(title: "Send later", systemName: "clock") {
                    guard validateBeforeSending() else { return }
                    showSendLaterSheet = true
                }
                toolPill(title: "Save draft", systemName: "tray.and.arrow.down") { saveAndClose() }
            } else {
                Label("Drafts stay on this device", systemImage: "lock")
                    .font(.footnote)
                    .foregroundStyle(palette.muted)
                    .lineLimit(1)
                Spacer(minLength: 8)
                toolPill(title: "Save draft", systemName: "tray.and.arrow.down") { saveAndClose() }
                    .fixedSize(horizontal: true, vertical: false)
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
            .frame(maxWidth: .infinity, minHeight: 44)
            .padding(.horizontal, metrics.isNarrowCover ? 6 : 8)
            .background(palette.chip, in: Capsule())
            .contentShape(Capsule())
            .overlay {
                Capsule().strokeBorder(
                    palette.isHighContrast ? palette.ink : palette.borderSubtle,
                    lineWidth: palette.isHighContrast ? 1 : 0.65
                )
            }
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.96))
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
                                .foregroundStyle(isAttached ? palette.successInk : palette.muted)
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

            Text("Scheduled mail stays in this demo. No email will be sent.")
                .font(HearthTypography.timestamp)
                .foregroundStyle(palette.muted)

            Spacer(minLength: 0)
        }
        .padding(20)
        .background(palette.paper.ignoresSafeArea())
    }

    // MARK: - Actions

    private var hasUnsavedContent: Bool {
        !draft.cc.isEmpty || !draft.bcc.isEmpty ||
        !draft.to.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !draft.subject.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !draft.plainBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !draft.attachments.isEmpty
    }

    private func syncDraftFromEditor() {
        guard editorController.textView != nil else { return }
        let plain = editorController.currentPlainText()
        let html = editorController.currentHTML()
        // Opening and immediately dismissing a reply should not create a draft.
        if draft.plainBody != plain || draft.htmlBody != nil {
            draft.plainBody = plain
            draft.htmlBody = html.isEmpty ? nil : html
        }
    }

    private var savedMessage: String {
        store.connected ? "Draft saved on this device" : "Draft saved for this session"
    }

    private func saveAndClose() {
        guard persistDraftState() else { return }
        store.showToast(store.connected ? savedMessage : "Draft saved", actionLabel: nil)
        dismissCompose()
    }

    private func persistDraftState() -> Bool {
        syncDraftFromEditor()
        guard store.saveDraft(draft) else {
            validationError = ConnectionError.storage.localizedDescription
            return false
        }
        lastSavedSnapshot = draft
        return true
    }

    private func autoSaveDraftOnBackground() {
        syncDraftFromEditor()
        guard draft != lastSavedSnapshot,
              hasUnsavedContent || store.drafts.contains(where: { $0.id == draft.id }),
              store.delivery?.draftID != draft.id,
              !store.sentDrafts.contains(where: { $0.id == draft.id }),
              !store.scheduledDrafts.contains(where: { $0.id == draft.id }) else {
            return
        }
        if store.saveDraft(draft) {
            lastSavedSnapshot = draft
        } else {
            validationError = ConnectionError.storage.localizedDescription
        }
    }

    private func validateBeforeSending() -> Bool {
        syncDraftFromEditor()
        validationError = store.validationError(for: draft)
        return validationError == nil
    }

    private func handleSend(retryConfirmed: Bool = false) {
        guard validateBeforeSending(), request == nil, store.delivery == nil else { return }
        guard let intent = UserInitiatedSend(draft: draft, userConfirmedSend: true) else { return }
        guard store.connected else {
            if store.send(intent) { dismissCompose() }
            return
        }
        if store.needsSendConfirmation(draft.id) && !retryConfirmed {
            confirmResend = true
            return
        }
        editorController.textView?.resignFirstResponder()
        // The store dismisses this sheet after saving and owns the Undo window.
        if store.beginGmailSend(intent, retryConfirmed: retryConfirmed) == nil {
            validationError = "Couldn’t prepare this message. Check the connected account and device storage."
        }
    }

    private func scheduleCurrentDraft(for label: String) {
        syncDraftFromEditor()
        showSendLaterSheet = false
        if store.scheduleDraft(draft, for: label) {
            dismissCompose()
        } else {
            validationError = store.validationError(for: draft) ?? "Choose a time for this draft."
        }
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
        let selectedRange = showingAssistant ? assistantRange : (editorController.hasSelection ? editorController.selectedRange : nil)
        let fullText = draft.plainBody

        if store.connected {
            cancelRequest()
            let id = requestID
            let profile = store.profile(.drafting)
            let provenance = profile.provider.network ? profile.provider.name.uppercased() : "ON DEVICE"
            activeProposal = nil
            aiNotice = nil
            request = Task {
                defer { if requestID == id { request = nil } }
                do {
                    let proposal = try await store.modelRewrite(action, text: fullText, selection: selectedRange)
                    try Task.checkCancellation()
                    guard requestID == id else { return }
                    let currentSelection = editorController.hasSelection ? editorController.selectedRange : nil
                    guard editorController.currentPlainText() == fullText,
                          showingAssistant || currentSelection == selectedRange else {
                        aiNotice = "The selection or draft changed. Ask again to preview a new suggestion."
                        return
                    }
                    proposedBody = fullText
                    proposedSelectionRange = selectedRange
                    proposedProvenance = provenance
                    activeProposal = proposal
                } catch is CancellationError { return }
                catch { if requestID == id { aiNotice = ConnectionError.describe(error) } }
            }
            return
        }

        if let proposal = store.suggestRewrite(
            action: action,
            fullText: fullText,
            selectedRange: selectedRange,
            subject: draft.subject
        ) {
            aiNotice = nil
            proposedBody = fullText
            proposedSelectionRange = selectedRange
            proposedProvenance = "ON DEVICE"
            activeProposal = proposal
        } else {
            activeProposal = nil
            proposedBody = nil
            proposedSelectionRange = nil
            if fullText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                aiNotice = "Write a message first, or try Follow-up / Decline politely."
            } else {
                aiNotice = "No changes suggested for this text."
            }
        }
    }

    private func applyAIProposal(_ proposal: RewriteProposal) {
        let currentSelection = editorController.hasSelection ? editorController.selectedRange : nil
        guard editorController.currentPlainText() == proposedBody,
              showingAssistant || currentSelection == proposedSelectionRange else {
            activeProposal = nil
            proposedBody = nil
            proposedSelectionRange = nil
            aiNotice = "Your selection or draft changed. Ask again to preview a new suggestion."
            return
        }
        editorController.replaceText(in: proposal.selectionRange, with: proposal.proposedText)
        showingAssistant = false
        syncDraftFromEditor()
        activeProposal = nil
        proposedBody = nil
        proposedSelectionRange = nil
        aiNotice = nil
    }

    private func cancelRequest() {
        requestID = UUID()
        request?.cancel()
        request = nil
    }

    private func dismissCompose() {
        cancelRequest()
        if case .compose(let openDraft) = store.presentedSheet, openDraft.id == draft.id {
            store.presentedSheet = nil
        }
        dismiss()
    }
}
