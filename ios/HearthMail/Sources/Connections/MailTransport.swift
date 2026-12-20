import Foundation

/// Deliberately never surface server bodies, request URLs or NSError descriptions.
enum ConnectionError: Error, LocalizedError, Equatable {
    case unconfigured, cancelled, signIn, permissions, wrongAccount, expired
    case offline, unavailable, limited, forbidden, invalidResponse, missing, storage
    case rejectedMessage, calendarPermission, calendarForbidden, calendarConflict, calendarRejected, duplicateEvent
    case invalidEndpoint, keyRequired, invalidModel, rejectedKey, tooLong, insecure, consentRequired

    var errorDescription: String? {
        switch self {
        case .unconfigured: "This build needs an iOS Google client. You can still explore the sample inbox."
        case .cancelled: "Sign-in cancelled. Nothing was changed."
        case .signIn: "Google sign-in couldn’t finish. Check your connection and try again."
        case .permissions: "Allow Gmail access to read mail and sync your changes. You can also use the sample inbox."
        case .wrongAccount: "Choose the Google account already connected here, or disconnect it before switching."
        case .expired: "Sign in to Google again to resume syncing."
        case .offline: "You’re offline. Reconnect and try again."
        case .unavailable: "The service couldn’t be reached. Try again in a moment."
        case .limited: "Request limit reached. Wait a few minutes before retrying."
        case .forbidden: "Gmail access was denied. Check the Gmail API and your account permissions."
        case .invalidResponse: "The response was incomplete or in an unexpected format."
        case .missing: "That resource is no longer available."
        case .storage: "Couldn’t access protected storage. Unlock your device and check available space."
        case .rejectedMessage: "Gmail rejected the message. Check the addresses and message before trying again."
        case .calendarPermission: "Allow calendar list and event access to sync Google Calendar. Gmail stays connected."
        case .calendarForbidden: "Google denied calendar access. Check calendar permissions and that the Google Calendar API is enabled."
        case .calendarConflict: "This event changed in Google Calendar. Close the editor and review the latest version."
        case .calendarRejected: "Google Calendar couldn’t save this change. Check the event details."
        case .duplicateEvent: "An event with this ID already exists. Refresh Google Calendar."
        case .invalidEndpoint: "Use a valid base URL without credentials, a query, or a fragment."
        case .consentRequired: "Allow this provider to process the selected text before enabling it."
        case .keyRequired: "Enter an API key for this provider."
        case .invalidModel: "Enter the model ID shown by your provider."
        case .rejectedKey: "Access denied. Check your API key and model permissions."
        case .tooLong: "Select a shorter passage and try again."
        case .insecure: "Use HTTPS. Only a private network IP can use HTTP, without an API key."
        }
    }

    static func describe(_ error: Error) -> String {
        (error as? Self ?? .unavailable).localizedDescription
    }
}

protocol HTTPTransport: Sendable {
    func data(for request: URLRequest) async throws -> Data
}

/// Never follow redirects carrying mailbox data, API credentials or email text.
final class PrivateHTTP: NSObject, HTTPTransport, URLSessionTaskDelegate {
    static let shared = PrivateHTTP()

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 35
        config.timeoutIntervalForResource = 60
        config.httpMaximumConnectionsPerHost = 4
        return URLSession(configuration: config)
    }()

    func data(for request: URLRequest) async throws -> Data {
        do {
            try Task.checkCancellation()
            let (data, response) = try await session.data(for: request, delegate: self)
            try Task.checkCancellation()
            guard let http = response as? HTTPURLResponse else { throw ConnectionError.invalidResponse }
            let gmail = request.url?.host == "gmail.googleapis.com"
            let calendar = request.url?.host == "www.googleapis.com" && request.url?.path.hasPrefix("/calendar/v3/") == true
            let google = gmail || calendar
            switch http.statusCode {
            case 200..<300:
                guard data.count <= (google ? 32_000_000 : 2_000_000) else { throw ConnectionError.invalidResponse }
                return data
            case 401: throw google ? ConnectionError.expired : .rejectedKey
            case 403 where calendar: throw ConnectionError.calendarForbidden
            case 403: throw gmail ? ConnectionError.forbidden : .rejectedKey
            case 404, 410: throw google ? ConnectionError.missing : .invalidEndpoint
            case 409 where calendar: throw ConnectionError.duplicateEvent
            case 412 where calendar: throw ConnectionError.calendarConflict
            case 429: throw ConnectionError.limited
            case 400, 422:
                if calendar { throw ConnectionError.calendarRejected }
                if gmail && request.url?.path.hasSuffix("/messages/send") == true { throw ConnectionError.rejectedMessage }
                throw gmail ? ConnectionError.invalidResponse : .invalidModel
            default: throw ConnectionError.unavailable
            }
        } catch let error as URLError {
            switch error.code {
            case .cancelled: throw CancellationError()
            case .notConnectedToInternet, .networkConnectionLost: throw ConnectionError.offline
            default: throw ConnectionError.unavailable
            }
        }
    }
}
