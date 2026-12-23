import SwiftUI

/// System sans-serif typography scale aligned with the macOS Hearth Mail app
/// (SF Pro Display for headings & titles, SF Pro Text for UI controls & mail body).
/// All tokens use semantic Dynamic Type text styles so larger system text scales smoothly.
public enum HearthTypography {
    // MARK: - Display Headings & Mail Copy (SF Pro Display / SF Pro Text)
    public static let navTitleActive = Font.system(.largeTitle, design: .default).weight(.bold)
    public static let navTitleInactive = Font.system(.title2, design: .default).weight(.semibold)
    public static let sheetTitle = Font.system(.title2, design: .default).weight(.semibold)
    public static let sectionHeading = Font.system(.title3, design: .default).weight(.semibold)
    public static let conversationSubject = Font.system(.title2, design: .default).weight(.semibold)
    public static let rowSubject = Font.system(.callout, design: .default).weight(.medium)
    public static let rowSubjectUnread = Font.system(.callout, design: .default).weight(.semibold)

    public static func letterBody(large: Bool = false) -> Font {
        large
            ? Font.system(.title3, design: .default)
            : Font.system(.body, design: .default)
    }

    // MARK: - Sans-Serif UI Controls
    public static let senderName = Font.subheadline.weight(.semibold)
    public static let rowPreview = Font.footnote
    public static let timestamp = Font.caption
    public static let chip = Font.caption.weight(.medium)
    public static let tag = Font.caption2.weight(.medium)
    public static let caption = Font.caption2.weight(.semibold)
    public static let control = Font.subheadline.weight(.medium)
    public static let controlBold = Font.subheadline.weight(.semibold)
    public static let body = Font.subheadline
    public static let eventBlock = Font.caption.weight(.medium)
    public static let hourLabel = Font.caption2
}
