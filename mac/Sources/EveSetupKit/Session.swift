import CryptoKit
import Foundation

/// How a request reaches the charm's protocomm: Bluetooth in the app, the USB QA console in tests.
public protocol SetupTransport: AnyObject {
    func request(_ endpoint: String, _ data: Data) async throws -> Data
}

public enum SetupError: Error, CustomStringConvertible, Equatable {
    case wrongCode
    case refused(String)
    case broken(String)

    public var description: String {
        switch self {
        case .wrongCode: return "That code is not the one on the charm's screen."
        case .refused(let why): return "The charm refused: \(why)"
        case .broken(let why): return "The set-up connection broke: \(why)"
        }
    }
}

/// A Security 2 session with the charm (protocomm's security2.c, patch version 1): SRP6a proves both
/// sides know the code on the screen, then every request and answer is AES-256-GCM under the first
/// 32 bytes of K. One 12-byte IV (the device's 8-byte session id and a big-endian counter from 1)
/// steps on with every message either way, so the two ends must stay in step.
public final class SetupSession {
    let transport: SetupTransport
    var key: SymmetricKey?   // internal for tests
    var iv = [UInt8]()
    private var busy = false
    private let lock = NSLock()

    public init(transport: SetupTransport) { self.transport = transport }

    public func open(code: String) async throws {
        lock.withLock { key = nil }
        let srp = SRPClient(user: "wifiprov", password: code)
        var cmd0 = ProtoWriter()
        cmd0.varint(2, 2)   // SecScheme2
        cmd0.message(12) { sec2 in
            sec2.varint(1, 0)   // S2Session_Command0
            sec2.message(20) { $0.bytes(1, srp.user); $0.bytes(2, srp.publicKey) }
        }
        let resp0 = try await payload(transport.request("prov-session", cmd0.data), field: 21)
        guard resp0.varint(1) == 0, let serverKey = resp0.bytes(2), let salt = resp0.bytes(3) else { throw SetupError.refused("no key from the charm") }
        let proof = try srp.proof(serverKey: serverKey, salt: salt)

        var cmd1 = ProtoWriter()
        cmd1.varint(2, 2)
        cmd1.message(12) { sec2 in
            sec2.varint(1, 2)   // S2Session_Command1
            sec2.message(22) { $0.bytes(1, proof.clientProof) }
        }
        let reply: Data
        do { reply = try await transport.request("prov-session", cmd1.data) } catch SetupError.refused { throw SetupError.wrongCode }
        guard !reply.isEmpty else { throw SetupError.wrongCode }   // over Bluetooth a refused proof can come back empty
        let resp1 = try payload(reply, field: 23)
        guard resp1.varint(1) == 0, resp1.bytes(2) == proof.expectedServerProof, let nonce = resp1.bytes(3), nonce.count == 12 else { throw SetupError.wrongCode }
        key = SymmetricKey(data: proof.sessionKey.prefix(32))
        iv = [UInt8](nonce)
    }

    /// One encrypted request to an endpoint, and its decrypted answer. One at a time: both ends step
    /// the same IV counter, so a second request in the middle would take the first's answer's nonce.
    /// Any failure ends the session (the charm may have stepped on or not); open it again with the code.
    public func call(_ endpoint: String, _ body: Data) async throws -> Data {
        let mine = lock.withLock { () -> Bool in
            guard !busy, key != nil else { return false }
            busy = true
            return true
        }
        guard mine else { throw SetupError.broken(key == nil ? "no session" : "one request at a time") }
        defer { lock.withLock { busy = false } }
        do {
            return try await exchange(endpoint, body)
        } catch {
            lock.withLock { key = nil }
            throw error
        }
    }

    private func exchange(_ endpoint: String, _ body: Data) async throws -> Data {
        guard let key, iv[8...].contains(where: { $0 != 0xFF }) else { throw SetupError.broken("the session has run out of nonces") }
        let sealed = try AES.GCM.seal(body, using: key, nonce: AES.GCM.Nonce(data: iv))
        step()
        let answer = try await transport.request(endpoint, sealed.ciphertext + sealed.tag)
        guard answer.count >= 16 else { throw SetupError.broken("a short answer") }
        let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: answer.dropLast(16), tag: answer.suffix(16))
        step()
        do { return try AES.GCM.open(box, using: key) } catch { throw SetupError.broken("an answer that does not decrypt") }
    }

    /// The same, in JSON both ways.
    public func call(_ endpoint: String, json: [String: Any]) async throws -> [String: Any] {
        let data = try await call(endpoint, JSONSerialization.data(withJSONObject: json))
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw SetupError.broken("an answer that is not JSON") }
        return object
    }

    private func step() {
        var counter = UInt32(iv[8]) << 24 | UInt32(iv[9]) << 16 | UInt32(iv[10]) << 8 | UInt32(iv[11])
        counter &+= 1
        iv[8] = UInt8(counter >> 24); iv[9] = UInt8(counter >> 16 & 0xFF); iv[10] = UInt8(counter >> 8 & 0xFF); iv[11] = UInt8(counter & 0xFF)
    }

    private func payload(_ data: Data, field: Int) throws -> ProtoFields {
        guard let sec2 = try ProtoFields(data).message(12), let inner = try sec2.message(field) else { throw SetupError.broken("an answer that is not a session message") }
        return inner
    }
}
