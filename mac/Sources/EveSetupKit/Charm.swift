import Foundation

/// What the Mac app asks of a charm in set-up, over an open session: where its hub is, which
/// networks it hears, and which one to join. Each is one small JSON request (decision 0006).
public struct CharmIdentity: Equatable, Sendable {
    public let deviceId: String
    public let clientId: String
}

public struct Network: Equatable, Sendable {
    public let ssid: String
    public let rssi: Int
    public let secure: Bool
    /// The charm already has its password.
    public let known: Bool

    public init(ssid: String, rssi: Int, secure: Bool, known: Bool) {
        self.ssid = ssid; self.rssi = rssi; self.secure = secure; self.known = known
    }
}

public enum JoinState: Equatable, Sendable {
    case idle, connecting, joined
    case failed(String)
}

public final class Charm {
    let session: SetupSession

    public init(session: SetupSession) { self.session = session }

    /// Stores the hub's OTA address on the charm and reads who it is, which the hub pairs it by.
    public func setHub(ota: String) async throws -> CharmIdentity {
        let answer = try await session.call("eve-hub", json: ["v": 1, "ota": ota])
        guard answer["stored"] as? Bool == true else { throw SetupError.refused(answer["error"] as? String ?? "the hub address was not stored") }
        guard let deviceId = answer["deviceId"] as? String, let clientId = answer["clientId"] as? String else { throw SetupError.broken("no identity in the answer") }
        return CharmIdentity(deviceId: deviceId, clientId: clientId)
    }

    /// The networks the charm hears, strongest first; asks again while it is still scanning.
    public func networks(wait: Duration = .seconds(12)) async throws -> [Network] {
        let clock = ContinuousClock(), deadline = clock.now + wait
        while true {
            let answer = try await session.call("eve-scan", json: [:])
            let list = (answer["networks"] as? [[String: Any]] ?? []).compactMap { item -> Network? in
                guard let ssid = item["ssid"] as? String else { return nil }
                return Network(ssid: ssid, rssi: item["rssi"] as? Int ?? 0, secure: item["secure"] as? Bool ?? true, known: item["known"] as? Bool ?? false)
            }
            if answer["scanning"] as? Bool != true && !list.isEmpty || clock.now >= deadline { return list }
            try await Task.sleep(for: .milliseconds(800))
        }
    }

    /// Tries a network and waits for the answer: joined, or why not (a wrong password, not found).
    /// A nil password on a network the charm knows uses the one it has.
    public func join(ssid: String, password: String?, wait: Duration = .seconds(30)) async throws -> JoinState {
        var body: [String: Any] = ["ssid": ssid]
        if let password { body["password"] = password }
        var state = try Self.state(await session.call("eve-wifi", json: body))
        let clock = ContinuousClock(), deadline = clock.now + wait
        while state == .connecting || state == .idle, clock.now < deadline {
            try await Task.sleep(for: .seconds(1))
            state = try Self.state(await session.call("eve-wifi", json: [:]))
        }
        return state
    }

    /// Once joined: the charm restarts onto its network, and Bluetooth ends with it.
    public func finish() async throws {
        _ = try await session.call("eve-wifi", json: ["done": true])
    }

    static func state(_ answer: [String: Any]) -> JoinState {
        switch answer["state"] as? String {
        case "connecting": return .connecting
        case "joined": return .joined
        case "failed": return .failed(answer["reason"] as? String ?? "could not join")
        default: return .idle
        }
    }
}
