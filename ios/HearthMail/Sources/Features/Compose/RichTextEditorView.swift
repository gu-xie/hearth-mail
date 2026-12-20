import SwiftUI
import UIKit

// MARK: - Rich Text Commands & Format State

public enum RichTextCommand: Equatable, Sendable {
    case bold
    case italic
    case underline
    case strikethrough
    case bulletList
    case numberedList
    case blockquote
    case insertLink(url: String, text: String?)
    case clearFormatting
    case undo
    case redo
}

public struct RichTextFormatState: Equatable, Sendable {
    public var isBold: Bool = false
    public var isItalic: Bool = false
    public var isUnderline: Bool = false
    public var isStrikethrough: Bool = false
    public var isBulletList: Bool = false
    public var isNumberedList: Bool = false
    public var isBlockquote: Bool = false
    public var isLink: Bool = false
    public var canUndo: Bool = false
    public var canRedo: Bool = false

    public init() {}
}

// MARK: - Custom Attribute Keys

public extension NSAttributedString.Key {
    static let hearthBlockquote = NSAttributedString.Key("com.hearthmail.blockquote")
    static let hearthListKind = NSAttributedString.Key("com.hearthmail.listKind")
}

// MARK: - Semantic HTML <-> NSAttributedString Codec

/// Deterministic, light/dark-safe HTML <-> NSAttributedString serializer.
/// Avoids hardcoded inline text colors so saved drafts remain legible across Light, Dark,
/// and High Contrast appearances when reopened.
public enum RichTextCodec {
    public static let maxOrderedListNumber = 999_999

    public static func defaultFont(largeText: Bool = false) -> UIFont {
        let base = UIFont.systemFont(ofSize: largeText ? 20 : 16, weight: .regular)
        return UIFontMetrics(forTextStyle: .body).scaledFont(for: base)
    }

    public static func font(
        base: UIFont,
        bold: Bool,
        italic: Bool
    ) -> UIFont {
        var traits: UIFontDescriptor.SymbolicTraits = []
        if bold { traits.insert(.traitBold) }
        if italic { traits.insert(.traitItalic) }
        if let descriptor = base.fontDescriptor.withSymbolicTraits(traits) {
            return UIFont(descriptor: descriptor, size: base.pointSize)
        }
        return base
    }

