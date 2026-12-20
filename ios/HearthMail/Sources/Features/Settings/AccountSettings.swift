import SwiftUI

struct AccountSettings: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @State private var disconnect = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            caption("ACCOUNT")
            if let session = store.connection {
                connected(session)
            } else {
                Button {
                    store.presentedSheet = nil
                    store.showingSetup = true
                } label: {
                    HStack(spacing: 14) {
                        Image(systemName: "person.crop.circle.badge.plus").font(.title3)
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Connect Gmail").font(.body.weight(.medium))
                            Text("You’re using the sample inbox.").font(.subheadline).foregroundStyle(palette.muted)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.footnote).foregroundStyle(palette.muted)
                    }
                    .padding(16).foregroundStyle(palette.ink)
                    .hearthCard(cornerRadius: 16).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("connectGmail")
            }
        }
        .confirmationDialog("Disconnect Gmail from this device?", isPresented: $disconnect, titleVisibility: .visible) {
            Button("Disconnect and clear device data", role: .destructive) {
                _ = store.disconnectGoogle()
            }
        } message: {
            Text("This removes cached mail, sent copies, drafts, local and synced events, model keys and \(store.connection?.pending.count ?? 0) pending changes. Changes already submitted to Google can still complete.")
        }
    }

    private func connected(_ session: MailConnection) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(session.account.email).font(.body.weight(.medium)).lineLimit(1).truncationMode(.middle)
                Text(session.status).font(.subheadline).foregroundStyle(palette.muted)
                if session.problem != nil && !session.pending.isEmpty {
                    Text("\(session.pending.count) saved changes waiting to sync").font(.footnote)
                }
                if let issue = store.signInIssue { Text(issue.localizedDescription).font(.footnote).foregroundStyle(palette.danger) }
            }
            Divider()
            HStack {
                Button {
                    if session.needsSignIn { Task { await store.connectGoogle() } }
                    else { store.refreshMailbox() }
                } label: {
                    if session.busy || store.signingIn { ProgressView() }
                    else { Label(session.needsSignIn ? "Sign in again" : "Sync now", systemImage: "arrow.triangle.2.circlepath") }
                }
                .disabled(session.busy || store.signingIn)
                Spacer()
                Button("Disconnect", role: .destructive) { disconnect = true }
                    .disabled(store.signingIn || session.calendarAuthorizing || session.calendarWriting || store.delivery != nil)
            }
            .frame(minHeight: 34)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .foregroundStyle(palette.ink)
        .hearthCard(cornerRadius: 16)
    }

    private func caption(_ title: String) -> some View {
        Text(title).font(HearthTypography.caption).foregroundStyle(palette.muted).tracking(1.1).padding(.leading, 4)
    }
}
