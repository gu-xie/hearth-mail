import AuthenticationServices
import CryptoKit
import Foundation
import GoogleSignIn
import Security
import UIKit

struct GoogleAccount: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let email: String
    var displayName: String?

    init(id: String, email: String, displayName: String? = nil) {
        self.id = id
        self.email = email
        self.displayName = displayName
    }

    static func mailboxID(for googleID: String) -> String {
        "google:\(googleID)"
    }

    static func isGoogleMailboxID(_ accountID: String) -> Bool {
        accountID == "google" || accountID.hasPrefix("google:")
    }

    var mailboxID: String { Self.mailboxID(for: id) }

    var shortLabel: String {
        if let displayName = displayName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !displayName.isEmpty {
            return displayName
        }
        let local = email.split(separator: "@").first.map(String.init) ?? ""
        return local.isEmpty ? "Gmail" : local
    }

    var mailbox: MailAccount {
        MailAccount(id: mailboxID, name: shortLabel, email: email, provider: "Google")
    }
}

@MainActor
protocol GoogleAuthorizing {
    var available: Bool { get }
    func signIn(matching: GoogleAccount?) async throws -> GoogleAccount
    func accessToken(for account: GoogleAccount) async throws -> String
    func calendarToken(for account: GoogleAccount, requestAccess: Bool) async throws -> String
    func contactsToken(for account: GoogleAccount) async throws -> String
    func signOut()
    func signOut(account: GoogleAccount)
}

extension GoogleAuthorizing {
    func contactsToken(for account: GoogleAccount) async throws -> String {
        try await accessToken(for: account)
    }

    func signOut(account: GoogleAccount) {
        signOut()
    }
}

/// Per-account OAuth 2.0 token record stored in the iOS Keychain.
/// Allows any number of Gmail / Google Workspace accounts to stay signed in
/// and refresh independently without overwriting one another.
private struct GoogleTokenRecord: Codable, Sendable {
    let accountID: String
    let email: String
    var displayName: String?
    var accessToken: String
    var refreshToken: String
    var expiresAt: Date
    var grantedScopes: Set<String>
}

private struct GoogleTokenVault {
    let service = "com.hearthmail.ios.google-oauth"

    private func query(accountID: String? = nil) -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrSynchronizable as String: false
        ]
        if let accountID { q[kSecAttrAccount as String] = accountID }
        return q
    }

    func load(accountID: String) -> GoogleTokenRecord? {
        var q = query(accountID: accountID)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var value: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &value)
        guard status == errSecSuccess, let data = value as? Data else { return nil }
        return try? JSONDecoder().decode(GoogleTokenRecord.self, from: data)
    }

    func save(_ record: GoogleTokenRecord) throws {
        let data = try JSONEncoder().encode(record)
        let q = query(accountID: record.accountID)
        let updates: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        var status = SecItemUpdate(q as CFDictionary, updates as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(q.merging(updates) { _, new in new } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw ConnectionError.storage }
    }

    func remove(accountID: String) {
        SecItemDelete(query(accountID: accountID) as CFDictionary)
    }

    func removeAll() {
        SecItemDelete(query() as CFDictionary)
    }
}

@MainActor
final class GoogleSession: NSObject, GoogleAuthorizing, ASWebAuthenticationPresentationContextProviding {
    static let mailScope = "https://www.googleapis.com/auth/gmail.modify"

    static let calendarScopes = [
        "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
        "https://www.googleapis.com/auth/calendar.events"
    ]

    static let contactsScope = "https://www.googleapis.com/auth/contacts.readonly"

    /// Unified single-click sign-in requests Mail, Calendar, and Contacts simultaneously.
    static let unifiedScopes: [String] = [
        "openid",
        "email",
        "profile",
        mailScope
    ] + calendarScopes + [contactsScope]

    private let vault = GoogleTokenVault()
    private let transport: any HTTPTransport
    private var activeAuthSession: ASWebAuthenticationSession?
    private var refreshTasks: [String: Task<GoogleTokenRecord, Error>] = [:]

    init(transport: any HTTPTransport = PrivateHTTP.shared) {
        self.transport = transport
        super.init()
    }