    public static func blockquoteParagraphStyle() -> NSMutableParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.firstLineHeadIndent = 14
        style.headIndent = 14
        style.paragraphSpacingBefore = 4
        style.paragraphSpacing = 4
        return style
    }

    public static func listParagraphStyle() -> NSMutableParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.firstLineHeadIndent = 4
        style.headIndent = 18
        style.paragraphSpacing = 2
        return style
    }

    public static func defaultParagraphStyle() -> NSMutableParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.lineSpacing = 3
        return style
    }

    /// Serializes an `NSAttributedString` into clean semantic HTML without hardcoded theme colors.
    public static func toHTML(_ attributedString: NSAttributedString) -> String {
        let fullString = attributedString.string as NSString
        guard fullString.length > 0 else { return "" }

        var blocks: [String] = []
        var openListTag: String? = nil
        var expectedOrderedNumber: Int? = nil

        func closeListIfNeeded() {
            if let tag = openListTag {
                blocks.append("</\(tag)>")
                openListTag = nil
                expectedOrderedNumber = nil
            }
        }

        var location = 0
        while location < fullString.length {
            let lineRange = fullString.lineRange(for: NSRange(location: location, length: 0))
            let rawLine = fullString.substring(with: lineRange)
            let trimmedNewlineLength: Int
            if rawLine.hasSuffix("\r\n") {
                trimmedNewlineLength = 2
            } else if rawLine.hasSuffix("\n") || rawLine.hasSuffix("\r") {
                trimmedNewlineLength = 1
            } else {
                trimmedNewlineLength = 0
            }

            let contentRange = NSRange(
                location: lineRange.location,
                length: max(0, lineRange.length - trimmedNewlineLength)
            )
            let lineText = fullString.substring(with: contentRange)

            let listKind: String? = {
                guard contentRange.length > 0 else { return nil }
                return attributedString.attribute(.hearthListKind, at: contentRange.location, effectiveRange: nil) as? String
            }()

            let isBlockquote: Bool = {
                guard contentRange.length > 0 else { return false }
                if let val = attributedString.attribute(.hearthBlockquote, at: contentRange.location, effectiveRange: nil) as? Bool {
                    return val
                }
                if listKind == nil,
                   let style = attributedString.attribute(.paragraphStyle, at: contentRange.location, effectiveRange: nil) as? NSParagraphStyle {
                    return style.headIndent >= 12
                }
                return false
            }()

            if listKind == "ul", lineText.hasPrefix("• ") {
                if openListTag != "ul" {
                    closeListIfNeeded()
                    blocks.append("<ul>")
                    openListTag = "ul"
                }
                let itemRange = NSRange(location: contentRange.location + 2, length: max(0, contentRange.length - 2))
                let inner = serializeInlineRuns(attributedString, in: itemRange)
                blocks.append("<li>\(inner)</li>")
            } else if listKind == "ol", let prefix = numberedPrefix(lineText) {
                let clampedNumber = min(max(1, prefix.number), maxOrderedListNumber)
                if openListTag != "ol" || expectedOrderedNumber != clampedNumber {
                    closeListIfNeeded()
                    if clampedNumber != 1 {
                        blocks.append("<ol start=\"\(clampedNumber)\">")
                    } else {
                        blocks.append("<ol>")
                    }
                    openListTag = "ol"
                }
                let itemRange = NSRange(
                    location: contentRange.location + prefix.length,
                    length: max(0, contentRange.length - prefix.length)
                )
                let inner = serializeInlineRuns(attributedString, in: itemRange)
                blocks.append("<li>\(inner)</li>")
                expectedOrderedNumber = clampedNumber < maxOrderedListNumber ? clampedNumber + 1 : nil
            } else {
                closeListIfNeeded()
                let inner = serializeInlineRuns(attributedString, in: contentRange)
                if isBlockquote {
                    blocks.append("<blockquote>\(inner)</blockquote>")
                } else if inner.isEmpty {
                    blocks.append("<p><br></p>")
                } else {
                    blocks.append("<p>\(inner)</p>")
                }
            }

            location = lineRange.location + lineRange.length
        }

        closeListIfNeeded()
        return blocks.joined()
    }

    /// Parses semantic HTML back into a theme-adapted `NSMutableAttributedString`.
    public static func fromHTML(
        _ html: String,
        baseFont: UIFont = defaultFont(),
        textColor: UIColor = .label,
        quoteColor: UIColor = .secondaryLabel,
        linkColor: UIColor? = nil
    ) -> NSMutableAttributedString {
        guard !html.isEmpty else {
            return NSMutableAttributedString()
        }

        // Plain-text fallback if there are no HTML tags or entities
        if !html.contains("<") && !html.contains("&") {
            return NSMutableAttributedString(
                string: html,
                attributes: [
                    .font: baseFont,
                    .foregroundColor: textColor,
                    .paragraphStyle: defaultParagraphStyle()
                ]
            )
        }

        let result = NSMutableAttributedString()
        var boldDepth = 0
        var italicDepth = 0
        var underlineDepth = 0
        var strikeDepth = 0
        var quoteDepth = 0
        var linkStack: [String] = []
        var listStack: [(ordered: Bool, index: Int)] = []

        func currentAttributes() -> [NSAttributedString.Key: Any] {
            var attrs: [NSAttributedString.Key: Any] = [
                .font: font(base: baseFont, bold: boldDepth > 0, italic: italicDepth > 0),
                .foregroundColor: quoteDepth > 0 ? quoteColor : textColor
            ]
            if underlineDepth > 0 {
                attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
            }
            if strikeDepth > 0 {
                attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
            }
            if let href = linkStack.last, let url = isAllowedLinkURL(href) {
                attrs[.link] = url
                if let lc = linkColor {
                    attrs[.foregroundColor] = lc
                }
                attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
            }
            if quoteDepth > 0 {
                attrs[.hearthBlockquote] = true
                attrs[.paragraphStyle] = blockquoteParagraphStyle()
            } else if let activeList = listStack.last {
                attrs[.hearthListKind] = activeList.ordered ? "ol" : "ul"
                attrs[.paragraphStyle] = listParagraphStyle()
            } else {
                attrs[.paragraphStyle] = defaultParagraphStyle()
            }
            return attrs
        }

        func appendNewlineIfNeeded() {
            if result.length > 0 && !result.string.hasSuffix("\n") {
                result.append(NSAttributedString(string: "\n", attributes: currentAttributes()))
            }
        }

        var idx = html.startIndex
        while idx < html.endIndex {
            if html[idx] == "<", let closeIdx = html[idx...].firstIndex(of: ">") {
                let rawTag = String(html[html.index(after: idx)..<closeIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
                idx = html.index(after: closeIdx)

                let isClosing = rawTag.hasPrefix("/")
                let tagBody = isClosing ? String(rawTag.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines) : rawTag
                let tagName = tagBody.split(whereSeparator: { $0.isWhitespace || $0 == "/" }).first.map { String($0).lowercased() } ?? ""

                switch tagName {
                case "b", "strong":
                    boldDepth = max(0, boldDepth + (isClosing ? -1 : 1))
                case "i", "em":
                    italicDepth = max(0, italicDepth + (isClosing ? -1 : 1))
                case "u":
                    underlineDepth = max(0, underlineDepth + (isClosing ? -1 : 1))
                case "s", "del", "strike":
                    strikeDepth = max(0, strikeDepth + (isClosing ? -1 : 1))
                case "a":
                    if isClosing {
                        if !linkStack.isEmpty { linkStack.removeLast() }
                    } else {
                        let href = extractHref(from: tagBody) ?? ""
                        linkStack.append(href)
                    }
                case "blockquote":
                    if isClosing {
                        quoteDepth = max(0, quoteDepth - 1)
                        appendNewlineIfNeeded()
                    } else {
                        appendNewlineIfNeeded()
                        quoteDepth += 1
                    }
                case "ul":
                    if isClosing {
                        if !listStack.isEmpty { listStack.removeLast() }
                        appendNewlineIfNeeded()
                    } else {
                        appendNewlineIfNeeded()
                        listStack.append((ordered: false, index: 0))
                    }
                case "ol":
                    if isClosing {
                        if !listStack.isEmpty { listStack.removeLast() }
                        appendNewlineIfNeeded()
                    } else {
                        appendNewlineIfNeeded()
                        let start = extractStartAttribute(from: tagBody) ?? 1
                        listStack.append((ordered: true, index: start))
                    }
                case "li":
                    if isClosing {
                        appendNewlineIfNeeded()
                    } else {
                        appendNewlineIfNeeded()
                        if !listStack.isEmpty {
                            let lastIdx = listStack.count - 1
                            let prefix: String
                            if listStack[lastIdx].ordered {
                                let num = min(max(1, listStack[lastIdx].index), maxOrderedListNumber)
                                prefix = "\(num). "
                                listStack[lastIdx].index = min(num, maxOrderedListNumber - 1) + 1
                            } else {
                                prefix = "• "
                            }
                            result.append(NSAttributedString(string: prefix, attributes: currentAttributes()))
                        } else {
                            result.append(NSAttributedString(string: "• ", attributes: currentAttributes()))
                        }
                    }
                case "br":
                    result.append(NSAttributedString(string: "\n", attributes: currentAttributes()))
                case "p", "div":
                    if isClosing {
                        appendNewlineIfNeeded()
                    } else if result.length > 0 && !result.string.hasSuffix("\n") {
                        result.append(NSAttributedString(string: "\n", attributes: currentAttributes()))
                    }
                default:
                    break
                }
            } else {
                let nextTag = html[idx...].firstIndex(of: "<") ?? html.endIndex
                let rawChunk = String(html[idx..<nextTag])
                idx = nextTag
                let decoded = decodeHTMLEntities(rawChunk)
                if !decoded.isEmpty {
                    result.append(NSAttributedString(string: decoded, attributes: currentAttributes()))
                }
            }
        }

        // Trim a single trailing newline emitted by closing block tags
        while result.length > 0 && result.string.hasSuffix("\n") {
            let lastCharRange = NSRange(location: result.length - 1, length: 1)
            // Keep intentional blank lines, only trim the final block separator
            result.deleteCharacters(in: lastCharRange)
            break
        }

        return result
    }

    // MARK: - Helpers

    private static func serializeInlineRuns(_ attributedString: NSAttributedString, in range: NSRange) -> String {
        guard range.length > 0 else { return "" }
        let nsString = attributedString.string as NSString
        var output = ""

        attributedString.enumerateAttributes(in: range, options: []) { attrs, subRange, _ in
            let text = escapeHTML(nsString.substring(with: subRange))
            var segment = text

            let font = attrs[.font] as? UIFont
            let traits = font?.fontDescriptor.symbolicTraits ?? []
            let isBold = traits.contains(.traitBold)
            let isItalic = traits.contains(.traitItalic)
            let isUnderline = (attrs[.underlineStyle] as? Int ?? 0) != 0
            let isStrike = (attrs[.strikethroughStyle] as? Int ?? 0) != 0
            let hadLink = attrs[.link] != nil
            let linkHref: String? = {
                let raw: String?
                if let url = attrs[.link] as? URL {
                    raw = url.absoluteString
                } else if let str = attrs[.link] as? String {
                    raw = str
                } else {
                    raw = nil
                }
                guard let raw, let safeURL = isAllowedLinkURL(raw) else { return nil }
                return safeURL.absoluteString
            }()

            if isStrike { segment = "<s>\(segment)</s>" }
            if isUnderline && !hadLink { segment = "<u>\(segment)</u>" }
            if isItalic { segment = "<i>\(segment)</i>" }
            if isBold { segment = "<b>\(segment)</b>" }
            if let href = linkHref, !href.isEmpty {
                segment = "<a href=\"\(escapeHTML(href))\">\(segment)</a>"
            }

            output.append(segment)
        }

        return output
    }

    private static func escapeHTML(_ text: String) -> String {
        text
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }

    private static func decodeHTMLEntities(_ text: String) -> String {
        text
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&#39;", with: "'")
            .replacingOccurrences(of: "&apos;", with: "'")
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&nbsp;", with: " ")
            .replacingOccurrences(of: "&amp;", with: "&")
    }

    private static func extractHref(from tagBody: String) -> String? {
        let pattern = #"href\s*=\s*["']([^"']+)["']"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
            return nil
        }
        let ns = tagBody as NSString
        guard let match = regex.firstMatch(in: tagBody, range: NSRange(location: 0, length: ns.length)),
              match.numberOfRanges >= 2 else {
            return nil
        }
        return decodeHTMLEntities(ns.substring(with: match.range(at: 1)))
    }

    public static func isAllowedLinkURL(_ href: String) -> URL? {
        let trimmed = href.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased() else {
            return nil
        }
        switch scheme {
        case "http", "https":
            guard let host = url.host, !host.isEmpty else { return nil }
            return url
        case "mailto":
            guard trimmed.count > 7 else { return nil }
            return url
        default:
            return nil
        }
    }

    private static func extractStartAttribute(from tagBody: String) -> Int? {
        let pattern = #"\bstart\s*=\s*(?:["'](\d+)["']|(\d+))"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
            return nil
        }
        let ns = tagBody as NSString
        guard let match = regex.firstMatch(in: tagBody, range: NSRange(location: 0, length: ns.length)) else {
            return nil
        }
        let raw: String
        if match.range(at: 1).location != NSNotFound {
            raw = ns.substring(with: match.range(at: 1))
        } else if match.range(at: 2).location != NSNotFound {
            raw = ns.substring(with: match.range(at: 2))
        } else {
            return nil
        }
        guard let value = Int(raw) else {
            return raw.contains(where: { $0 != "0" }) ? maxOrderedListNumber : 1
        }
        return min(max(1, value), maxOrderedListNumber)
    }

    public static func numberedPrefix(_ line: String) -> (length: Int, number: Int)? {
        let ns = line as NSString
        guard let regex = try? NSRegularExpression(pattern: #"^(\d+)\.\s"#),
              let match = regex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)),
              match.numberOfRanges >= 2 else {
            return nil
        }
        let digits = ns.substring(with: match.range(at: 1))
        let number: Int
        if let parsed = Int(digits) {
            number = min(max(1, parsed), maxOrderedListNumber)
        } else {
            number = digits.contains(where: { $0 != "0" }) ? maxOrderedListNumber : 1
        }
        return (length: match.range.length, number: number)
    }

    public static func numberedPrefixLength(_ line: String) -> Int? {
        numberedPrefix(line)?.length
    }
}

