import SwiftUI

/// Hybrid typography scale: Serif headings & email subjects paired with crisp Sans-serif UI controls.
/// All tokens use semantic Dynamic Type text styles so larger system text scales smoothly while
/// preserving Direction D's compact hierarchy at the default `.large` size.
public enum HearthTypography {
    // MARK: - Serif Headings & Editorial Mail Copy
    public static let navTitleActive = Font.system(.largeTitle, design: .serif)
    public static let navTitleInactive = Font.system(.title2, design: .serif)
    public static let sheetTitle = Font.system(.title, design: .serif)
    public static let sectionHeading = Font.system(.title2, design: .serif)
    public static let conversationSubject = Font.system(.title, design: .serif)
    public static let rowSubject = Font.system(.callout, design: .serif)

    public static func letterBody(large: Bool = false) -> Font {
        large
            ? Font.system(.title3, design: .serif)
            : Font.system(.body, design: .serif)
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
