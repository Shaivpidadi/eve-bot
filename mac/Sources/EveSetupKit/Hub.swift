import Foundation
import Security

/// The hub the Mac app pairs charms with: its address and an API client with `charms:write`
/// (made in the console, under API clients). The secret lives in the Keychain, nowhere else.
public struct HubLink: Codable, Equatable, Sendable {
    public var url: URL
    public var clientId: String

    public init(url: URL, clientId: String) { self.url = url; self.clientId = clientId }

    /// What the console's "Copy for the Mac app" gives: eve-hub:<base64 of {"url","id","secret"}>.
    public static func parse(_ text: String) -> (HubLink, secret: String)? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("eve-hub:"), let data = Data(base64Encoded: String(trimmed.dropFirst(8))),
              let fields = try? JSONSerialization.jsonObject(with: data) as? [String: String],
              let url = fields["url"].flatMap(URL.init(string:)), url.scheme == "http" || url.scheme == "https",
              let id = fields["id"], let secret = fields["secret"], !id.isEmpty, !secret.isEmpty else { return nil }
        return (HubLink(url: url, clientId: id), secret)
    }

    /// Where the charm asks the hub at boot. A hub on this Mac is reached by the charm at the Mac's
    /// address on the network, not at localhost.
    public func otaURL(lanAddress: String? = HubLink.lanAddress()) -> String {
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        if let host = parts.host, ["localhost", "127.0.0.1", "::1", "0.0.0.0"].contains(host), let lanAddress { parts.host = lanAddress }
        parts.path = "/bot/v1/charm/ota"
        parts.query = nil
        return parts.string!
    }

    /// The console in the browser, optionally open to one Settings tab ("Devices", "Voice").
    public func consoleURL(area: String? = nil) -> URL {
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        parts.path = "/bot"; parts.query = nil; parts.fragment = area.map { "settings/\($0)" }
        return parts.url!
    }

    /// This Mac's IPv4 address on its home network, where a charm on the same Wi-Fi reaches it: a private
    /// address on Wi-Fi or Ethernet (en*), not a VPN's (utun, 100.64/10) or a link-local one.
    public static func lanAddress() -> String? {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else { return nil }
        defer { freeifaddrs(list) }
        var found: [(name: String, address: String)] = []
        for entry in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let flags = Int32(entry.pointee.ifa_flags)
            guard let addr = entry.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET), flags & IFF_UP != 0, flags & IFF_LOOPBACK == 0 else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 { found.append((String(cString: entry.pointee.ifa_name), String(cString: host))) }
        }
        return pickLAN(found)
    }

    static func pickLAN(_ found: [(name: String, address: String)]) -> String? {
        func isPrivate(_ a: String) -> Bool {
            let p = a.split(separator: ".").compactMap { Int($0) }
            guard p.count == 4 else { return false }
            return p[0] == 10 || (p[0] == 172 && (16...31).contains(p[1])) || (p[0] == 192 && p[1] == 168)
        }
        return found.first { $0.name.hasPrefix("en") && isPrivate($0.address) }?.address ?? found.first { isPrivate($0.address) }?.address
    }
}

public struct HubCharm: Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let deviceId: String
    /// When its socket last reached the hub (written at most once a minute).
    public let connectedAt: Date?
    /// Its battery as it last reported it (0-100) and whether it was charging; nil before it has said, or without one.
    public let battery: Int?
    public let charging: Bool

    public init(id: String, name: String, deviceId: String, connectedAt: Date?, battery: Int? = nil, charging: Bool = false) {
        self.id = id; self.name = name; self.deviceId = deviceId; self.connectedAt = connectedAt
        self.battery = battery; self.charging = charging
    }
}

public enum PairResult: Equatable, Sendable {
    /// The charm has not asked the hub yet (it is restarting onto its network): ask again shortly.
    case waiting
    case paired(name: String, already: Bool)
    case otherWorkspace
}

public final class HubClient: @unchecked Sendable {
    public let link: HubLink
    let secret: String
    let http: URLSession

    public init(link: HubLink, secret: String, http: URLSession = .shared) { self.link = link; self.secret = secret; self.http = http }

    func token() async throws -> String {
        let answer = try await post("/bot/v1/auth/token", ["client_id": link.clientId, "client_secret": secret], token: nil)
        if answer.status == 401 || answer.status == 403 { throw SetupError.refused("the hub does not know this Mac's key: connect it again from the console") }
        guard answer.status == 200, let token = answer.json["access_token"] as? String else { throw SetupError.broken("the hub answered \(answer.status)") }   // busy, or down for a moment
        return token
    }