// MARK: - Rich Text Editor Controller

@MainActor
public final class RichTextEditorController: ObservableObject {
    @Published public var formatState = RichTextFormatState()
    @Published public var selectedRange = NSRange(location: 0, length: 0)
    @Published public var dynamicHeight: CGFloat = 180

    weak var textView: UITextView?
    var onContentChange: ((String, String) -> Void)?

    private var currentPalette: HearthPalette = .light
    private var currentLargeText: Bool = false
    private var currentBasePointSize: CGFloat = 0
    private var isProgrammaticUpdate: Bool = false

    public init() {}

    public var hasSelection: Bool {
        selectedRange.length > 0
    }

    public func currentPlainText() -> String {
        textView?.text ?? ""
    }

    public func currentHTML() -> String {
        guard let attributed = textView?.attributedText else { return "" }
        return RichTextCodec.toHTML(attributed)
    }

    public func load(
        plainText: String,
        html: String?,
        palette: HearthPalette,
        largeText: Bool
    ) {
        currentPalette = palette
        currentLargeText = largeText

        guard let tv = textView else { return }
        let baseFont = RichTextCodec.defaultFont(largeText: largeText)
        currentBasePointSize = baseFont.pointSize
        let inkColor = UIColor(palette.ink)
        let mutedColor = UIColor(palette.muted)

        let attributed: NSAttributedString
        if let html, !html.isEmpty {
            attributed = RichTextCodec.fromHTML(
                html, baseFont: baseFont, textColor: inkColor, quoteColor: mutedColor, linkColor: inkColor
            )
        } else {
            // A forwarded address in angle brackets is plain text, not editor markup.
            attributed = NSAttributedString(string: plainText, attributes: defaultTypingAttributes())
        }

        isProgrammaticUpdate = true
        tv.attributedText = attributed
        tv.typingAttributes = defaultTypingAttributes()
        tv.selectedRange = NSRange(location: attributed.length, length: 0)
        isProgrammaticUpdate = false

        publishAfterLayout(tv)
    }

