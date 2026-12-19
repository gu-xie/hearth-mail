import SwiftUI

/// Minimal placeholder shell so the initial architect scaffold compiles cleanly.
/// Replaced in full by `@calendar-ui`.
public struct RootNavigationView: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette

    public init() {}

    public var body: some View {
        ZStack {
            palette.paper.ignoresSafeArea()
            VStack(spacing: 16) {
                HearthFlameIcon(size: 48, palette: palette)
                Text("Hearth Mail")
                    .font(HearthTypography.navTitleActive)
                    .foregroundStyle(palette.ink)
                Text("\(store.inboxThreads.count) messages · \(store.calendarEvents.count) events")
                    .font(HearthTypography.body)
                    .foregroundStyle(palette.muted)
            }
        }
    }
}
