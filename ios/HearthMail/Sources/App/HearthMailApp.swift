import SwiftUI

@main
public struct HearthMailApp: App {
    @StateObject private var store = HearthAppStore()

    public init() {}

    public var body: some Scene {
        WindowGroup {
            RootNavigationView()
                .environmentObject(store)
                .applyHearthTheme()
                .preferredColorScheme(store.settings.theme.preferredColorScheme)
                .onAppear {
                    store.applyLaunchArguments()
                }
        }
    }
}