    public func updateTheme(palette: HearthPalette, largeText: Bool) {
        let baseFont = RichTextCodec.defaultFont(largeText: largeText)
        let changed = (palette != currentPalette)
            || (largeText != currentLargeText)
            || (abs(baseFont.pointSize - currentBasePointSize) > 0.01)
        currentPalette = palette
        currentLargeText = largeText
        currentBasePointSize = baseFont.pointSize
        guard changed, let tv = textView else { return }

        let savedSelection = tv.selectedRange
        let inkColor = UIColor(palette.ink)
        let mutedColor = UIColor(palette.muted)

        isProgrammaticUpdate = true
        tv.undoManager?.disableUndoRegistration()
        defer {
            tv.undoManager?.enableUndoRegistration()
            isProgrammaticUpdate = false
        }

        tv.tintColor = inkColor
        tv.linkTextAttributes = [
            .foregroundColor: inkColor,
            .underlineStyle: NSUnderlineStyle.single.rawValue
        ]

        let storage = tv.textStorage
        let fullLength = storage.length
        if fullLength > 0 {
            let fullRange = NSRange(location: 0, length: fullLength)
            storage.beginEditing()
            storage.enumerateAttributes(in: fullRange, options: []) { attrs, subRange, _ in
                let existingFont = attrs[.font] as? UIFont
                let traits = existingFont?.fontDescriptor.symbolicTraits ?? []
                let updatedFont = RichTextCodec.font(
                    base: baseFont,
                    bold: traits.contains(.traitBold),
                    italic: traits.contains(.traitItalic)
                )
                storage.addAttribute(.font, value: updatedFont, range: subRange)

                let isQuote = (attrs[.hearthBlockquote] as? Bool) == true
                let hasLink = attrs[.link] != nil
                storage.addAttribute(.foregroundColor, value: (isQuote && !hasLink) ? mutedColor : inkColor, range: subRange)
            }
            storage.endEditing()
        }

        tv.typingAttributes = rethemedTypingAttributes(
            tv.typingAttributes,
            baseFont: baseFont,
            inkColor: inkColor,
            mutedColor: mutedColor
        )
        let clampedLoc = min(savedSelection.location, storage.length)
        let clampedLen = min(savedSelection.length, max(0, storage.length - clampedLoc))
        tv.selectedRange = NSRange(location: clampedLoc, length: clampedLen)
        publishAfterLayout(tv)
    }

    private func rethemedTypingAttributes(
        _ typing: [NSAttributedString.Key: Any],
        baseFont: UIFont,
        inkColor: UIColor,
        mutedColor: UIColor
    ) -> [NSAttributedString.Key: Any] {
        var updated = typing
        let existingFont = typing[.font] as? UIFont
        let traits = existingFont?.fontDescriptor.symbolicTraits ?? []
        updated[.font] = RichTextCodec.font(
            base: baseFont,
            bold: traits.contains(.traitBold),
            italic: traits.contains(.traitItalic)
        )
        let isQuote = (typing[.hearthBlockquote] as? Bool) == true
        let hasLink = typing[.link] != nil
        updated[.foregroundColor] = (isQuote && !hasLink) ? mutedColor : inkColor
        if updated[.paragraphStyle] == nil {
            updated[.paragraphStyle] = RichTextCodec.defaultParagraphStyle()
        }
        return updated
    }

    /// makeUIView and updateUIView run inside a SwiftUI update. Publish
    /// measured height and selection on the next turn, after UIKit lays out.
    private func publishAfterLayout(_ view: UITextView) {
        Task { @MainActor [weak self, weak view] in
            guard let self, let view, view === self.textView else { return }
            self.handleSelectionDidChange()
            self.recalculateHeight()
        }
    }

    public func execute(_ command: RichTextCommand) {
        guard let tv = textView else { return }

        switch command {
        case .undo:
            tv.undoManager?.undo()
            syncAfterMutation()
        case .redo:
            tv.undoManager?.redo()
            syncAfterMutation()
        case .bold:
            toggleFontTrait(.traitBold)
        case .italic:
            toggleFontTrait(.traitItalic)
        case .underline:
            toggleAttribute(.underlineStyle, onValue: NSUnderlineStyle.single.rawValue)
        case .strikethrough:
            toggleAttribute(.strikethroughStyle, onValue: NSUnderlineStyle.single.rawValue)
        case .bulletList:
            toggleList(ordered: false)
        case .numberedList:
            toggleList(ordered: true)
        case .blockquote:
            toggleBlockquote()
        case .insertLink(let urlString, let displayText):
            insertLink(urlString: urlString, displayText: displayText)
        case .clearFormatting:
            clearFormatting()
        }
    }

