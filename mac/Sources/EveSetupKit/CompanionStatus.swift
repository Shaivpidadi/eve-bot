import Foundation

/// One recent tool call recorded by the Mac companion in `status.json`.
public struct CompanionCall: Decodable, Equatable, Sendable {
    public let at: String
    public let tool: String
    public let what: String
    public let ok: Bool
    public let bucket: String?
    public let why: String?
    public let error: String?

    public init(at: String, tool: String, what: String, ok: Bool, bucket: String? = nil, why: String? = nil, error: String? = nil) {
        self.at = at
        self.tool = tool
        self.what = what
        self.ok = ok
        self.bucket = bucket
        self.why = why
        self.error = error
    }
}

/// The payload written by `companion/mac-companion.ts` to `~/Library/Application Support/eve-bot/status.json`.
public struct CompanionStatus: Decodable, Equatable, Sendable {
    public let hub: String
    public let name: String
    public let at: String
    public let connected: Bool
    public let problem: String?
    /// What the hub said about running a Mac against it (a hub on Vercel: not for the Hobby plan).
    public let notice: String?
    public let recent: [CompanionCall]

    public init(hub: String, name: String, at: String, connected: Bool, problem: String? = nil, notice: String? = nil, recent: [CompanionCall] = []) {
        self.hub = hub
        self.name = name
        self.at = at
        self.connected = connected
        self.problem = problem
        self.notice = notice
        self.recent = recent
    }

    public var hubHost: String? { URL(string: hub)?.host }

    /// Parses an ISO-8601 timestamp with or without fractional seconds.
    public static func parseDate(_ stamp: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = withFraction.date(from: stamp) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: stamp)
    }

    /// Short elapsed label for a recent action (`just now`, `5 min ago`, `2 h ago`).
    public static func relativeTime(_ stamp: String, now: Date = Date()) -> String {
        guard let date = parseDate(stamp) else { return "" }
        let seconds = max(0, Int(now.timeIntervalSince(date)))
        if seconds < 60 { return "just now" }
        if seconds < 3600 { return "\(seconds / 60) min ago" }
        return "\(seconds / 3600) h ago"
    }
}

/// The companion's health on this Mac.
public enum CompanionState: Equatable, Sendable {
    case connected
    case refusing
    case offline
    case paused
    case notInstalled
}

/// Pure evaluation of the Mac companion's state from `status.json` and LaunchAgent facts.
public struct CompanionSnapshot: Equatable, Sendable {
    public static let freshnessSeconds: TimeInterval = 20

    public let state: CompanionState
    public let status: CompanionStatus?

    public init(state: CompanionState, status: CompanionStatus?) {
        self.state = state
        self.status = status
    }

    public static func evaluate(data: Data?, agentLoaded: Bool, plistExists: Bool, now: Date = Date()) -> CompanionSnapshot {
        let status = data.flatMap { try? JSONDecoder().decode(CompanionStatus.self, from: $0) }
        guard plistExists else { return CompanionSnapshot(state: .notInstalled, status: status) }
        guard agentLoaded else { return CompanionSnapshot(state: .paused, status: status) }
        guard let status,
              let at = CompanionStatus.parseDate(status.at),
              now.timeIntervalSince(at) < freshnessSeconds,
              status.connected else {
            return CompanionSnapshot(state: .offline, status: status)
        }
        if let problem = status.problem, !problem.isEmpty {
            return CompanionSnapshot(state: .refusing, status: status)
        }
        return CompanionSnapshot(state: .connected, status: status)
    }
}