    private var clientID: String? {
        guard let client = Bundle.main.object(forInfoDictionaryKey: "GIDClientID") as? String,
              client.hasSuffix(".apps.googleusercontent.com"),
              let types = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]],
              types.contains(where: { ($0["CFBundleURLSchemes"] as? [String])?.contains(
                client.split(separator: ".").reversed().joined(separator: ".")
              ) == true }) else { return nil }
        return client
    }

    private var callbackScheme: String? {
        guard let clientID else { return nil }
        return clientID.split(separator: ".").reversed().joined(separator: ".")
    }

    var available: Bool { clientID != nil }

    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first(where: { $0.activationState == .foregroundActive })?
                .keyWindow ?? UIWindow()
        }
    }

    // MARK: - Unified OAuth 2.0 PKCE Flow

    func signIn(matching expected: GoogleAccount?) async throws -> GoogleAccount {
        let record = try await authorize(
            matching: expected,
            scopes: Self.unifiedScopes,
            prompt: expected == nil ? "select_account" : "consent"
        )
        return GoogleAccount(id: record.accountID, email: record.email, displayName: record.displayName)
    }

    private func authorize(
        matching expected: GoogleAccount?,
        scopes: [String],
        prompt: String
    ) async throws -> GoogleTokenRecord {
        guard let clientID, let scheme = callbackScheme else { throw ConnectionError.unconfigured }
        let redirectURI = "\(scheme):/oauth2redirect"
        let verifier = Self.randomURLSafeString(byteCount: 32)
        let challenge = Self.sha256Base64URL(verifier)
        let state = Self.randomURLSafeString(byteCount: 24)

        var components = URLComponents(string: "https://accounts.google.com/o/oauth2/v2/auth")!
        var items = [
            URLQueryItem(name: "client_id", value: clientID),
            URLQueryItem(name: "redirect_uri", value: redirectURI),
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "scope", value: scopes.joined(separator: " ")),
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "prompt", value: prompt),
            URLQueryItem(name: "include_granted_scopes", value: "true")
        ]
        if let hint = expected?.email, !hint.isEmpty {
            items.append(URLQueryItem(name: "login_hint", value: hint))
        }
        components.queryItems = items
        guard let authURL = components.url else { throw ConnectionError.signIn }

        let callbackURL: URL = try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: authURL, callbackURLScheme: scheme) { [weak self] url, error in
                Task { @MainActor in
                    self?.activeAuthSession = nil
                    if let error {
                        let ns = error as NSError
                        if ns.domain == ASWebAuthenticationSessionErrorDomain,
                           ns.code == ASWebAuthenticationSessionError.canceledLogin.rawValue {
                            continuation.resume(throwing: ConnectionError.cancelled)
                        } else {
                            continuation.resume(throwing: ConnectionError.signIn)
                        }
                        return
                    }
                    guard let url else {
                        continuation.resume(throwing: ConnectionError.signIn)
                        return
                    }
                    continuation.resume(returning: url)
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            self.activeAuthSession = session
            if !session.start() {
                self.activeAuthSession = nil
                continuation.resume(throwing: ConnectionError.signIn)
            }
        }

        let callbackItems = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false)?.queryItems ?? []
        if let oauthError = callbackItems.first(where: { $0.name == "error" })?.value {
            if oauthError == "access_denied" { throw ConnectionError.cancelled }
            throw ConnectionError.signIn
        }
        guard callbackItems.first(where: { $0.name == "state" })?.value == state,
              let code = callbackItems.first(where: { $0.name == "code" })?.value,
              !code.isEmpty else {
            throw ConnectionError.signIn
        }

        let tokenResponse = try await exchangeCode(
            code: code,
            verifier: verifier,
            redirectURI: redirectURI,
            clientID: clientID
        )
        let granted = Set((tokenResponse.scope ?? "").split(separator: " ").map(String.init))
        guard granted.contains(Self.mailScope) else { throw ConnectionError.permissions }

        let profile = try await resolveProfile(idToken: tokenResponse.idToken, accessToken: tokenResponse.accessToken)
        guard expected == nil || expected?.id == profile.sub else {
            throw ConnectionError.wrongAccount
        }

        let priorRefresh = vault.load(accountID: profile.sub)?.refreshToken
        let refreshToken = (tokenResponse.refreshToken?.isEmpty == false ? tokenResponse.refreshToken : priorRefresh) ?? ""
        let expiresAt = Date().addingTimeInterval(TimeInterval(max(60, tokenResponse.expiresIn ?? 3600)))
        let record = GoogleTokenRecord(
            accountID: profile.sub,
            email: profile.email,
            displayName: profile.name,
            accessToken: tokenResponse.accessToken,
            refreshToken: refreshToken,
            expiresAt: expiresAt,
            grantedScopes: granted
        )
        try vault.save(record)
        return record
    }

    // MARK: - Token Access & Per-Account Refresh

    func accessToken(for account: GoogleAccount) async throws -> String {
        if let record = try await validRecord(for: account) {
            guard record.grantedScopes.contains(Self.mailScope) else { throw ConnectionError.permissions }
            return record.accessToken
        }
        // Seamless upgrade bridge for existing single-account sessions from build 5.
        let legacyUser = try await legacyGIDUser(for: account)
        return legacyUser.accessToken.tokenString
    }

    func calendarToken(for account: GoogleAccount, requestAccess: Bool) async throws -> String {
        if var record = try await validRecord(for: account) {
            let missing = Self.calendarScopes.filter { !record.grantedScopes.contains($0) }
            if !missing.isEmpty {
                guard requestAccess else { throw ConnectionError.calendarPermission }
                record = try await authorize(matching: account, scopes: Self.unifiedScopes, prompt: "consent")
            }
            guard Self.calendarScopes.allSatisfy({ record.grantedScopes.contains($0) }) else {
                throw ConnectionError.calendarPermission
            }
            return record.accessToken
        }
        // Legacy fallback for build 5 users who haven't re-signed in with PKCE yet.
        var user = try await legacyGIDUser(for: account)
        let missing = Self.calendarScopes.filter { user.grantedScopes?.contains($0) != true }
        if !missing.isEmpty {
            guard requestAccess else { throw ConnectionError.calendarPermission }
            do {
                let result = try await user.addScopes(missing, presenting: try presenter())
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
        guard Self.calendarScopes.allSatisfy({ user.grantedScopes?.contains($0) == true }) else {
            throw ConnectionError.calendarPermission
        }
        return user.accessToken.tokenString
    }

    func contactsToken(for account: GoogleAccount) async throws -> String {
        if let record = try await validRecord(for: account) {
            guard record.grantedScopes.contains(Self.contactsScope) else {
                throw ConnectionError.permissions
            }
            return record.accessToken
        }
        let user = try await legacyGIDUser(for: account)
        guard user.grantedScopes?.contains(Self.contactsScope) == true else {
            throw ConnectionError.permissions
        }
        return user.accessToken.tokenString
    }

    func signOut(account: GoogleAccount) {
        refreshTasks[account.id]?.cancel()
        refreshTasks.removeValue(forKey: account.id)
        vault.remove(accountID: account.id)
        if GIDSignIn.sharedInstance.currentUser?.userID == account.id {
            GIDSignIn.sharedInstance.signOut()
        }
    }

    func signOut() {
        for task in refreshTasks.values { task.cancel() }
        refreshTasks.removeAll()
        vault.removeAll()
        GIDSignIn.sharedInstance.signOut()
    }

    private func validRecord(for account: GoogleAccount) async throws -> GoogleTokenRecord? {
        guard let record = vault.load(accountID: account.id) else { return nil }
        if record.expiresAt > Date().addingTimeInterval(60) {
            return record
        }
        guard !record.refreshToken.isEmpty else { throw ConnectionError.expired }
        if let ongoing = refreshTasks[account.id] {
            return try await ongoing.value
        }
        guard let clientID else { throw ConnectionError.unconfigured }
        let task = Task<GoogleTokenRecord, Error> { [transport, vault] in
            let response = try await Self.refreshAccessToken(
                refreshToken: record.refreshToken,
                clientID: clientID,
                transport: transport
            )
            var updated = record
            updated.accessToken = response.accessToken
            updated.expiresAt = Date().addingTimeInterval(TimeInterval(max(60, response.expiresIn ?? 3600)))
            if let scope = response.scope, !scope.isEmpty {
                updated.grantedScopes = Set(scope.split(separator: " ").map(String.init))
            }
            if let freshRefresh = response.refreshToken, !freshRefresh.isEmpty {
                updated.refreshToken = freshRefresh
            }
            try vault.save(updated)
            return updated
        }
        refreshTasks[account.id] = task
        defer { refreshTasks.removeValue(forKey: account.id) }
        return try await task.value
    }

    // MARK: - Legacy GIDSignIn Bridge (for build 5 upgrades)

    private func configuredGID() throws -> GIDSignIn {
        guard let clientID else { throw ConnectionError.unconfigured }
        let signIn = GIDSignIn.sharedInstance
        signIn.configuration = GIDConfiguration(clientID: clientID)
        return signIn
    }

    private func presenter() throws -> UIViewController {
        guard var presenter = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive })?.keyWindow?.rootViewController
        else { throw ConnectionError.signIn }
        while let next = presenter.presentedViewController { presenter = next }
        return presenter
    }

    private func legacyGIDUser(for account: GoogleAccount) async throws -> GIDGoogleUser {
        let google = try configuredGID()
        do {
            let user: GIDGoogleUser
            if let current = google.currentUser { user = current }
            else { user = try await google.restorePreviousSignIn() }
            guard user.grantedScopes?.contains(Self.mailScope) == true else { throw ConnectionError.permissions }
            guard user.userID == account.id else { throw ConnectionError.wrongAccount }
            let refreshed = try await user.refreshTokensIfNeeded()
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

    // MARK: - OAuth Token Exchange & Profile Helpers

    private struct TokenResponse: Decodable, Sendable {
        let accessToken: String
        let refreshToken: String?
        let expiresIn: Int?
        let scope: String?
        let idToken: String?

        enum CodingKeys: String, CodingKey {
            case accessToken = "access_token"
            case refreshToken = "refresh_token"
            case expiresIn = "expires_in"
            case scope
            case idToken = "id_token"
        }
    }

    private struct UserProfile: Decodable, Sendable {
        let sub: String
        let email: String
        let name: String?
    }

    private func exchangeCode(
        code: String,
        verifier: String,
        redirectURI: String,
        clientID: String
    ) async throws -> TokenResponse {
        var req = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.httpBody = Self.formEncoded([
            ("client_id", clientID),
            ("code", code),
            ("code_verifier", verifier),
            ("grant_type", "authorization_code"),
            ("redirect_uri", redirectURI)
        ])
        let data = try await transport.data(for: req)
        guard let decoded = try? JSONDecoder().decode(TokenResponse.self, from: data),
              !decoded.accessToken.isEmpty else {
            throw ConnectionError.signIn
        }
        return decoded
    }

    private static func refreshAccessToken(
        refreshToken: String,
        clientID: String,
        transport: any HTTPTransport
    ) async throws -> TokenResponse {
        var req = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.httpBody = formEncoded([
            ("client_id", clientID),
            ("refresh_token", refreshToken),
            ("grant_type", "refresh_token")
        ])
        do {
            let data = try await transport.data(for: req)
            guard let decoded = try? JSONDecoder().decode(TokenResponse.self, from: data),
                  !decoded.accessToken.isEmpty else {
                throw ConnectionError.expired
            }
            return decoded
        } catch let error as ConnectionError where error == .offline || error == .unavailable || error == .limited {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw ConnectionError.expired
        }
    }

    private func resolveProfile(idToken: String?, accessToken: String) async throws -> UserProfile {
        if let idToken, let parsed = Self.decodeIDTokenPayload(idToken),
           !parsed.sub.isEmpty, !parsed.email.isEmpty {
            return parsed
        }
        var req = URLRequest(url: URL(string: "https://openidconnect.googleapis.com/v1/userinfo")!)
        req.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        let data = try await transport.data(for: req)
        guard let profile = try? JSONDecoder().decode(UserProfile.self, from: data),
              !profile.sub.isEmpty, !profile.email.isEmpty else {
            throw ConnectionError.signIn
        }
        return profile
    }

    private static func decodeIDTokenPayload(_ jwt: String) -> UserProfile? {
        let parts = jwt.split(separator: ".")
        guard parts.count >= 2 else { return nil }
        var payload = String(parts[1])
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = payload.count % 4
        if remainder != 0 { payload += String(repeating: "=", count: 4 - remainder) }
        guard let data = Data(base64Encoded: payload) else { return nil }
        return try? JSONDecoder().decode(UserProfile.self, from: data)
    }

    private static func randomURLSafeString(byteCount: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        _ = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
        return base64URL(Data(bytes))
    }

    private static func sha256Base64URL(_ input: String) -> String {
        let digest = SHA256.hash(data: Data(input.utf8))
        return base64URL(Data(digest))
    }

    private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func formEncoded(_ pairs: [(String, String)]) -> Data {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        let encoded = pairs.map { key, value in
            let k = key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key
            let v = value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
            return "\(k)=\(v)"
        }.joined(separator: "&")
        return Data(encoded.utf8)
    }
}
