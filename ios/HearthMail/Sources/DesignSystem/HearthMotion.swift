import SwiftUI
import UIKit

/// Canonical motion vocabulary for Hearth Mail iOS ("Warm Glass & Hearthlight").
public enum HearthMotion {
    /// Crisp spring for chips, segmented thumbs, rail pills, and quick selections.
    public static let snappy = Animation.spring(response: 0.24, dampingFraction: 0.84)
    /// Fluid spring for workspace tab transitions, reader slides, and scroll-reactive chrome.
    public static let fluid = Animation.spring(response: 0.34, dampingFraction: 0.86)
    /// Playful yet restrained spring for the Hearth flame FAB, quick pills, and floating toasts.
    public static let bouncy = Animation.spring(response: 0.32, dampingFraction: 0.74)
    /// Tactile micro-spring for button press compression and release.
    public static let press = Animation.spring(response: 0.18, dampingFraction: 0.78)
    /// Unified cadence between staggered entrance elements.
    public static let staggerStep: Double = 0.032

    public static func resolved(_ animation: Animation, reduceMotion: Bool) -> Animation? {
        reduceMotion ? .easeOut(duration: 0.14) : animation
    }
}

/// Dual-layer physical elevation levels (tight contact shadow + soft ambient bloom).
public enum HearthElevation: Sendable {
    case none
    case resting
    case floating
    case overlay
}

/// Centralized tactile haptics vocabulary calibrated to user intent.
@MainActor
public enum HearthHaptics {
    public static func selection() {
        UISelectionFeedbackGenerator().selectionChanged()
    }

    public static func tap() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred(intensity: 0.75)
    }

    public static func threshold() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    public static func commit() {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred(intensity: 0.8)
    }

    public static func success() {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
    }
}

private struct HearthElevationModifier: ViewModifier {
    let elevation: HearthElevation
    @Environment(\.hearthPalette) private var palette

    func body(content: Content) -> some View {
        switch elevation {
        case .none:
            content
        case .resting:
            content
                .shadow(
                    color: palette.shadowColor.opacity(palette.isDark ? 0.24 : 0.045),
                    radius: 2,
                    y: 1
                )
                .shadow(
                    color: palette.shadowColor.opacity(palette.isDark ? 0.26 : 0.065),
                    radius: 10,
                    y: 4
                )
        case .floating:
            content
                .shadow(
                    color: palette.shadowColor.opacity(palette.isDark ? 0.30 : 0.06),
                    radius: 3,
                    y: 1
                )
                .shadow(
                    color: palette.shadowColor.opacity(palette.isDark ? 0.38 : 0.10),
                    radius: 16,
                    y: 6
                )
        case .overlay:
            content
                .shadow(
                    color: palette.shadowColor.opacity(palette.isDark ? 0.36 : 0.08),
                    radius: 4,
                    y: 2
                )
                .shadow(
                    color: palette.shadowColor.opacity(palette.isDark ? 0.48 : 0.16),
                    radius: 22,
                    y: 10
                )
        }
    }
}

/// Soft vertical split divider for Duo workspaces: pairs a crisp 1px hairline with a gentle
/// ambient shadow cast onto the adjacent list pane so reader/inspector surfaces feel lifted.
public struct HearthPaneDivider: View {
    @Environment(\.hearthPalette) private var palette
    @Environment(\.displayScale) private var displayScale

    public init() {}

    public var body: some View {
        Rectangle()
            .fill(palette.isHighContrast ? palette.line : palette.hairline)
            .frame(width: max(0.5, 1.0 / max(1.0, displayScale)))
            .overlay(alignment: .leading) {
                if !palette.isHighContrast {
                    LinearGradient(
                        colors: [.clear, palette.shadowColor.opacity(palette.isDark ? 0.18 : 0.045)],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                    .frame(width: 8)
                    .offset(x: -8)
                    .allowsHitTesting(false)
                }
            }
            .ignoresSafeArea(edges: .bottom)
    }
}

/// Shared segmented control with a gliding frosted-glass selection thumb via `matchedGeometryEffect`.
public struct HearthSegmentedControl<Item: Identifiable & Hashable>: View {
    public let items: [Item]
    @Binding public var selection: Item
    public let label: (Item) -> String
    public let accessibilityID: ((Item) -> String)?

