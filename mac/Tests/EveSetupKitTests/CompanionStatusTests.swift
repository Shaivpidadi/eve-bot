import EveSetupKit
import XCTest

final class CompanionStatusTests: XCTestCase {
    private let now = CompanionStatus.parseDate("2026-12-11T13:00:00.000Z")!

    private func json(at: String = "2026-12-11T12:59:55.000Z", connected: Bool = true, problem: String? = nil, recent: String = "[]") -> Data {
        let prob = problem.map { "\"\($0)\"" } ?? "null"
        let text = """
        {"hub":"https://eve.example.app","name":"MacBook","at":"\(at)","connected":\(connected),"problem":\(prob),"recent":\(recent)}
        """
        return Data(text.utf8)
    }

    func testFreshAndConnectedIsConnected() {
        let recent = #"[{"at":"2026-12-11T12:58:00.000Z","tool":"run","what":"git status","ok":true,"bucket":"safe"}]"#
        let snap = CompanionSnapshot.evaluate(data: json(recent: recent), agentLoaded: true, plistExists: true, now: now)
        XCTAssertEqual(snap.state, .connected)
        XCTAssertEqual(snap.status?.hubHost, "eve.example.app")
        XCTAssertEqual(snap.status?.recent.count, 1)
        XCTAssertEqual(snap.status?.recent.first?.bucket, "safe")
    }

    func testFreshConnectedWithProblemIsRefusing() {
        let snap = CompanionSnapshot.evaluate(data: json(problem: "Refusing everything: allowlist is writable"), agentLoaded: true, plistExists: true, now: now)
        XCTAssertEqual(snap.state, .refusing)
        XCTAssertEqual(snap.status?.problem, "Refusing everything: allowlist is writable")
    }

    func testOlderThanTwentySecondsIsOffline() {
        let stale = json(at: "2026-12-11T12:59:39.000Z", connected: true)
        let snap = CompanionSnapshot.evaluate(data: stale, agentLoaded: true, plistExists: true, now: now)
        XCTAssertEqual(snap.state, .offline)
        XCTAssertNotNil(snap.status)
    }

    func testDisconnectedIsOffline() {
        let disconnected = json(connected: false, problem: "Cannot reach the hub")
        let snap = CompanionSnapshot.evaluate(data: disconnected, agentLoaded: true, plistExists: true, now: now)
        XCTAssertEqual(snap.state, .offline)
        XCTAssertEqual(snap.status?.problem, "Cannot reach the hub")
    }

    func testAgentNotLoadedIsPaused() {
        let snap = CompanionSnapshot.evaluate(data: json(), agentLoaded: false, plistExists: true, now: now)
        XCTAssertEqual(snap.state, .paused)
        XCTAssertNotNil(snap.status)
    }

    func testMissingPlistIsNotInstalled() {
        let snap = CompanionSnapshot.evaluate(data: json(), agentLoaded: false, plistExists: false, now: now)
        XCTAssertEqual(snap.state, .notInstalled)
    }

    func testUnreadableOrMissingFileIsOffline() {
        let bad = CompanionSnapshot.evaluate(data: Data("not json".utf8), agentLoaded: true, plistExists: true, now: now)
        XCTAssertEqual(bad.state, .offline)
        XCTAssertNil(bad.status)

        let missing = CompanionSnapshot.evaluate(data: nil, agentLoaded: true, plistExists: true, now: now)
        XCTAssertEqual(missing.state, .offline)
        XCTAssertNil(missing.status)
    }

    func testKeepsWhatTheHubSaidAboutRunningAMacAgainstIt() {
        let json = #"{"hub":"https://eve.example.app","name":"Studio","at":"2026-12-11T12:59:55.000Z","connected":true,"problem":null,"notice":"This hub runs on Vercel.","recent":[]}"#
        let snapshot = CompanionSnapshot.evaluate(data: Data(json.utf8), agentLoaded: true, plistExists: true, now: now)
        XCTAssertEqual(snapshot.state, .connected)
        XCTAssertEqual(snapshot.status?.notice, "This hub runs on Vercel.")
    }

    func testRelativeTimeFormatting() {
        XCTAssertEqual(CompanionStatus.relativeTime("2026-12-11T12:59:30.000Z", now: now), "just now")
        XCTAssertEqual(CompanionStatus.relativeTime("2026-12-11T12:55:00.000Z", now: now), "5 min ago")
        XCTAssertEqual(CompanionStatus.relativeTime("2026-12-11T10:30:00Z", now: now), "2 h ago")
        XCTAssertEqual(CompanionStatus.relativeTime("not-a-date", now: now), "")
    }
}
