import SwiftUI

/// Hybrid typography scale: Serif headings & email subjects paired with crisp Sans-serif UI controls.
public enum HearthTypography {
    // MARK: - Serif Headings & Editorial Mail Copy
    public static let navTitleActive = Font.system(size: 34, weight: .regular, design: .serif)
    public static let navTitleInactive = Font.system(size: 22, weight: .regular, design: .serif)
    public static let sheetTitle = Font.system(size: 28, weight: .regular, design: .serif)
    public static let sectionHeading = Font.system(size: 23, weight: .regular, design: .serif)
    public static let conversationSubject = Font.system(size: 26, weight: .regular, design: .serif)
    public static let rowSubject = Font.system(size: 16, weight: .regular, design: .serif)

    public static func letterBody(large: Bool = false) -> Font {
        Font.system(size: large ? 21 : 17, weight: .regular, design: .serif)
    }

    // MARK: - Sans-Serif UI Controls
    public static let senderName = Font.system(size: 15, weight: .semibold, design: .default)
    public static let rowPreview = Font.system(size: 13, weight: .regular, design: .default)
    public static let timestamp = Font.system(size: 12, weight: .regular, design: .default)
    public static let chip = Font.system(size: 12, weight: .medium, design: .default)
    public static let tag = Font.system(size: 11, weight: .medium, design: .default)
    public static let caption = Font.system(size: 11, weight: .semibold, design: .default)
    public static let control = Font.system(size: 14, weight: .medium, design: .default)
    public static let controlBold = Font.system(size: 14, weight: .semibold, design: .default)
    public static let body = Font.system(size: 15, weight: .regular, design: .default)
    public static let eventBlock = Font.system(size: 12, weight: .medium, design: .default)
    public static let hourLabel = Font.system(size: 11, weight: .regular, design: .default)
}
