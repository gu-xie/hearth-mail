import SwiftUI

struct AccountSettings: View {
    @EnvironmentObject private var store: HearthAppStore
    @Environment(\.hearthPalette) private var palette
    @State private var disconnectTarget: GoogleAccount? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            caption(store.connections.count > 1 ? "ACCOUNTS" : "ACCOUNT")
            if store.connected {
                VStack(spacing: 10) {
                    ForEach(store.connections) { session in
                        connected(session)
                    }

                    if store.services.auth.available {
                        GoogleSignInDisclosureCard()
                        Button {
                            Task { _ = await store.addGoogleAccount() }
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "plus.circle.fill")
                                    .font(.title3)
                                    .foregroundStyle(palette.ember)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Add another Gmail account")
                                        .font(.body.weight(.medium))
                                    Text("Sync mail, calendar, and contacts together")
                                        .font(.caption)
                                        .foregroundStyle(palette.muted)
                                }
                                Spacer()
                                if store.signingIn {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Image(systemName: "chevron.right")
                                        .font(.footnote)
                                        .foregroundStyle(palette.muted)
                                }
                            }
                            .padding(14)
                            .foregroundStyle(palette.ink)
                            .hearthCard(cornerRadius: 16)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.985))
                        .disabled(store.signingIn || store.anyCalendarAuthorizing)
                        .accessibilityIdentifier("addGmailAccount")
                    }

                    if let issue = store.signInIssue {
                        Text(issue.localizedDescription)
                            .font(.footnote)
                            .foregroundStyle(palette.danger)
                            .padding(.horizontal, 4)
                    }
                }
            } else {
                Button {
                    store.presentedSheet = nil
                    store.showingSetup = true
                } label: {
                    HStack(spacing: 14) {
                        Image(systemName: "person.crop.circle.badge.plus").font(.title3)
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Connect Gmail").font(.body.weight(.medium))
                            Text("Sync Gmail, Calendar & Contacts in one tap.").font(.subheadline).foregroundStyle(palette.muted)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.footnote).foregroundStyle(palette.muted)
                    }
                    .padding(16).foregroundStyle(palette.ink)
                    .hearthCard(cornerRadius: 16).contentShape(Rectangle())
                }
                .buttonStyle(HearthTactileButtonStyle(pressedScale: 0.985))
                .accessibilityIdentifier("connectGmail")
            }
        }
        .confirmationDialog(
            disconnectTarget.map { "Disconnect \($0.email)?" } ?? "Disconnect Gmail from this device?",
            isPresented: Binding(
                get: { disconnectTarget != nil },
                set: { if !$0 { disconnectTarget = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button(store.connections.count > 1 ? "Disconnect account" : "Disconnect and clear device data", role: .destructive) {
                if let target = disconnectTarget {
                    _ = store.disconnectGoogle(accountID: target.id)
                }
                disconnectTarget = nil
            }
        } message: {
            if store.connections.count > 1 {
                Text("This removes cached mail, drafts, calendar events, and contacts for this account from this device. Your other Gmail accounts stay connected.")
            } else {
                Text("This removes cached mail, sent copies, drafts, local and synced events, contacts, model keys and \(store.connection?.pending.count ?? 0) pending changes. Changes already submitted to Google can still complete.")
            }
        }
    }

    private func connected(_ session: MailConnection) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 8) {
                    Text(session.account.email).font(.body.weight(.medium)).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 4)
                    if session.calendarLink != nil {
                        Image(systemName: "calendar.badge.checkmark")
                            .font(.caption)
                            .foregroundStyle(palette.successInk)
                            .accessibilityLabel("Calendar synced")
                    }
                    if !session.contacts.isEmpty {
                        Image(systemName: "person.2.fill")
                            .font(.caption)
                            .foregroundStyle(palette.successInk)
                            .accessibilityLabel("\(session.contacts.count) contacts synced")
                    }
                }
                Text(session.status).font(.subheadline).foregroundStyle(palette.muted)
                if session.problem != nil && !session.pending.isEmpty {
                    Text("\(session.pending.count) saved changes waiting to sync").font(.footnote)
                }
            }
            Divider()
            HStack {
                Button {
                    if session.needsSignIn {
                        Task { await store.reauthenticateGoogle(accountID: session.account.id) }
                    } else {
                        store.refreshMailbox()
                    }
                } label: {
                    if session.busy || store.signingIn { ProgressView() }
                    else { Label(session.needsSignIn ? "Sign in again" : "Sync now", systemImage: "arrow.triangle.2.circlepath") }
                }
                .disabled(session.busy || store.signingIn)
                Spacer()
                Button("Disconnect", role: .destructive) { disconnectTarget = session.account }
                    .disabled(store.signingIn || store.anyCalendarAuthorizing || store.anyCalendarWriting || store.delivery != nil)
            }
            .frame(minHeight: 44)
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
