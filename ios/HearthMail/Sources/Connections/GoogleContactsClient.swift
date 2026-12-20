import Foundation

/// A contact synced from Google People API or extracted for Compose autocomplete.
public struct SyncedContact: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let email: String
    public let accountID: String

    public init(name: String, email: String, accountID: String) {
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        self.id = "\(accountID)::\(trimmedEmail.lowercased())"
        self.name = trimmedName.isEmpty ? trimmedEmail : trimmedName
        self.email = trimmedEmail
        self.accountID = accountID
    }
}

/// Fetches Google Contacts via the People API using the unified Google OAuth session.
/// Read-only; never modifies or deletes contacts.
struct GoogleContactsClient: Sendable {
    private let transport: any HTTPTransport
    private let connectionsURL = URL(string: "https://people.googleapis.com/v1/people/me/connections")!
    private let otherContactsURL = URL(string: "https://people.googleapis.com/v1/otherContacts")!

    init(transport: any HTTPTransport) {
        self.transport = transport
    }

    private struct PersonName: Decodable {
        let displayName: String?
    }

    private struct PersonEmail: Decodable {
        let value: String?
    }

    private struct Person: Decodable {
        let names: [PersonName]?
        let emailAddresses: [PersonEmail]?
    }

    private struct ConnectionsResponse: Decodable {
        let connections: [Person]?
    }

    private struct OtherContactsResponse: Decodable {
        let otherContacts: [Person]?
    }

    func fetchContacts(token: String, accountID: String) async throws -> [SyncedContact] {
        var req = URLRequest(url: connectionsURL.appending(queryItems: [
            URLQueryItem(name: "personFields", value: "names,emailAddresses"),
            URLQueryItem(name: "pageSize", value: "200")
        ]))
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let data = try await transport.data(for: req)
        guard let decoded = try? JSONDecoder().decode(ConnectionsResponse.self, from: data) else {
            throw ConnectionError.invalidResponse
        }

        var people = decoded.connections ?? []

        // Best-effort include Google "Other Contacts" (people the user has interacted with).
        var otherReq = URLRequest(url: otherContactsURL.appending(queryItems: [
            URLQueryItem(name: "readMask", value: "names,emailAddresses"),
            URLQueryItem(name: "pageSize", value: "200")
        ]))
        otherReq.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let otherData = try? await transport.data(for: otherReq),
           let otherDecoded = try? JSONDecoder().decode(OtherContactsResponse.self, from: otherData),
           let others = otherDecoded.otherContacts {
            people.append(contentsOf: others)
        }

        var seen = Set<String>()
        var result: [SyncedContact] = []
        result.reserveCapacity(people.count)
        for person in people {
            let displayName = person.names?.compactMap(\.displayName).first {
                !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            } ?? ""
            for entry in person.emailAddresses ?? [] {
                guard let rawEmail = entry.value?.trimmingCharacters(in: .whitespacesAndNewlines),
                      GmailOutbound.isAddress(rawEmail) else { continue }
                let key = rawEmail.lowercased()
                guard seen.insert(key).inserted else { continue }
                result.append(SyncedContact(name: displayName, email: rawEmail, accountID: accountID))
            }
        }
        return result.sorted {
            let lhs = $0.name.localizedCaseInsensitiveCompare($1.name)
            return lhs == .orderedSame
                ? $0.email.localizedCaseInsensitiveCompare($1.email) == .orderedAscending
                : lhs == .orderedAscending
        }
    }
}
