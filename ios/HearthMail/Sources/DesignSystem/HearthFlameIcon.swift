import SwiftUI

/// Matching Light and Dark Hearth flame & hearth-wings mark.
/// Geometry mirrors the approved 40x40 vector silhouette from the Hybrid design system.
public struct HearthFlameIcon: View {
    public var size: CGFloat
    public var wingColor: Color
    public var emberColor: Color
    public var glowIntensity: CGFloat

    @Environment(\.hearthPalette) private var palette

    public init(size: CGFloat = 34, wingColor: Color, emberColor: Color, glowIntensity: CGFloat = 0.45) {
        self.size = size
        self.wingColor = wingColor
        self.emberColor = emberColor
        self.glowIntensity = glowIntensity
    }

    public init(size: CGFloat = 34, palette: HearthPalette, glowIntensity: CGFloat = 0.45) {
        self.size = size
        self.wingColor = palette.fabInk
        self.emberColor = palette.ember
        self.glowIntensity = palette.isHighContrast ? 0 : glowIntensity
    }

    public var body: some View {
        ZStack {
            HearthBackWingsShape()
                .fill(wingColor.opacity(0.76))
            HearthFrontWingsShape()
                .fill(wingColor)
            HearthEmberFlameShape()
                .fill(
                    LinearGradient(
                        colors: [emberColor.opacity(0.92), emberColor],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .shadow(
                    color: glowIntensity > 0 ? palette.emberHalo.opacity(Double(min(1.0, glowIntensity))) : .clear,
                    radius: max(2, size * 0.18 * glowIntensity),
                    y: 1
                )
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

private struct HearthBackWingsShape: Shape {
    func path(in rect: CGRect) -> Path {
        let sx = rect.width / 40.0
        let sy = rect.height / 40.0
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * sx, y: rect.minY + y * sy)
        }
        var p = Path()
        // Left back wing: M2 15 L18 30 L15 37 L6 33 Z
        p.move(to: pt(2, 15))
        p.addLine(to: pt(18, 30))
        p.addLine(to: pt(15, 37))
        p.addLine(to: pt(6, 33))
        p.closeSubpath()

        // Right back wing: M38 15 L22 30 L25 37 L34 33 Z
        p.move(to: pt(38, 15))
        p.addLine(to: pt(22, 30))
        p.addLine(to: pt(25, 37))
        p.addLine(to: pt(34, 33))
        p.closeSubpath()
        return p
    }
}

private struct HearthFrontWingsShape: Shape {
    func path(in rect: CGRect) -> Path {
        let sx = rect.width / 40.0
        let sy = rect.height / 40.0
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * sx, y: rect.minY + y * sy)
        }
        var p = Path()
        // Left front wing: M2 15 L19 27 L15 37 Z
        p.move(to: pt(2, 15))
        p.addLine(to: pt(19, 27))
        p.addLine(to: pt(15, 37))
        p.closeSubpath()

        // Right front wing: M38 15 L21 27 L25 37 Z
        p.move(to: pt(38, 15))
        p.addLine(to: pt(21, 27))
        p.addLine(to: pt(25, 37))
        p.closeSubpath()
        return p
    }
}

private struct HearthEmberFlameShape: Shape {
    func path(in rect: CGRect) -> Path {
        let sx = rect.width / 40.0
        let sy = rect.height / 40.0
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * sx, y: rect.minY + y * sy)
        }
        var p = Path()
        // M21 1 C27 9 14 11 20 18 C20 13 29 12 26 6 C35 18 18 20 22 29 C5 14 25 10 21 1 Z
        p.move(to: pt(21, 1))
        p.addCurve(to: pt(20, 18), control1: pt(27, 9), control2: pt(14, 11))
        p.addCurve(to: pt(26, 6), control1: pt(20, 13), control2: pt(29, 12))
        p.addCurve(to: pt(22, 29), control1: pt(35, 18), control2: pt(18, 20))
        p.addCurve(to: pt(21, 1), control1: pt(5, 14), control2: pt(25, 10))
        p.closeSubpath()
        return p
    }
}
