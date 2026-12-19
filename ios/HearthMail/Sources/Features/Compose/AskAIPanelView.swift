import SwiftUI

/// Desktop-parity AI writing assistance panel adapted for iOS.
/// - Selection-aware: rewrites ONLY the selected range when text is selected, otherwise the full draft.
/// - Review-before-apply: always presents a before/after diff card with Apply and Keep original.
/// - Local-only & zero send capability.
public struct AskAIPanelView: View {
    public let hasSelection: Bool
    public let hasDraftBody: Bool
    public let proposal: RewriteProposal?
    public let noticeMessage: String?
    public let onSelectAction: (RewriteAction) -> Void
    public let onApplyProposal: (RewriteProposal) -> Void
    public let onKeepOriginal: () -> Void

    @State private var customInstruction: String = ""
    @Environment(\.hearthPalette) private var palette

    public init(
        hasSelection: Bool,
        hasDraftBody: Bool,
        proposal: RewriteProposal?,
        noticeMessage: String?,
        onSelectAction: @escaping (RewriteAction) -> Void,
        onApplyProposal: @escaping (RewriteProposal) -> Void,
        onKeepOriginal: @escaping () -> Void
    ) {
        self.hasSelection = hasSelection
        self.hasDraftBody = hasDraftBody
        self.proposal = proposal
        self.noticeMessage = noticeMessage
        self.onSelectAction = onSelectAction
        self.onApplyProposal = onApplyProposal
        self.onKeepOriginal = onKeepOriginal
    }

    private var scopeText: String {
        if hasSelection {
            return "Selection · On device"
        } else if hasDraftBody {
            return "Draft · On device"
        } else {
            return "New text · On device"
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
        .animation(.spring(response: 0.25, dampingFraction: 0.88), value: proposal?.id)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Ask AI writing assistant")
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
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(palette.chip, in: Capsule())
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
            .submitLabel(.send)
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
            }
            .buttonStyle(.plain)
            .disabled(customInstruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("Run custom AI suggestion")
        }
        .padding(.top, 8)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(palette.line)
                .frame(height: 1)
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
                Text("\(proposal.scopeLabel) · \(proposal.actionTitle)")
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
                Text("SUGGESTION · ON DEVICE")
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

            HStack(spacing: 10) {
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
