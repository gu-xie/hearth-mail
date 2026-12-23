import SwiftUI
import GoogleSignInSwift

/// Single-step onboarding: signing in with Google connects Gmail, Calendar,
/// and Contacts together and drops straight into the live syncing inbox.
struct InboxSetup: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var confirmDisconnect = false
    let finish: () -> Void

    var body: some View {
        NavigationStack {
            GeometryReader { geometry in
                let compact = geometry.size.height < 690
                ScrollView {
                    VStack(alignment: .leading, spacing: compact ? 18 : 26) {
                        HStack(spacing: 10) {
                            HearthFlameIcon(size: 30, palette: palette, glowIntensity: 0.9)
                            Text("Hearth Mail").font(.headline)
                            Spacer()
                        }
                        Spacer(minLength: 0)
                        if store.storageBlocked {
                            heading("Your mail is locked.", "Unlock your device and try again. Your saved mailbox hasn’t been replaced.")
                            Button("Try again") { store.restoreAccount() }
                                .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                        } else if let connection = store.connection, connection.requiresSetup {
                            models(connection)
                        } else {
                            welcome
                        }
                    }
                    .padding(.horizontal, 24)
                    .padding(.vertical, compact ? 14 : 24)
                    .frame(maxWidth: 484, minHeight: geometry.size.height)
                    .frame(maxWidth: .infinity)
                }
                .scrollBounceBehavior(.basedOnSize)
                .foregroundStyle(palette.ink)
                .background(HearthAmbientBackdrop())
                .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: store.connected)
            }
            .navigationDestination(for: ModelRole.self) { ModelEditor(role: $0) }
        }
        .tint(palette.ink)
        .confirmationDialog("Disconnect this Google account?", isPresented: $confirmDisconnect, titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { _ = store.disconnectGoogle() }
        } message: {
            Text("Hearth will remove this account and its model settings from this device.")
        }
    }

    private var welcome: some View {
        Group {
            heading("Connect your inbox.", "Sign in with Google to read, organize, compose, and send Gmail. Add more Gmail accounts anytime in Settings.")
            VStack(alignment: .leading, spacing: 16) {
                point("paperplane", "You control Send", "Drafts stay on this device. Only tapping Send submits mail to Gmail, after five seconds to undo.")
                point("lock", "You choose what AI sees", "AI drafting is off by default and sorting stays on-device unless you explicitly configure a cloud model.")
            }
            GoogleSignInDisclosureCard()
            Spacer(minLength: 0)
            VStack(spacing: 12) {
                if store.signingIn {
                    ProgressView("Waiting for Google…").padding(.vertical, 10)
                } else if store.services.auth.available {
                    GoogleSignInButton(scheme: palette.isDark ? .dark : .light, style: .wide) {
                        Task {
                            await store.connectGoogle(autoFinishSetup: true)
                            if store.connected && store.connection?.requiresSetup == false {
                                finish()
                            }
                        }
                    }
                    .accessibilityIdentifier("googleSignIn")
                } else {
                    notice(ConnectionError.unconfigured.localizedDescription)
                }
                if let error = store.signInIssue { notice(error.localizedDescription) }
                Button("Explore the sample inbox") {
                    store.signInIssue = nil
                    finish()
                }
                .font(.body.weight(.medium))
                .frame(minHeight: 44)
                .disabled(store.signingIn)
                .accessibilityIdentifier("exploreInbox")
            }
            .frame(maxWidth: .infinity)
        }
    }

    @ViewBuilder private func models(_ session: MailConnection) -> some View {
        heading("Choose your models.", "Keep the defaults or connect your own APIs. You can change either one in Settings.")
        HStack(spacing: 10) {
            Image(systemName: "checkmark.circle.fill").foregroundStyle(palette.successInk)
            Text(session.account.email).lineLimit(1).truncationMode(.middle)
            Spacer()
            Button("Change") { confirmDisconnect = true }.fontWeight(.medium)
        }
        .font(.subheadline)
        ModelLinks(explain: true)
        Spacer(minLength: 0)
        VStack(spacing: 12) {
            if let problem = session.problem { notice(problem.localizedDescription) }
            Button("Sync my inbox") {
                if store.finishSetup() { finish() }
            }
            .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
            .accessibilityIdentifier("syncMyInbox")
            Text("Mail, calendar, and contacts sync automatically when you open Hearth or pull to refresh.")
                .font(.footnote).foregroundStyle(palette.muted).multilineTextAlignment(.center)
        }
    }

    private func heading(_ title: String, _ description: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.system(.largeTitle, design: .serif)).tracking(-0.8)
            Text(description).foregroundStyle(palette.muted).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func point(_ symbol: String, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: symbol).font(.body.weight(.medium))
                .frame(width: 38, height: 38)
                .hearthGlass(.ultraThinMaterial, in: Circle(), elevation: .none)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline)
                Text(detail).font(.subheadline).foregroundStyle(palette.muted).fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func notice(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(palette.muted).multilineTextAlignment(.center)
    }
}

struct GoogleSignInDisclosureCard: View {
    @Environment(\.hearthPalette) private var palette

    static let privacyPolicyURL = URL(string: "https://hearthmail.app/privacy.html")!
    static let limitedUsePolicyURL = URL(string: "https://developers.google.com/terms/api-services-user-data-policy")!

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Connect your Google account")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.ink)

            Text("Hearth Mail requests Gmail access to read, organize, compose, and send email.")

            VStack(alignment: .leading, spacing: 4) {
                Text("You can optionally allow:")
                Text("• Google Contacts — Suggest recipients from your saved contacts.")
                Text("• Google Calendar — Display your calendars and create, update, or delete events.")
            }

            Text("Your account data is stored locally on your device.")

            Text("AI features are optional. If you enable a cloud AI provider, relevant content may be sent to that provider to perform the features you enable.")

            Text("Hearth Mail does not sell your Google user data.")

            Text("Hearth Mail's use and transfer of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements.")

            Link("Privacy Policy", destination: Self.privacyPolicyURL)
                .font(.footnote.weight(.medium))
                .foregroundStyle(palette.ink)
                .underline()
        }
        .font(.footnote)
        .foregroundStyle(palette.muted)
        .fixedSize(horizontal: false, vertical: true)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .hearthCard(cornerRadius: 14)
        .accessibilityIdentifier("googleSignInDisclosure")
    }
}

struct ModelLinks: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    var explain = false

    var body: some View {
        VStack(spacing: 0) {
            ForEach(ModelRole.allCases) { role in
                let profile = store.profile(role)
                NavigationLink(value: role) {
                    HStack(spacing: 12) {
                        Image(systemName: role.symbol).font(.body.weight(.medium)).frame(width: 22)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(role.title).font(.body.weight(.medium))
                            if explain {
                                Text(role == .decision ? "Sort incoming mail" : "Suggest edits in Compose")
                                    .font(.subheadline).foregroundStyle(palette.muted)
                            }
                            Text(profile.summary)
                                .font(.subheadline.weight(.medium)).foregroundStyle(palette.successInk).lineLimit(2)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.footnote).foregroundStyle(palette.muted)
                    }
                    .foregroundStyle(palette.ink)
                    .padding(16)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("model_\(role.rawValue)")
                if role == .decision { Divider().padding(.leading, 50) }
            }
        }
        .hearthCard(cornerRadius: 16)
    }
}
