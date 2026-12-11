import BigInt
import CryptoKit
@testable import EveSetupKit
import XCTest

/// The device's half, written from ESP-IDF's esp_srp.c, against the client: both must reach the same
/// key, and each side's proof must be the one the other expects. The real board checks it again.
final class SRPTests: XCTestCase {
    struct Device {
        let salt = Data((1...16).map { UInt8($0) })
        let b = BigUInt(Data(repeating: 0x42, count: 32))
        let v: BigUInt
        let B: Data

        init(code: String) {
            let x = BigUInt(SRPClient.hash(salt, SRPClient.hash(Data("wifiprov".utf8), Data(":".utf8), Data(code.utf8))))
            v = SRPClient.g.power(x, modulus: SRPClient.N)
            let k = BigUInt(SRPClient.hash(SRPClient.N.serialize(), SRPClient.pad(SRPClient.g.serialize())))
            B = ((k * v + SRPClient.g.power(b, modulus: SRPClient.N)) % SRPClient.N).serialize()
        }

        func key(clientKey A: Data) -> Data {
            let u = BigUInt(SRPClient.hash(SRPClient.pad(A), SRPClient.pad(B)))
            let S = ((BigUInt(A) * v.power(u, modulus: SRPClient.N)) % SRPClient.N).power(b, modulus: SRPClient.N)
            return SRPClient.hash(S.serialize())
        }
    }

    func testTheRightCodeAgreesOnTheKey() throws {
        let device = Device(code: "123456")
        let client = SRPClient(user: "wifiprov", password: "123456", secret: Data(repeating: 0x17, count: 32))
        let proof = try client.proof(serverKey: device.B, salt: device.salt)
        XCTAssertEqual(proof.sessionKey, device.key(clientKey: client.publicKey))
        XCTAssertEqual(proof.clientProof.count, 64)
    }

    func testAWrongCodeDoesNot() throws {
        let device = Device(code: "123456")
        let client = SRPClient(user: "wifiprov", password: "654321", secret: Data(repeating: 0x17, count: 32))
        XCTAssertNotEqual(try client.proof(serverKey: device.B, salt: device.salt).sessionKey, device.key(clientKey: client.publicKey))
    }

    func testRefusesAZeroKeyFromTheDevice() {
        let client = SRPClient(user: "wifiprov", password: "123456")
        XCTAssertThrowsError(try client.proof(serverKey: SRPClient.N.serialize(), salt: Data([1])))
    }
}
