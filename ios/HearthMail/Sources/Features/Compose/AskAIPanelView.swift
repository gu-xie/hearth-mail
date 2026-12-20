import SwiftUI

/// Desktop-parity AI writing assistance panel adapted for iOS.
/// - Selection-aware: rewrites ONLY the selected range when text is selected, otherwise the full draft.
/// - Review-before-apply: always presents a before/after diff card with Apply and Keep original.
/// - Uses the selected drafting provider only when requested. No send capability.
/// - Supports both compact stacked card mode and persistent Duo Writing Studio column mode.
public struct AskAIPanelView: View {
    public let hasSelection: Bool
    public let hasDraftBody: Bool
    public let proposal: RewriteProposal?
    public let noticeMessage: String?
    public let isDuoStudio: Bool
    public let isSample: Bool
    public let provenanceLabel: String
    public let onSelectAction: (RewriteAction) -> Void
    public let onApplyProposal: (RewriteProposal) -> Void
    public let onKeepOriginal: () -> Void
    public let onDismiss: (() -> Void)?

    @State private var customInstruction: String = ""
    @Environment(\.hearthPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(
        hasSelection: Bool,
        hasDraftBody: Bool,
        proposal: RewriteProposal?,
        noticeMessage: String?,
        isDuoStudio: Bool = false,
        isSample: Bool = true,
        provenanceLabel: String = "ON DEVICE",
        onSelectAction: @escaping (RewriteAction) -> Void,
        onApplyProposal: @escaping (RewriteProposal) -> Void,
        onKeepOriginal: @escaping () -> Void,
        onDismiss: (() -> Void)? = nil
    ) {
        self.hasSelection = hasSelection
        self.hasDraftBody = hasDraftBody
        self.proposal = proposal
        self.noticeMessage = noticeMessage
        self.isDuoStudio = isDuoStudio
        self.isSample = isSample
        self.provenanceLabel = provenanceLabel
        self.onSelectAction = onSelectAction
        self.onApplyProposal = onApplyProposal
        self.onKeepOriginal = onKeepOriginal
        self.onDismiss = onDismiss
    }

    private var scopeText: String {
        if hasSelection {
            return "Selection"
        } else if hasDraftBody {
            return "Full draft"
        } else {
            return "New text"
        }
    }

    private var promptPlaceholder: String {
        if hasSelection {
            return "Rewrite selection… e.g. shorter, friendlier"
        } else if hasDraftBody {
            return "Describe a change…"
        } else {
            return "Ask AI to write… e.g. follow up"
        }
    }

    public var body: some View {
        Group {
            if isDuoStudio {
                duoStudioBody
            } else {
                compactCardBody
            }
        }
        .animation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion), value: proposal?.id)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Ask AI writing assistant")
    }

    private var compactCardBody: some View {
        VStack(alignment: .leading, spacing: 10) {
            headerRow

            quickChipsRail

            customInputRow

            if let notice = noticeMessage, !notice.isEmpty {
                Text(notice)
                    .font(HearthTypography.timestamp)
                    .foregroundStyle(palette.muted)
                    .padding(.top, 2)
            }

            if let activeProposal = proposal {
                reviewCard(for: activeProposal)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .padding(12)
        .hearthCard(cornerRadius: 17)
    }

    private var duoStudioBody: some View {
        VStack(alignment: .leading, spacing: 14) {
            headerRow

            VStack(alignment: .leading, spacing: 8) {
                Text("QUICK REWRITES")
                    .font(HearthTypography.caption)
                    .foregroundStyle(palette.muted)
                    .tracking(0.9)

                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 84), spacing: 6)],
                    alignment: .leading,
                    spacing: 6
                ) {
                    ForEach(RewriteAction.quickChips, id: \.self) { action in
                        Button {
                            HearthHaptics.tap()
                            onSelectAction(action)
                        } label: {
                            Text(action.title)
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(HearthChipButtonStyle(isSelected: false, palette: palette))
                    }
                }
            }

            customInputRow
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .hearthCard(cornerRadius: 14)

            if let notice = noticeMessage, !notice.isEmpty {
                Text(notice)
                    .font(HearthTypography.timestamp)
                    .foregroundStyle(palette.muted)
            }

            if let activeProposal = proposal {
                reviewCard(for: activeProposal)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            } else {
                duoEmptyHintCard
            }
            Text(isSample ? "Sample suggestions stay on this device." : "Changes are applied only with your approval.")
                .font(.footnote)
                .foregroundStyle(palette.muted)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composeAskAIStudioPane")
    }

    private var duoEmptyHintCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "text.magnifyingglass")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.muted)
                Text("Review changes")
                    .font(HearthTypography.controlBold)
                    .foregroundStyle(palette.ink)
            }

            Text(
                hasSelection
                    ? "Your selected passage will be rewritten here so you can compare before applying."
                    : "Choose a style to preview a rewrite. Apply it only if you like it."
            )
            .font(HearthTypography.timestamp)
            .foregroundStyle(palette.muted)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .hearthCard(cornerRadius: 14)
    }

    private var headerRow: some View {
        HStack(spacing: 6) {
            Image(systemName: "sparkles")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(palette.ink)

            Text("Ask AI")
                .font(HearthTypography.controlBold)
                .foregroundStyle(palette.ink)

            Spacer()

            Text(scopeText)
                .font(HearthTypography.timestamp)
                .foregroundStyle(palette.muted)
                .lineLimit(1)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(palette.chip, in: Capsule())

            if !isDuoStudio, let onDismiss {
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(palette.muted)
                        .frame(width: 28, height: 28)
                        .background(palette.chip, in: Circle())
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close Ask AI")
                .accessibilityIdentifier("closeAskAI")
            }
        }
    }

    private var quickChipsRail: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(RewriteAction.quickChips, id: \.self) { action in
                    Button(action.title) {
                        onSelectAction(action)
                    }
                    .buttonStyle(HearthChipButtonStyle(isSelected: false, palette: palette))
                }
            }
        }
    }

    private var customInputRow: some View {
        HStack(spacing: 8) {
            TextField(
                "",
                text: $customInstruction,
                prompt: Text(promptPlaceholder).foregroundStyle(palette.muted)
            )
            .font(HearthTypography.control)
            .foregroundStyle(palette.ink)
            .submitLabel(.go)
            .onSubmit {
                submitCustom()
            }
            .accessibilityLabel("Custom AI instruction")

            Button {
                submitCustom()
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(palette.paper)
                    .frame(width: 30, height: 30)
                    .background(palette.ink, in: Circle())
                    .opacity(customInstruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0.38 : 1.0)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(customInstruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("Run custom AI suggestion")
        }
        .padding(.top, isDuoStudio ? 0 : 8)
        .overlay(alignment: .top) {
            if !isDuoStudio {
                Rectangle()
                    .fill(palette.hairline)
                    .frame(height: 1)
            }
        }
    }

    @ViewBuilder
    private func reviewCard(for proposal: RewriteProposal) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Review changes")
                    .font(HearthTypography.controlBold)
                    .foregroundStyle(palette.ink)
                Spacer()
                Text(proposal.actionTitle)
                    .font(HearthTypography.timestamp)
                    .foregroundStyle(palette.muted)
            }

            if !proposal.originalText.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("ORIGINAL")
                        .font(HearthTypography.caption)
                        .foregroundStyle(palette.muted)
                    Text(proposal.originalText)
                        .font(HearthTypography.body)
                        .foregroundStyle(palette.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(
                            palette.diffRemovedBackground,
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                        )
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("SUGGESTION · \(provenanceLabel)")
                    .font(HearthTypography.caption)
                    .foregroundStyle(palette.muted)
                Text(proposal.proposedText)
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .background(
                        palette.diffAddedBackground,
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
            }

            Text("Review before applying. Never sent automatically.")
                .font(HearthTypography.timestamp)
                .foregroundStyle(palette.muted)

            let actions = isDuoStudio ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 10))
            actions {
                Button("Keep original") {
                    onKeepOriginal()
                }
                .font(HearthTypography.control)
                .foregroundStyle(palette.ink)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 12)
                .background(palette.chip, in: Capsule())
                .overlay {
                    if palette.isHighContrast {
                        Capsule().strokeBorder(palette.ink, lineWidth: 1)
                    }
                }
                .buttonStyle(.plain)

                Button("Apply") {
                    HearthHaptics.success()
                    onApplyProposal(proposal)
                }
                .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
            }
        }
        .padding(12)
        .background(palette.paper, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(palette.line, lineWidth: 1)
        }
    }

    private func submitCustom() {
        let trimmed = customInstruction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        onSelectAction(.custom(trimmed))
        customInstruction = ""
    }
}
