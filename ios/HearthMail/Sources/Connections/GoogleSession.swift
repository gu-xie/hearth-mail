import Foundation
import GoogleSignIn
import UIKit

struct GoogleAccount: Codable, Equatable, Sendable {
    let id: String
    let email: String
    var mailbox: MailAccount { MailAccount(id: "google", name: "Gmail", email: email, provider: "Google") }
}

@MainActor
protocol GoogleAuthorizing {
    var available: Bool { get }
    func signIn(matching: GoogleAccount?) async throws -> GoogleAccount
    func accessToken(for account: GoogleAccount) async throws -> String
    func calendarToken(for account: GoogleAccount, requestAccess: Bool) async throws -> String
    func signOut()
}

@MainActor
final class GoogleSession: GoogleAuthorizing {
    static let mailScope = "https://www.googleapis.com/auth/gmail.modify"

    static let calendarScopes = [
        "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
        "https://www.googleapis.com/auth/calendar.events"
    ]

    private var clientID: String? {
        guard let client = Bundle.main.object(forInfoDictionaryKey: "GIDClientID") as? String,
              client.hasSuffix(".apps.googleusercontent.com"),
              let types = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]],
              types.contains(where: { ($0["CFBundleURLSchemes"] as? [String])?.contains(
                client.split(separator: ".").reversed().joined(separator: ".")
              ) == true }) else { return nil }
        return client
    }

    var available: Bool { clientID != nil }

    private func configured() throws -> GIDSignIn {
        guard let clientID else { throw ConnectionError.unconfigured }
        let signIn = GIDSignIn.sharedInstance
        signIn.configuration = GIDConfiguration(clientID: clientID)
        return signIn
    }

    private func identity(_ user: GIDGoogleUser, matching expected: GoogleAccount?) throws -> GoogleAccount {
        guard user.grantedScopes?.contains(Self.mailScope) == true else { throw ConnectionError.permissions }
        guard let id = user.userID, !id.isEmpty, let email = user.profile?.email, !email.isEmpty
        else { throw ConnectionError.signIn }
        guard expected == nil || expected?.id == id else { throw ConnectionError.wrongAccount }
        return GoogleAccount(id: id, email: email)
    }

    private func presenter() throws -> UIViewController {
        guard var presenter = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive })?.keyWindow?.rootViewController
        else { throw ConnectionError.signIn }
        while let next = presenter.presentedViewController { presenter = next }
        return presenter
    }

    func signIn(matching expected: GoogleAccount?) async throws -> GoogleAccount {
        let google = try configured()
        do {
            let result = try await google.signIn(withPresenting: presenter(), hint: expected?.email,
                                                 additionalScopes: [Self.mailScope])
            do { return try identity(result.user, matching: expected) }
            catch { google.signOut(); throw error }
        } catch let error as ConnectionError { throw error }
        catch {
            let ns = error as NSError
            if ns.domain == kGIDSignInErrorDomain, ns.code == GIDSignInError.canceled.rawValue {
                throw ConnectionError.cancelled
            }
            throw ConnectionError.signIn
        }
    }

    private func currentUser(for account: GoogleAccount) async throws -> GIDGoogleUser {
        let google = try configured()
        do {
            let user: GIDGoogleUser
            if let current = google.currentUser { user = current }
            else { user = try await google.restorePreviousSignIn() }
            _ = try identity(user, matching: account)
            let refreshed = try await user.refreshTokensIfNeeded()
            _ = try identity(refreshed, matching: account)
            try Task.checkCancellation()
            return refreshed
        } catch let error as ConnectionError { throw error }
        catch is CancellationError { throw CancellationError() }
        catch let error as URLError where [
            .notConnectedToInternet, .networkConnectionLost, .timedOut,
            .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed
        ].contains(error.code) {
            throw ConnectionError.offline
        }
        catch { throw ConnectionError.expired }
    }

    func accessToken(for account: GoogleAccount) async throws -> String {
        try await currentUser(for: account).accessToken.tokenString
    }

    func calendarToken(for account: GoogleAccount, requestAccess: Bool) async throws -> String {
        var user = try await currentUser(for: account)
        let missing = Self.calendarScopes.filter { user.grantedScopes?.contains($0) != true }
        if !missing.isEmpty {
            guard requestAccess else { throw ConnectionError.calendarPermission }
            do {
                let result = try await user.addScopes(missing, presenting: presenter())
                user = result.user
            } catch {
                let ns = error as NSError
                if ns.domain == kGIDSignInErrorDomain && ns.code == GIDSignInError.canceled.rawValue {
                    throw ConnectionError.cancelled
                }
                throw ConnectionError.calendarPermission
            }
        }
        try Task.checkCancellation()
        _ = try identity(user, matching: account)
        guard Self.calendarScopes.allSatisfy({ user.grantedScopes?.contains($0) == true }) else {
            throw ConnectionError.calendarPermission
        }
        return user.accessToken.tokenString
    }

    func signOut() { GIDSignIn.sharedInstance.signOut() }
}