    /// Replaces the selected range (or entire body when `range == nil`) with plain text,
    /// registering an undoable action on the editor's `UndoManager`.
    public func replaceText(in range: NSRange?, with replacement: String) {
        guard let tv = textView else { return }
        let fullLength = tv.attributedText.length
        let targetRange: NSRange
        if let r = range {
            guard Range(r, in: tv.text ?? "") != nil else { return }
            targetRange = r
        } else {
            targetRange = NSRange(location: 0, length: fullLength)
        }

        let newAttr = NSAttributedString(string: replacement, attributes: defaultTypingAttributes())
        applyUndoableEdit(in: targetRange, replacement: newAttr) {
            NSRange(location: targetRange.location + newAttr.length, length: 0)
        }
    }

    // MARK: - Formatting Implementations

    private func defaultTypingAttributes() -> [NSAttributedString.Key: Any] {
        [
            .font: RichTextCodec.defaultFont(largeText: currentLargeText),
            .foregroundColor: UIColor(currentPalette.ink),
            .paragraphStyle: RichTextCodec.defaultParagraphStyle()
        ]
    }

    private func toggleFontTrait(_ trait: UIFontDescriptor.SymbolicTraits) {
        guard let tv = textView else { return }
        let range = tv.selectedRange

        if range.length == 0 {
            var typing = tv.typingAttributes
            let currentFont = (typing[.font] as? UIFont) ?? RichTextCodec.defaultFont(largeText: currentLargeText)
            var traits = currentFont.fontDescriptor.symbolicTraits
            if traits.contains(trait) {
                traits.remove(trait)
            } else {
                traits.insert(trait)
            }
            if let desc = currentFont.fontDescriptor.withSymbolicTraits(traits) {
                typing[.font] = UIFont(descriptor: desc, size: currentFont.pointSize)
                tv.typingAttributes = typing
            }
            refreshFormatState()
            return
        }

        let mutable = NSMutableAttributedString(attributedString: tv.attributedText.attributedSubstring(from: range))
        let shouldEnable = !selectionHasTrait(trait, in: range, storage: tv.textStorage)

        mutable.enumerateAttribute(.font, in: NSRange(location: 0, length: mutable.length), options: []) { value, subRange, _ in
            let currentFont = (value as? UIFont) ?? RichTextCodec.defaultFont(largeText: currentLargeText)
            var traits = currentFont.fontDescriptor.symbolicTraits
            if shouldEnable {
                traits.insert(trait)
            } else {
                traits.remove(trait)
            }
            if let desc = currentFont.fontDescriptor.withSymbolicTraits(traits) {
                mutable.addAttribute(.font, value: UIFont(descriptor: desc, size: currentFont.pointSize), range: subRange)
            }
        }

        applyUndoableEdit(in: range, replacement: mutable) { range }
    }

    private func toggleAttribute(_ key: NSAttributedString.Key, onValue: Int) {
        guard let tv = textView else { return }
        let range = tv.selectedRange

        if range.length == 0 {
            var typing = tv.typingAttributes
            let active = (typing[key] as? Int ?? 0) != 0
            if active {
                typing.removeValue(forKey: key)
            } else {
                typing[key] = onValue
            }
            tv.typingAttributes = typing
            refreshFormatState()
            return
        }

        let mutable = NSMutableAttributedString(attributedString: tv.attributedText.attributedSubstring(from: range))
        let currentlyActive = selectionHasIntAttribute(key, in: range, storage: tv.textStorage)
        let fullSub = NSRange(location: 0, length: mutable.length)
        if currentlyActive {
            mutable.removeAttribute(key, range: fullSub)
        } else {
            mutable.addAttribute(key, value: onValue, range: fullSub)
        }
        applyUndoableEdit(in: range, replacement: mutable) { range }
    }

    private func toggleList(ordered: Bool) {
        guard let tv = textView else { return }
        let fullText = tv.textStorage.string as NSString
        let sel = tv.selectedRange
        let paraRange = fullText.paragraphRange(for: sel)
        let targetKind = ordered ? "ol" : "ul"

        if paraRange.length == 0 {
            let prefix = ordered ? "1. " : "• "
            var attrs = defaultTypingAttributes()
            attrs[.hearthListKind] = targetKind
            attrs[.paragraphStyle] = RichTextCodec.listParagraphStyle()
            let attrPrefix = NSAttributedString(string: prefix, attributes: attrs)
            applyUndoableEdit(in: sel, replacement: attrPrefix) {
                NSRange(location: sel.location + attrPrefix.length, length: 0)
            }
            return
        }

        let rawChunk = fullText.substring(with: paraRange)
        let lines = rawChunk.components(separatedBy: "\n")
        var lineOffsets: [Int] = []
        var cursor = paraRange.location
        for line in lines {
            lineOffsets.append(cursor)
            cursor += (line as NSString).length + 1
        }

        let lineInfos: [(range: NSRange, text: String, listKind: String?)] = lines.enumerated().compactMap { idx, line in
            let isTrailingEmpty = (idx == lines.count - 1 && line.isEmpty && rawChunk.hasSuffix("\n"))
            if isTrailingEmpty { return nil }
            let offset = lineOffsets[idx]
            let lineLen = (line as NSString).length
            let kind: String? = (offset < tv.textStorage.length && lineLen > 0)
                ? (tv.textStorage.attribute(.hearthListKind, at: offset, effectiveRange: nil) as? String)
                : nil
            return (range: NSRange(location: offset, length: lineLen), text: line, listKind: kind)
        }

        let allAlreadyTarget = !lineInfos.isEmpty && lineInfos.allSatisfy { info in
            if ordered {
                return info.listKind == "ol" && RichTextCodec.numberedPrefixLength(info.text) != nil
            } else {
                return info.listKind == "ul" && info.text.hasPrefix("• ")
            }
        }

        let replacement = NSMutableAttributedString()
        var number = 1
        for (pos, info) in lineInfos.enumerated() {
            var stripLength = 0
            if info.listKind == "ul", info.text.hasPrefix("• ") {
                stripLength = 2
            } else if info.listKind == "ol", let len = RichTextCodec.numberedPrefixLength(info.text) {
                stripLength = len
            }

            let bodyRange = NSRange(
                location: info.range.location + stripLength,
                length: max(0, info.range.length - stripLength)
            )
            let mutableLine = NSMutableAttributedString(
                attributedString: tv.textStorage.attributedSubstring(from: bodyRange)
            )
            let bodySub = NSRange(location: 0, length: mutableLine.length)

            var prefixAttrs = defaultTypingAttributes()
            if allAlreadyTarget {
                mutableLine.removeAttribute(.hearthListKind, range: bodySub)
                mutableLine.addAttribute(.paragraphStyle, value: RichTextCodec.defaultParagraphStyle(), range: bodySub)
            } else {
                let listStyle = RichTextCodec.listParagraphStyle()
                prefixAttrs[.hearthListKind] = targetKind
                prefixAttrs[.paragraphStyle] = listStyle
                let prefixText: String
                if ordered {
                    prefixText = "\(number). "
                    number = min(number, RichTextCodec.maxOrderedListNumber - 1) + 1
                } else {
                    prefixText = "• "
                }
                mutableLine.addAttribute(.hearthListKind, value: targetKind, range: bodySub)
                mutableLine.addAttribute(.paragraphStyle, value: listStyle, range: bodySub)
                mutableLine.insert(NSAttributedString(string: prefixText, attributes: prefixAttrs), at: 0)
            }

            replacement.append(mutableLine)
            if pos < lineInfos.count - 1 || rawChunk.hasSuffix("\n") {
                replacement.append(NSAttributedString(string: "\n", attributes: prefixAttrs))
            }
        }

        applyUndoableEdit(in: paraRange, replacement: replacement) {
            NSRange(location: paraRange.location + replacement.length, length: 0)
        }
    }

