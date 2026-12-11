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

    func testConsoleURLPointsToSettingsTabs() {
        let link = HubLink(url: URL(string: "https://eve.example.app/old?x=1")!, clientId: "c")
        XCTAssertEqual(link.consoleURL(area: "Devices").absoluteString, "https://eve.example.app/bot#settings/Devices")
        XCTAssertEqual(link.consoleURL(area: "Voice").absoluteString, "https://eve.example.app/bot#settings/Voice")
    }

    func testRenamesAndForgetsACharm() async throws {
        var seen: [(method: String, path: String, auth: String?, body: String?)] = []
        StubHTTP.handle = { req in
            let body = req.httpBodyStream.map { s in
                s.open(); defer { s.close() }
                var data = Data(), buf = [UInt8](repeating: 0, count: 1024)
                while s.hasBytesAvailable { let n = s.read(&buf, maxLength: buf.count); if n > 0 { data.append(buf, count: n) } else { break } }
                return String(data: data, encoding: .utf8) ?? ""
            } ?? req.httpBody.flatMap { String(data: $0, encoding: .utf8) }
            seen.append((req.httpMethod ?? "", req.url?.path ?? "", req.value(forHTTPHeaderField: "authorization"), body))
            if req.url?.path == "/bot/v1/auth/token" { return (200, #"{"access_token":"tok"}"#) }
            if req.httpMethod == "DELETE", req.url?.path == "/bot/v1/charm/devices/gone" { return (404, #"{"error":"No such device."}"#) }
            return (200, #"{"device":{"id":"dev_1","name":"Studio"}}"#)
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubHTTP.self]
        let hub = HubClient(link: HubLink(url: URL(string: "http://hub.test")!, clientId: "c"), secret: "s", http: URLSession(configuration: config))
        try await hub.rename("dev_1", to: "Studio")
        try await hub.forget("dev_1")
        do { try await hub.forget("gone"); XCTFail("expected refusal") } catch SetupError.refused(let why) { XCTAssertEqual(why, "No such device.") }
        let calls = seen.filter { $0.path != "/bot/v1/auth/token" }
        XCTAssertEqual(calls.map { "\($0.method) \($0.path)" }, ["PATCH /bot/v1/charm/devices/dev_1", "DELETE /bot/v1/charm/devices/dev_1", "DELETE /bot/v1/charm/devices/gone"])
        XCTAssertEqual(calls[0].auth, "Bearer tok")
        XCTAssertEqual(calls[0].body, #"{"name":"Studio"}"#)
    }
}

extension HubTests {
    func testGivesTheCharmTheHubsAddressFromAnywhereWhenItHasOne() async throws {
        var answer: (Int, String) = (200, #"{"ota":"https://studio.tail1234.ts.net/bot/v1/charm/ota"}"#)
        StubHTTP.handle = { req in req.url?.path == "/bot/v1/auth/token" ? (200, #"{"access_token":"tok"}"#) : answer }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubHTTP.self]
        let hub = HubClient(link: HubLink(url: URL(string: "https://eve.example.app")!, clientId: "c"), secret: "s", http: URLSession(configuration: config))
        let ota = await hub.charmOTA()
        XCTAssertEqual(ota, "https://studio.tail1234.ts.net/bot/v1/charm/ota")
        for other in [(200, #"{"ota":null}"#), (404, "{}"), (200, #"{"ota":"http://plain.example/bot/v1/charm/ota"}"#)] {
            answer = other
            let fallback = await hub.charmOTA()
            XCTAssertEqual(fallback, "https://eve.example.app/bot/v1/charm/ota")
        }
    }
}

private final class StubHTTP: URLProtocol {
    static var handle: ((URLRequest) -> (Int, String))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let (status, body) = Self.handle?(request) ?? (500, "{}")
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["content-type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
