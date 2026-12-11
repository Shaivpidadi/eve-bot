import Foundation

/// The little of protobuf the session messages need (protocomm's session.proto and sec2.proto):
/// varints and length-delimited fields, written in field order, read into a field table.
struct ProtoWriter {
    private(set) var data = Data()

    mutating func varint(_ field: Int, _ value: UInt64) {
        key(field, wire: 0)
        raw(value)
    }

    mutating func bytes(_ field: Int, _ value: Data) {
        key(field, wire: 2)
        raw(UInt64(value.count))
        data.append(value)
    }

    mutating func message(_ field: Int, _ build: (inout ProtoWriter) -> Void) {
        var inner = ProtoWriter()
        build(&inner)
        bytes(field, inner.data)
    }

    private mutating func key(_ field: Int, wire: UInt64) { raw(UInt64(field) << 3 | wire) }

    private mutating func raw(_ value: UInt64) {
        var v = value
        while v >= 0x80 {
            data.append(UInt8(v & 0x7F) | 0x80)
            v >>= 7
        }
        data.append(UInt8(v))
    }
}

struct ProtoError: Error, CustomStringConvertible {
    let description: String
}

/// A message's fields by number: the last varint and the last bytes of each (enough for these messages).
struct ProtoFields {
    private var varints: [Int: UInt64] = [:]
    private var blobs: [Int: Data] = [:]

    init(_ data: Data) throws {
        let bytes = [UInt8](data)
        var at = 0
        func read() throws -> UInt64 {
            var value: UInt64 = 0
            var shift: UInt64 = 0
            while true {
                guard at < bytes.count, shift < 64 else { throw ProtoError(description: "a varint runs past the end") }
                let byte = bytes[at]
                at += 1
                value |= UInt64(byte & 0x7F) << shift
                if byte & 0x80 == 0 { return value }
                shift += 7
            }
        }
        while at < bytes.count {
            let key = try read()
            let field = Int(key >> 3)
            switch key & 7 {
            case 0: varints[field] = try read()
            case 2:
                // The peer's length, so neither a number past Int nor one past the end may trap.
                guard let length = Int(exactly: try read()), length <= bytes.count - at else { throw ProtoError(description: "field \(field) runs past the end") }
                blobs[field] = Data(bytes[at..<at + length])
                at += length
            default: throw ProtoError(description: "field \(field) has a wire type these messages never use")
            }
        }
    }

    func varint(_ field: Int) -> UInt64 { varints[field] ?? 0 }
    func bytes(_ field: Int) -> Data? { blobs[field] }
    func message(_ field: Int) throws -> ProtoFields? { try blobs[field].map(ProtoFields.init) }
}
