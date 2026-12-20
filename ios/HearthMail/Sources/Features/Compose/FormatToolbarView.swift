import SwiftUI

/// Compact horizontally scrollable rich-text formatting toolbar for iOS Compose.
/// Mirrors desktop SelectionToolbar & iOS concept formatting controls with clear active states.
public struct FormatToolbarView: View {
    public let formatState: RichTextFormatState
    public let onCommand: (RichTextCommand) -> Void
    public let onRequestLink: () -> Void

    @Environment(\.hearthPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(
        formatState: RichTextFormatState,
        onCommand: @escaping (RichTextCommand) -> Void,
        onRequestLink: @escaping () -> Void
    ) {
        self.formatState = formatState
        self.onCommand = onCommand
        self.onRequestLink = onRequestLink
    }

    public var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 0) {
                glyphButton(
                    label: "B",
                    font: .system(size: 15, weight: .bold),
                    isActive: formatState.isBold,
                    accessibilityLabel: "Bold"
                ) {
                    onCommand(.bold)
                }

                glyphButton(
                    label: "I",
                    font: .system(size: 15, weight: .medium).italic(),
                    isActive: formatState.isItalic,
                    accessibilityLabel: "Italic"
                ) {
                    onCommand(.italic)
                }

                glyphButton(
                    label: "U",
                    font: .system(size: 15, weight: .medium),
                    underline: true,
                    isActive: formatState.isUnderline,
                    accessibilityLabel: "Underline"
                ) {
                    onCommand(.underline)
                }

                glyphButton(
                    label: "S",
                    font: .system(size: 15, weight: .medium),
                    strikethrough: true,
                    isActive: formatState.isStrikethrough,
                    accessibilityLabel: "Strikethrough"
                ) {
                    onCommand(.strikethrough)
                }

                divider

                iconButton(
                    systemName: "list.bullet",
                    isActive: formatState.isBulletList,
                    accessibilityLabel: "Bulleted list"
                ) {
                    onCommand(.bulletList)
                }

                iconButton(
                    systemName: "list.number",
                    isActive: formatState.isNumberedList,
                    accessibilityLabel: "Numbered list"
                ) {
                    onCommand(.numberedList)
                }

                iconButton(
                    systemName: "text.quote",
                    isActive: formatState.isBlockquote,
                    accessibilityLabel: "Blockquote"
                ) {
                    onCommand(.blockquote)
                }

                divider

                iconButton(
                    systemName: "link",
                    isActive: formatState.isLink,
                    accessibilityLabel: "Insert link"
                ) {
                    onRequestLink()
                }

                iconButton(
                    systemName: "eraser",
                    isActive: false,
                    accessibilityLabel: "Clear formatting"
                ) {
                    onCommand(.clearFormatting)
                }

                divider

                iconButton(
                    systemName: "arrow.uturn.backward",
                    isActive: false,
                    isDisabled: !formatState.canUndo,
                    accessibilityLabel: "Undo"
                ) {
                    onCommand(.undo)
                }

                iconButton(
                    systemName: "arrow.uturn.forward",
                    isActive: false,
                    isDisabled: !formatState.canRedo,
                    accessibilityLabel: "Redo"
                ) {
                    onCommand(.redo)
                }
            }
            .padding(.horizontal, 2)
            .padding(.vertical, 6)
        }
        .mask(
            HStack(spacing: 0) {
                Color.black
                LinearGradient(
                    colors: [.black, .clear],
                    startPoint: .leading,
                    endPoint: .trailing
                )
                .frame(width: 18)
            }
        )
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Formatting toolbar")
    }

    private var divider: some View {
        Rectangle()
            .fill(palette.line)
            .frame(width: 1, height: 18)
            .padding(.horizontal, 4)
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private func glyphButton(
        label: String,
        font: Font,
        underline: Bool = false,
        strikethrough: Bool = false,
        isActive: Bool,
        accessibilityLabel: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            HearthHaptics.selection()
            action()
        } label: {
            Text(label)
                .font(font)
                .underline(underline)
                .strikethrough(strikethrough)
                .foregroundStyle(isActive ? palette.paper : palette.ink)
                .frame(width: 34, height: 34)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(isActive ? palette.ink : Color.clear)
                )
                .overlay {
                    if palette.isHighContrast {
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .strokeBorder(palette.ink.opacity(isActive ? 1 : 0.45), lineWidth: 1)
                    }
                }
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
                .animation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion), value: isActive)
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.92))
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(isActive ? [.isSelected] : [])
    }

    @ViewBuilder
    private func iconButton(
        systemName: String,
        isActive: Bool,
        isDisabled: Bool = false,
        accessibilityLabel: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            HearthHaptics.selection()
            action()
        } label: {
            Image(systemName: systemName)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(isActive ? palette.paper : palette.ink)
                .frame(width: 34, height: 34)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(isActive ? palette.ink : Color.clear)
                )
                .overlay {
                    if palette.isHighContrast && !isDisabled {
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .strokeBorder(palette.ink.opacity(isActive ? 1 : 0.45), lineWidth: 1)
                    }
                }
                .opacity(isDisabled ? 0.35 : 1.0)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
                .animation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion), value: isActive)
        }
        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.92))
        .disabled(isDisabled)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(isActive ? [.isSelected] : [])
    }
}