    /// Pairs the board the app set up, by the identity it read over Bluetooth.
    public func pair(_ charm: CharmIdentity, name: String) async throws -> PairResult {
        let answer = try await post("/bot/v1/charm/devices/board", ["deviceId": charm.deviceId, "clientId": charm.clientId, "name": name], token: try await token())
        switch answer.status {
        case 202: return .waiting
        case 200, 201: return .paired(name: (answer.json["device"] as? [String: Any])?["name"] as? String ?? name, already: answer.status == 200)
        case 409: return .otherWorkspace
        case 403: throw SetupError.refused("this Mac's key may not pair charms: give it charms:write")
        case 429, 500...: throw SetupError.broken("the hub answered \(answer.status)")   // ask again
        default: throw SetupError.refused(answer.json["error"] as? String ?? "the hub answered \(answer.status)")
        }
    }

    /// The workspace's charms, and when each last reached the hub.
    public func charms() async throws -> [HubCharm] {
        var request = URLRequest(url: link.url.appending(path: "/bot/v1/charm/devices"))
        request.setValue("Bearer \(try await token())", forHTTPHeaderField: "authorization")
        let (data, response) = try await http.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200, let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw SetupError.refused("the hub would not list charms") }
        let dates = ISO8601DateFormatter()
        dates.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return (json["devices"] as? [[String: Any]] ?? []).compactMap { item in
            guard let id = item["id"] as? String, let name = item["name"] as? String else { return nil }
            let battery = item["battery"] as? [String: Any]
            return HubCharm(id: id, name: name, deviceId: item["deviceId"] as? String ?? "", connectedAt: (item["connectedAt"] as? String).flatMap(dates.date(from:)),
                            battery: (battery?["level"] as? NSNumber)?.intValue, charging: battery?["charging"] as? Bool ?? false)
        }
    }

    /// Renames a paired charm on the hub.
    public func rename(_ id: String, to name: String) async throws {
        let answer = try await post("/bot/v1/charm/devices/\(id)", ["name": name], method: "PATCH", token: try await token())
        guard answer.status == 200 else { throw SetupError.refused(answer.json["error"] as? String ?? "the hub answered \(answer.status)") }
    }

    /// Removes a paired charm from the hub; it will need setting up again.
    public func forget(_ id: String) async throws {
        let answer = try await post("/bot/v1/charm/devices/\(id)", nil, method: "DELETE", token: try await token())
        guard answer.status == 200 else { throw SetupError.refused(answer.json["error"] as? String ?? "the hub answered \(answer.status)") }
    }

    /// Where the charm asks the hub at boot: the hub's address from anywhere when it has one (a Mac's
    /// Tailscale Funnel), else `link.otaURL()` (the deployment's own address, or this Mac's on the home
    /// network). A hub without the answer, or one that cannot be asked, gets the latter.
    public func charmOTA() async -> String {
        guard let token = try? await token() else { return link.otaURL() }
        var request = URLRequest(url: link.url.appending(path: "/bot/v1/charm/address"))
        request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
        guard let (data, response) = try? await http.data(for: request), (response as? HTTPURLResponse)?.statusCode == 200,
              let ota = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["ota"] as? String,
              let url = URL(string: ota), url.scheme == "https", url.host != nil else { return link.otaURL() }
        return ota
    }

    /// Asks until the charm has reached the hub and is paired, or the wait runs out.
    public func pairWhenReady(_ charm: CharmIdentity, name: String, wait: Duration = .seconds(90)) async throws -> PairResult {
        let clock = ContinuousClock(), deadline = clock.now + wait
        while true {
            do {
                let result = try await pair(charm, name: name)
                if result != .waiting { return result }
            } catch SetupError.refused(let why) {
                throw SetupError.refused(why)   // the hub said no: asking again will not change that
            } catch {}                          // the network, or the hub busy for a moment: ask again
            try Task.checkCancellation()
            if clock.now >= deadline { return .waiting }
            try await Task.sleep(for: .seconds(2))
        }
    }

    private func post(_ path: String, _ body: [String: Any]?, method: String = "POST", token: String?) async throws -> (status: Int, json: [String: Any]) {
        var request = URLRequest(url: link.url.appending(path: path))
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization") }
        let (data, response) = try await http.data(for: request)
        return ((response as? HTTPURLResponse)?.statusCode ?? 0, (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:])
    }
}

/// The client secret in the login Keychain, one item per client id.
public enum HubKeychain {
    static let service = "eve hub client"

    public static func save(_ secret: String, for clientId: String) throws {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: clientId]
        SecItemDelete(query as CFDictionary)
        var item = query
        item[kSecValueData as String] = Data(secret.utf8)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw SetupError.broken("the Keychain refused the key (\(status))") }
    }

    public static func delete(for clientId: String) {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: clientId] as CFDictionary)
    }

    public static func secret(for clientId: String) -> String? {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: clientId, kSecReturnData as String: true]
        var out: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
}
