import CryptoKit
@testable import EveSetupKit
import XCTest

/// The charm's side of the encrypted requests, as security2.c keeps it: decrypt at the counter, step, encrypt the answer, step.
final class EchoCharm: SetupTransport {
    let key: SymmetricKey
    var iv: [UInt8]
    var fail = false
    var gate: CheckedContinuation<Void, Never>?
    var hold = false

    init(key: SymmetricKey, iv: [UInt8]) { self.key = key; self.iv = iv }

    func request(_ endpoint: String, _ data: Data) async throws -> Data {
        if hold { await withCheckedContinuation { gate = $0 } }
        if fail { throw SetupError.broken("dropped") }
        let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: data.dropLast(16), tag: data.suffix(16))
        let body = try AES.GCM.open(box, using: key)
        step()
        let sealed = try AES.GCM.seal(Data(endpoint.utf8) + body, using: key, nonce: AES.GCM.Nonce(data: iv))
        step()
        return sealed.ciphertext + sealed.tag
    }

    func step() { var i = 11; while i >= 8 { iv[i] &+= 1; if iv[i] != 0 { break }; i -= 1 } }
}

final class SessionTests: XCTestCase {
    func open() -> (SetupSession, EchoCharm) {
        let key = SymmetricKey(size: .bits256), iv = [UInt8](repeating: 9, count: 8) + [0, 0, 0, 1]
        let charm = EchoCharm(key: key, iv: iv)
        let session = SetupSession(transport: charm)
        session.key = key
        session.iv = iv
        return (session, charm)
    }

    func testStaysInStepOverManyRequests() async throws {
        let (session, _) = open()
        for n in 0..<300 {
            let answer = try await session.call("eve-scan", Data("\(n)".utf8))
            XCTAssertEqual(answer, Data("eve-scan\(n)".utf8))
        }
    }

    func testAFailedRequestEndsTheSession() async throws {
        let (session, charm) = open()
        charm.fail = true
        do { _ = try await session.call("eve-wifi", Data()); XCTFail() } catch {}
        charm.fail = false
        do { _ = try await session.call("eve-wifi", Data()); XCTFail() } catch { XCTAssertEqual(error as? SetupError, .broken("no session")) }
    }

    func testRefusesASecondRequestWhileOneIsOut() async throws {
        let (session, charm) = open()
        charm.hold = true
        let first = Task { try await session.call("eve-hub", Data("a".utf8)) }
        while charm.gate == nil { await Task.yield() }
        do { _ = try await session.call("eve-hub", Data("b".utf8)); XCTFail() } catch { XCTAssertEqual(error as? SetupError, .broken("one request at a time")) }
        charm.hold = false
        charm.gate?.resume()
        let answer = try await first.value
        XCTAssertEqual(answer, Data("eve-huba".utf8))
    }
}