    @Environment(\.hearthPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var thumbNamespace

    public init(
        items: [Item],
        selection: Binding<Item>,
        accessibilityID: ((Item) -> String)? = nil,
        label: @escaping (Item) -> String
    ) {
        self.items = items
        self._selection = selection
        self.accessibilityID = accessibilityID
        self.label = label
    }

    public var body: some View {
        HStack(spacing: 3) {
            ForEach(items) { item in
                let isSelected = selection == item
                Button {
                    guard selection != item else { return }
                    HearthHaptics.selection()
                    withAnimation(HearthMotion.resolved(HearthMotion.snappy, reduceMotion: reduceMotion)) {
                        selection = item
                    }
                } label: {
                    Text(label(item))
                        .font(isSelected ? HearthTypography.controlBold : HearthTypography.control)
                        .foregroundStyle(isSelected ? palette.ink : palette.muted)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .padding(.horizontal, 6)
                        .background {
                            if isSelected {
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .fill(palette.selected)
                                    .overlay {
                                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                                            .strokeBorder(
                                                LinearGradient(
                                                    colors: [palette.specularTop, palette.hairline],
                                                    startPoint: .top,
                                                    endPoint: .bottom
                                                ),
                                                lineWidth: palette.isHighContrast ? 1 : 0.75
                                            )
                                    }
                                    .shadow(
                                        color: palette.shadowColor.opacity(palette.isDark ? 0.34 : 0.10),
                                        radius: 4,
                                        y: 1.5
                                    )
                                    .matchedGeometryEffect(id: "hearthSegmentThumb", in: thumbNamespace)
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier(accessibilityID?(item) ?? "")
            }
        }
        .padding(3)
        .background(palette.track.opacity(palette.isDark ? 0.82 : 0.86), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(palette.isHighContrast ? palette.line : palette.hairline, lineWidth: palette.isHighContrast ? 1 : 0.75)
        }
    }
}

/// Ensures nested modal sheets always inherit the user's explicit Light/Dark theme override.
private struct HearthSheetChromeModifier: ViewModifier {
    @ObservedObject var store: HearthAppStore

    func body(content: Content) -> some View {
        content
            .environmentObject(store)
            .applyHearthTheme()
            .preferredColorScheme(store.settings.theme.preferredColorScheme)
    }
}

/// Native UIKit directional horizontal pan recognizer for iOS 18+ that fails immediately
/// on vertical movement (`gestureRecognizerShouldBegin`), so parent `ScrollView` scrolling
/// is never blocked, delayed, or hijacked by row/reader swipe gestures.
@available(iOS 18.0, *)
public struct HearthHorizontalPanGesture: UIGestureRecognizerRepresentable {
    public let horizontalBias: CGFloat
    public let minimumVelocity: CGFloat
    public let onChanged: (_ translationX: CGFloat, _ startX: CGFloat) -> Void
    public let onEnded: (_ translationX: CGFloat, _ velocityX: CGFloat, _ startX: CGFloat) -> Void
    public let onCancelled: () -> Void

    public init(
        horizontalBias: CGFloat = 1.35,
        minimumVelocity: CGFloat = 12,
        onChanged: @escaping (_ translationX: CGFloat, _ startX: CGFloat) -> Void,
        onEnded: @escaping (_ translationX: CGFloat, _ velocityX: CGFloat, _ startX: CGFloat) -> Void,
        onCancelled: @escaping () -> Void
    ) {
        self.horizontalBias = horizontalBias
        self.minimumVelocity = minimumVelocity
        self.onChanged = onChanged
        self.onEnded = onEnded
        self.onCancelled = onCancelled
    }

    public final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var horizontalBias: CGFloat
        var minimumVelocity: CGFloat
        var startX: CGFloat = 0

        init(horizontalBias: CGFloat, minimumVelocity: CGFloat) {
            self.horizontalBias = horizontalBias
            self.minimumVelocity = minimumVelocity
        }

        public func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
            let v = pan.velocity(in: pan.view)
            let isHorizontal = abs(v.x) > abs(v.y) * horizontalBias && abs(v.x) > minimumVelocity
            if isHorizontal {
                let loc = pan.location(in: pan.view)
                let trans = pan.translation(in: pan.view)
                startX = loc.x - trans.x
            }
            return isHorizontal
        }
    }

    public func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator {
        Coordinator(horizontalBias: horizontalBias, minimumVelocity: minimumVelocity)
    }

    public func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        pan.maximumNumberOfTouches = 1
        return pan
    }

    public func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.horizontalBias = horizontalBias
        context.coordinator.minimumVelocity = minimumVelocity
    }

    public func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        let tx = recognizer.translation(in: recognizer.view).x
        let vx = recognizer.velocity(in: recognizer.view).x
        switch recognizer.state {
        case .began, .changed:
            onChanged(tx, context.coordinator.startX)
        case .ended:
            onEnded(tx, vx, context.coordinator.startX)
        case .cancelled, .failed:
            onCancelled()
        default:
            break
        }
    }
}

public extension View {
    func hearthElevation(_ elevation: HearthElevation) -> some View {
        modifier(HearthElevationModifier(elevation: elevation))
    }

    func hearthSheetChrome(store: HearthAppStore) -> some View {
        modifier(HearthSheetChromeModifier(store: store))
    }
}