    private func toggleBlockquote() {
        guard let tv = textView else { return }
        let fullText = tv.textStorage.string as NSString
        let sel = tv.selectedRange
        let paraRange = fullText.paragraphRange(for: sel)

        if paraRange.length == 0 {
            var typing = tv.typingAttributes
            let active = (typing[.hearthBlockquote] as? Bool) ?? false
            if active {
                typing.removeValue(forKey: .hearthBlockquote)
                typing[.paragraphStyle] = RichTextCodec.defaultParagraphStyle()
                typing[.foregroundColor] = UIColor(currentPalette.ink)
            } else {
                typing[.hearthBlockquote] = true
                typing[.paragraphStyle] = RichTextCodec.blockquoteParagraphStyle()
                typing[.foregroundColor] = UIColor(currentPalette.muted)
            }
            tv.typingAttributes = typing
            refreshFormatState()
            return
        }

        let isQuoted = (tv.textStorage.attribute(.hearthBlockquote, at: paraRange.location, effectiveRange: nil) as? Bool) ?? false
        let mutable = NSMutableAttributedString(attributedString: tv.attributedText.attributedSubstring(from: paraRange))
        let sub = NSRange(location: 0, length: mutable.length)
        if isQuoted {
            mutable.removeAttribute(.hearthBlockquote, range: sub)
            mutable.addAttribute(.paragraphStyle, value: RichTextCodec.defaultParagraphStyle(), range: sub)
            mutable.addAttribute(.foregroundColor, value: UIColor(currentPalette.ink), range: sub)
        } else {
            mutable.addAttribute(.hearthBlockquote, value: true, range: sub)
            mutable.addAttribute(.paragraphStyle, value: RichTextCodec.blockquoteParagraphStyle(), range: sub)
            mutable.addAttribute(.foregroundColor, value: UIColor(currentPalette.muted), range: sub)
        }

        applyUndoableEdit(in: paraRange, replacement: mutable) { sel }
    }

