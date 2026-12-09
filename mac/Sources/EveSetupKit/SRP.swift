import BigInt
import CryptoKit
import Foundation

/// The client half of SRP6a as ESP-IDF's protocomm Security 2 runs it (components/protocomm/src/crypto/srp6a):
/// RFC 5054's 3072-bit group with g = 5, SHA-512, k = H(N | PAD(g)), u = H(PAD(A) | PAD(B)),
/// x = H(salt | H(user ":" password)), K = H(S), M1 = H(H(N) xor H(PAD(g)) | H(user) | salt | A | B | K),
/// M2 = H(A | M1 | K). Numbers go over the wire big-endian, without leading zeros.
public struct SRPClient {
    static let N = BigUInt(
        "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD" +
        "EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED" +
        "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F" +
        "83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B" +
        "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510" +
        "15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7" +
        "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C" +
        "BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF",
        radix: 16)!
    static let g = BigUInt(5)
    static let length = 384

    let user: Data
    let password: Data
    let a: BigUInt
    public let publicKey: Data

    /// `secret` is for tests; a real session draws 32 random bytes.
    public init(user: String, password: String, secret: Data? = nil) {
        self.user = Data(user.utf8)
        self.password = Data(password.utf8)
        var system = SystemRandomNumberGenerator()   // the kernel's CSPRNG, which cannot fail the way SecRandomCopyBytes can
        a = BigUInt(secret ?? Data((0..<32).map { _ in UInt8.random(in: 0...255, using: &system) }))
        publicKey = Self.g.power(a, modulus: Self.N).serialize()
    }

    public struct Proof {
        public let clientProof: Data
        public let expectedServerProof: Data
        public let sessionKey: Data
    }

    /// From the device's B and salt: what to send, what the device must answer, and the session key.
    public func proof(serverKey: Data, salt: Data) throws -> Proof {
        let B = BigUInt(serverKey)
        guard serverKey.count <= Self.length, B % Self.N != 0 else { throw ProtoError(description: "the device's key is not valid") }
        let u = BigUInt(Self.hash(Self.pad(publicKey), Self.pad(serverKey)))
        guard u != 0 else { throw ProtoError(description: "the keys hash to zero") }
        let k = BigUInt(Self.hash(Self.N.serialize(), Self.pad(Self.g.serialize())))
        let x = BigUInt(Self.hash(salt, Self.hash(user, Data(":".utf8), password)))
        let gx = Self.g.power(x, modulus: Self.N)
        let kgx = (k * gx) % Self.N
        let base = (B + Self.N - kgx) % Self.N
        let S = base.power(a + u * x, modulus: Self.N)
        let K = Self.hash(S.serialize())
        let hN = [UInt8](Self.hash(Self.N.serialize()))
        let hg = [UInt8](Self.hash(Self.pad(Self.g.serialize())))
        let xor = Data(zip(hN, hg).map { $0 ^ $1 })
        let M1 = Self.hash(xor, Self.hash(user), salt, publicKey, serverKey, K)
        return Proof(clientProof: M1, expectedServerProof: Self.hash(publicKey, M1, K), sessionKey: K)
    }

    static func pad(_ data: Data) -> Data { Data(count: max(0, length - data.count)) + data }

    static func hash(_ parts: Data...) -> Data {
        var sha = SHA512()
        for part in parts { sha.update(data: part) }
        return Data(sha.finalize())
    }
}
