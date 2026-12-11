@testable import EveSetupKit
import XCTest

final class CharmTests: XCTestCase {
    func testReadsTheJoinStatesTheCharmAnswers() {
        XCTAssertEqual(Charm.state(["state": "connecting", "ssid": "home"]), .connecting)
        XCTAssertEqual(Charm.state(["state": "joined"]), .joined)
        XCTAssertEqual(Charm.state(["state": "failed", "reason": "wrong password"]), .failed("wrong password"))
        XCTAssertEqual(Charm.state(["state": "failed"]), .failed("could not join"))
        XCTAssertEqual(Charm.state([:]), .idle)
    }
}
