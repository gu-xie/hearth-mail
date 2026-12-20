import SwiftUI
import GoogleSignInSwift

/// Step one explains the Google permission. Step two keeps mail on the phone
/// until the user chooses whether either model may receive any of it.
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
                            HearthFlameIcon(size: 30, palette: palette)
                            Text("Hearth Mail").font(.headline)
                            Spacer()
                            HStack(spacing: 4) {
                                Capsule().fill(palette.ink)
                                Capsule().fill(store.connected ? palette.ink : palette.track)
                            }
                            .frame(width: 52, height: 4)
                            .accessibilityElement()
                            .accessibilityLabel(store.connected ? "Step 2 of 2" : "Step 1 of 2")
                        }
                        Spacer(minLength: 0)
                        if store.storageBlocked {
                            heading("Your mail is locked.", "Unlock your device and try again. Your saved mailbox hasn’t been replaced.")
                            Button("Try again") { store.restoreAccount() }
                                .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
                        } else if let connection = store.connection {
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
                .background(palette.paper.ignoresSafeArea())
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
            heading("Connect your inbox.", "Use Gmail or Google Workspace. Start with your 25 most recent conversations.")
            VStack(alignment: .leading, spacing: 20) {
                point("arrow.triangle.2.circlepath", "Changes go both ways", "Archive, Undo, stars and read status sync with Gmail. Opening a conversation marks it read.")
                point("paperplane", "You control Send", "Drafts stay on this device. Only tapping Send submits mail to Gmail, after five seconds to undo.")
                point("lock", "You choose what AI sees", "Sorting starts on this device. External models are optional and off by default.")
            }
            Spacer(minLength: 0)
            VStack(spacing: 12) {
                if store.signingIn {
                    ProgressView("Waiting for Google…").padding(.vertical, 10)
                } else if store.services.auth.available {
                    GoogleSignInButton(scheme: palette.isDark ? .dark : .light, style: .wide) {
                        Task { await store.connectGoogle() }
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
                Link("Privacy & Google data use", destination: URL(string: "https://hearthmail.app/privacy.html")!)
                    .font(.footnote).foregroundStyle(palette.muted)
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
        CalendarSyncButton()
        Spacer(minLength: 0)
        VStack(spacing: 12) {
            if let problem = session.problem { notice(problem.localizedDescription) }
            Button("Sync my inbox") {
                if store.finishSetup() { finish() }
            }
            .buttonStyle(HearthPrimaryButtonStyle(palette: palette))
            .accessibilityIdentifier("syncMyInbox")
            Text("Mail and connected calendars sync when you open Hearth or pull to refresh.")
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
                .frame(width: 38, height: 38).background(palette.chip, in: Circle()).accessibilityHidden(true)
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
