import SwiftUI
import GoogleSignIn

@main
public struct HearthMailApp: App {
    @StateObject private var store = HearthAppStore()
    @Environment(\.scenePhase) private var phase
    @AppStorage("choseMailboxV1") private var choseMailbox = false
    @AppStorage("betaPreferences") private var savedSettings = Data()
    @State private var initialized = false

    private var isPreviewRoute: Bool {
        ProcessInfo.processInfo.arguments.contains("--demo-screen")
    }

    private var isHostedTest: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
    }

    public init() {}

    public var body: some Scene {
        WindowGroup {
            Group {
                if !initialized {
                    Color.clear
                } else if store.storageBlocked || store.showingSetup || store.connection?.requiresSetup == true ||
                            (!isPreviewRoute && !choseMailbox && !store.connected) {
                    InboxSetup {
                        if !isPreviewRoute { choseMailbox = true }
                        store.showingSetup = false
                    }
                } else {
                    RootNavigationView()
                }
            }
            .environmentObject(store)
            .applyHearthTheme()
            .preferredColorScheme(store.settings.theme.preferredColorScheme)
            .onAppear {
                guard !initialized else { return }
                if !isPreviewRoute, let settings = try? JSONDecoder().decode(AppSettings.self, from: savedSettings) {
                    store.settings = settings
                    store.calendarMode = settings.defaultCalendarMode
                }
                if !isPreviewRoute && !isHostedTest { store.restoreAccount() }
                store.applyLaunchArguments()
                initialized = true
            }
            .onOpenURL { url in
                guard store.services.auth.available else { return }
                GIDSignIn.sharedInstance.handle(url)
            }
            .onChange(of: phase) { _, newPhase in
                switch newPhase {
                case .inactive:
                    store.pauseQueuedSend()
                case .background:
                    store.cancelQueuedSend()
                case .active:
                    store.resumeQueuedSend()
                @unknown default:
                    break
                }
                guard newPhase == .active, initialized, !isPreviewRoute, !store.signingIn, !isHostedTest else { return }
                if store.storageBlocked { store.restoreAccount() }
                else if store.connected && store.connection?.busy == false { store.refreshMailbox() }
            }
            .overlay {
                if phase != .active && store.connected {
                    Rectangle().fill(.background).ignoresSafeArea()
                }
            }
            .onChange(of: store.settings) { _, settings in
                guard !isPreviewRoute, let data = try? JSONEncoder().encode(settings) else { return }
                savedSettings = data
            }
        }
    }
}
