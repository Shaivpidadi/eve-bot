@testable import EveSetupKit
import XCTest

final class HubTests: XCTestCase {
    func testReadsTheConsolesCode() throws {
        let code = "eve-hub:" + Data(#"{"url":"https://eve.example.app","id":"default.cli_abc","secret":"bsk_x"}"#.utf8).base64EncodedString()
        let (link, secret) = try XCTUnwrap(HubLink.parse("  \(code)\n"))
        XCTAssertEqual(link, HubLink(url: URL(string: "https://eve.example.app")!, clientId: "default.cli_abc"))
        XCTAssertEqual(secret, "bsk_x")
        XCTAssertNil(HubLink.parse("eve-hub:" + Data(#"{"url":"file:///etc","id":"a","secret":"b"}"#.utf8).base64EncodedString()))
        XCTAssertNil(HubLink.parse("bsk_x"))
    }

    func testTheCharmReachesAHubOnThisMacAtItsNetworkAddress() {
        XCTAssertEqual(HubLink(url: URL(string: "http://localhost:3000")!, clientId: "c").otaURL(lanAddress: "192.168.1.20"), "http://192.168.1.20:3000/bot/v1/charm/ota")
        XCTAssertEqual(HubLink(url: URL(string: "https://eve.example.app/console?x=1")!, clientId: "c").otaURL(lanAddress: "192.168.1.20"), "https://eve.example.app/bot/v1/charm/ota")
    }

    func testGivesTheCharmTheHomeNetworksAddressNotAVPNs() {
        XCTAssertEqual(HubLink.pickLAN([("utun4", "100.101.5.6"), ("en7", "169.254.3.4"), ("en0", "192.168.12.68")]), "192.168.12.68")
        XCTAssertEqual(HubLink.pickLAN([("bridge100", "10.0.0.2")]), "10.0.0.2")
        XCTAssertNil(HubLink.pickLAN([("utun4", "100.101.5.6")]))
    }
}