    private func insertLink(urlString: String, displayText: String?) {
        guard let tv = textView, let url = URL(string: urlString) else { return }
        let range = tv.selectedRange
        var linkAttrs = defaultTypingAttributes()
        linkAttrs[.link] = url
        linkAttrs[.underlineStyle] = NSUnderlineStyle.single.rawValue

        if range.length > 0 {
            let mutable = NSMutableAttributedString(attributedString: tv.attributedText.attributedSubstring(from: range))
            let sub = NSRange(location: 0, length: mutable.length)
            mutable.addAttribute(.link, value: url, range: sub)
            mutable.addAttribute(.underlineStyle, value: NSUnderlineStyle.single.rawValue, range: sub)
            applyUndoableEdit(in: range, replacement: mutable) {
                NSRange(location: range.location + range.length, length: 0)
            }
        } else {
            let label = (displayText?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                ? displayText!.trimmingCharacters(in: .whitespacesAndNewlines)
                : urlString
            let inserted = NSAttributedString(string: label, attributes: linkAttrs)
            applyUndoableEdit(in: range, replacement: inserted) {
                NSRange(location: range.location + inserted.length, length: 0)
            }
        }

        // Reset typing attributes after link so subsequent typing isn't linked
        tv.typingAttributes = defaultTypingAttributes()
        refreshFormatState()
    }

    private func clearFormatting() {
        guard let tv = textView else { return }
        let range = tv.selectedRange
        let targetRange: NSRange
        if range.length > 0 {
            targetRange = range
        } else if tv.attributedText.length > 0 {
            targetRange = (tv.textStorage.string as NSString).paragraphRange(for: range)
        } else {
            tv.typingAttributes = defaultTypingAttributes()
            refreshFormatState()
            return
        }

        let nsText = tv.textStorage.string as NSString
        var cursor = targetRange.location
        let rawLines = nsText.substring(with: targetRange).components(separatedBy: "\n")
        let cleanedLines = rawLines.map { line -> String in
            defer { cursor += (line as NSString).length + 1 }
            guard !line.isEmpty, cursor < tv.textStorage.length else { return line }
            let kind = tv.textStorage.attribute(.hearthListKind, at: cursor, effectiveRange: nil) as? String
            if kind == "ul", line.hasPrefix("• ") { return String(line.dropFirst(2)) }
            if kind == "ol", let len = RichTextCodec.numberedPrefixLength(line) { return String(line.dropFirst(len)) }
            return line
        }
        let plain = cleanedLines.joined(separator: "\n")

        let clean = NSAttributedString(string: plain, attributes: defaultTypingAttributes())
        applyUndoableEdit(in: targetRange, replacement: clean) {
            NSRange(location: targetRange.location + clean.length, length: 0)
        }
        tv.typingAttributes = defaultTypingAttributes()
        refreshFormatState()
    }

    // MARK: - Undoable Mutation Helper

    private func applyUndoableEdit(
        in range: NSRange,
        replacement: NSAttributedString,
        newSelection: () -> NSRange
    ) {
        guard let tv = textView else { return }
        let previous = tv.attributedText.attributedSubstring(from: range)
        let replacementRange = NSRange(location: range.location, length: replacement.length)

        isProgrammaticUpdate = true
        tv.textStorage.beginEditing()
        tv.textStorage.replaceCharacters(in: range, with: replacement)
        tv.textStorage.endEditing()
        tv.selectedRange = newSelection()
        isProgrammaticUpdate = false

        tv.undoManager?.registerUndo(withTarget: self) { target in
            target.applyUndoableEdit(in: replacementRange, replacement: previous) {
                NSRange(location: range.location, length: previous.length)
            }
        }

        syncAfterMutation()
    }

    // MARK: - State Sync

    func handleTextDidChange() {
        guard !isProgrammaticUpdate else { return }
        syncAfterMutation()
    }

    func handleSelectionDidChange() {
        guard !isProgrammaticUpdate, let tv = textView else { return }
        if selectedRange != tv.selectedRange {
            selectedRange = tv.selectedRange
        }
        refreshFormatState()
    }

    private func syncAfterMutation() {
        guard let tv = textView else { return }
        selectedRange = tv.selectedRange
        refreshFormatState()
        recalculateHeight()
        onContentChange?(tv.text ?? "", RichTextCodec.toHTML(tv.attributedText ?? NSAttributedString()))
    }

    func recalculateHeight() {
        guard let tv = textView else { return }
        let width = max(tv.bounds.width, 280)
        let fitted = tv.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let target = max(170, ceil(fitted.height) + 12)
        if abs(dynamicHeight - target) > 2 {
            dynamicHeight = target
        }
    }

    public func refreshFormatState() {
        guard let tv = textView else { return }
        var state = RichTextFormatState()
        let range = tv.selectedRange
        let storage = tv.textStorage

        if range.length > 0 && range.location + range.length <= storage.length {
            state.isBold = selectionHasTrait(.traitBold, in: range, storage: storage)
            state.isItalic = selectionHasTrait(.traitItalic, in: range, storage: storage)
            state.isUnderline = selectionHasIntAttribute(.underlineStyle, in: range, storage: storage)
            state.isStrikethrough = selectionHasIntAttribute(.strikethroughStyle, in: range, storage: storage)
            state.isLink = storage.attribute(.link, at: range.location, effectiveRange: nil) != nil
        } else {
            let typing = tv.typingAttributes
            let font = (typing[.font] as? UIFont) ?? RichTextCodec.defaultFont(largeText: currentLargeText)
            let traits = font.fontDescriptor.symbolicTraits
            state.isBold = traits.contains(.traitBold)
            state.isItalic = traits.contains(.traitItalic)
            state.isUnderline = (typing[.underlineStyle] as? Int ?? 0) != 0
            state.isStrikethrough = (typing[.strikethroughStyle] as? Int ?? 0) != 0
            state.isLink = typing[.link] != nil
        }

        let nsText = storage.string as NSString
        if nsText.length > 0 {
            let safeLoc = min(range.location, max(0, nsText.length - 1))
            let paraRange = nsText.paragraphRange(for: NSRange(location: safeLoc, length: 0))
            let line = nsText.substring(with: paraRange)
            let listKind: String? = paraRange.location < storage.length
                ? (storage.attribute(.hearthListKind, at: paraRange.location, effectiveRange: nil) as? String)
                : nil
            state.isBulletList = listKind == "ul" && line.hasPrefix("• ")
            state.isNumberedList = listKind == "ol" && RichTextCodec.numberedPrefixLength(line) != nil
            if paraRange.location < storage.length {
                state.isBlockquote = (storage.attribute(.hearthBlockquote, at: paraRange.location, effectiveRange: nil) as? Bool) ?? false
            }
        } else {
            state.isBlockquote = (tv.typingAttributes[.hearthBlockquote] as? Bool) ?? false
        }

        state.canUndo = tv.undoManager?.canUndo ?? false
        state.canRedo = tv.undoManager?.canRedo ?? false

        if formatState != state {
            formatState = state
        }
    }

    private func selectionHasTrait(
        _ trait: UIFontDescriptor.SymbolicTraits,
        in range: NSRange,
        storage: NSTextStorage
    ) -> Bool {
        var allHaveTrait = true
        storage.enumerateAttribute(.font, in: range, options: []) { value, _, stop in
            let font = value as? UIFont
            if !(font?.fontDescriptor.symbolicTraits.contains(trait) ?? false) {
                allHaveTrait = false
                stop.pointee = true
            }
        }
        return allHaveTrait
    }

    private func selectionHasIntAttribute(
        _ key: NSAttributedString.Key,
        in range: NSRange,
        storage: NSTextStorage
    ) -> Bool {
        var allHave = true
        storage.enumerateAttribute(key, in: range, options: []) { value, _, stop in
            if (value as? Int ?? 0) == 0 {
                allHave = false
                stop.pointee = true
            }
        }
        return allHave
    }
}

// MARK: - SwiftUI UIViewRepresentable

public struct RichTextEditorView: UIViewRepresentable {
    @ObservedObject public var controller: RichTextEditorController
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    public let initialPlainText: String
    public let initialHTML: String?
    public let placeholder: String
    public let palette: HearthPalette
    public let largeText: Bool
    public let onContentChange: (String, String) -> Void

