@testable import EveSetupKit
import XCTest

final class ProtobufTests: XCTestCase {
    func testWritesAndReadsTheSessionMessageShape() throws {
        var writer = ProtoWriter()
        writer.varint(2, 2)
        writer.message(12) { sec2 in
            sec2.varint(1, 0)
            sec2.message(20) { $0.bytes(1, Data("wifiprov".utf8)); $0.bytes(2, Data(repeating: 7, count: 384)) }
        }
        let fields = try ProtoFields(writer.data)
        XCTAssertEqual(fields.varint(2), 2)
        let cmd0 = try XCTUnwrap(try fields.message(12)?.message(20))
        XCTAssertEqual(cmd0.bytes(1), Data("wifiprov".utf8))
        XCTAssertEqual(cmd0.bytes(2)?.count, 384)   // a length over 127 takes a two-byte varint
    }

    func testRefusesAFieldThatRunsPastTheEnd() {
        XCTAssertThrowsError(try ProtoFields(Data([0x0A, 0x05, 0x01])))
    }
}