    public init(
        controller: RichTextEditorController,
        initialPlainText: String,
        initialHTML: String?,
        placeholder: String = "Write a message…",
        palette: HearthPalette,
        largeText: Bool = false,
        onContentChange: @escaping (String, String) -> Void
    ) {
        self.controller = controller
        self.initialPlainText = initialPlainText
        self.initialHTML = initialHTML
        self.placeholder = placeholder
        self.palette = palette
        self.largeText = largeText
        self.onContentChange = onContentChange
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(controller: controller)
    }

    public func makeUIView(context: Context) -> BlockquoteTextView {
        let textView = BlockquoteTextView()
        textView.delegate = context.coordinator
        textView.backgroundColor = .clear
        textView.isScrollEnabled = false
        textView.allowsEditingTextAttributes = true
        textView.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        textView.setContentHuggingPriority(.defaultLow, for: .horizontal)
        textView.textContainerInset = UIEdgeInsets(top: 10, left: 0, bottom: 16, right: 0)
        textView.textContainer.lineFragmentPadding = 0
        textView.textContainer.widthTracksTextView = true
        textView.keyboardDismissMode = .interactive
        textView.adjustsFontForContentSizeCategory = true
        textView.accessibilityLabel = "Message body"
        textView.tintColor = UIColor(palette.ink)
        textView.quoteBarColor = UIColor(palette.muted)
        textView.linkTextAttributes = [
            .foregroundColor: UIColor(palette.ink),
            .underlineStyle: NSUnderlineStyle.single.rawValue
        ]

        let placeholderLabel = UILabel()
        placeholderLabel.text = placeholder
        placeholderLabel.font = RichTextCodec.defaultFont(largeText: largeText)
        placeholderLabel.adjustsFontForContentSizeCategory = true
        placeholderLabel.textColor = UIColor(palette.muted)
        placeholderLabel.translatesAutoresizingMaskIntoConstraints = false
        placeholderLabel.isUserInteractionEnabled = false
        textView.addSubview(placeholderLabel)
        NSLayoutConstraint.activate([
            placeholderLabel.topAnchor.constraint(equalTo: textView.topAnchor, constant: 10),
            placeholderLabel.leadingAnchor.constraint(equalTo: textView.leadingAnchor, constant: 0),
            placeholderLabel.trailingAnchor.constraint(lessThanOrEqualTo: textView.trailingAnchor)
        ])
        context.coordinator.placeholderLabel = placeholderLabel

        controller.textView = textView
        controller.onContentChange = onContentChange
        controller.load(
            plainText: initialPlainText,
            html: initialHTML,
            palette: palette,
            largeText: largeText
        )
        placeholderLabel.isHidden = !textView.text.isEmpty

        return textView
    }

    public func updateUIView(_ uiView: BlockquoteTextView, context: Context) {
        let _ = dynamicTypeSize
        controller.onContentChange = onContentChange
        uiView.quoteBarColor = UIColor(palette.muted)
        controller.updateTheme(palette: palette, largeText: largeText)
        context.coordinator.placeholderLabel?.textColor = UIColor(palette.muted)
        context.coordinator.placeholderLabel?.font = RichTextCodec.defaultFont(largeText: largeText)
        context.coordinator.placeholderLabel?.isHidden = !uiView.text.isEmpty
        uiView.setNeedsDisplay()
    }

    public func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: BlockquoteTextView,
        context: Context
    ) -> CGSize? {
        let proposedWidth = proposal.width ?? uiView.bounds.width
        let resolvedWidth = proposedWidth > 0 ? proposedWidth : 320
        let fitted = uiView.sizeThatFits(CGSize(width: resolvedWidth, height: .greatestFiniteMagnitude))
        return CGSize(width: resolvedWidth, height: max(170, ceil(fitted.height) + 12))
    }

    public final class Coordinator: NSObject, UITextViewDelegate {
        let controller: RichTextEditorController
        weak var placeholderLabel: UILabel?

        init(controller: RichTextEditorController) {
            self.controller = controller
        }

        public func textViewDidChange(_ textView: UITextView) {
            placeholderLabel?.isHidden = !textView.text.isEmpty
            controller.handleTextDidChange()
            textView.setNeedsDisplay()
        }

        public func textViewDidChangeSelection(_ textView: UITextView) {
            controller.handleSelectionDidChange()
        }
    }
}

/// Custom `UITextView` that renders a crisp left vertical bar for `.hearthBlockquote` paragraphs.
public final class BlockquoteTextView: UITextView {
    var quoteBarColor: UIColor = .secondaryLabel

    public override var intrinsicContentSize: CGSize {
        let size = super.intrinsicContentSize
        return CGSize(width: UIView.noIntrinsicMetric, height: max(170, size.height))
    }

    public override func draw(_ rect: CGRect) {
        super.draw(rect)
        guard let ctx = UIGraphicsGetCurrentContext(), textStorage.length > 0 else { return }

        ctx.saveGState()
        quoteBarColor.setFill()

        let fullRange = NSRange(location: 0, length: textStorage.length)
        textStorage.enumerateAttribute(.hearthBlockquote, in: fullRange, options: []) { value, range, _ in
            guard (value as? Bool) == true else { return }
            let glyphRange = layoutManager.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            let bounding = layoutManager.boundingRect(forGlyphRange: glyphRange, in: textContainer)
            let barRect = CGRect(
                x: textContainerInset.left + 2,
                y: textContainerInset.top + bounding.minY + 2,
                width: 3,
                height: max(16, bounding.height - 4)
            )
            let path = UIBezierPath(roundedRect: barRect, cornerRadius: 1.5)
            path.fill()
        }

        ctx.restoreGState()
    }
}
