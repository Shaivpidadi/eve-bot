import EveSetupKit
import Foundation

// eve-setup --serial <port> --code <six digits> <hub ota url>: the set-up the Mac app does, over the
// charm's USB console. For testing the protocol on a real board; the app itself uses Bluetooth.
let args = CommandLine.arguments
func value(_ flag: String) -> String? { args.firstIndex(of: flag).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }
guard let port = value("--serial"), let code = value("--code") else {
    FileHandle.standardError.write(Data("usage: eve-setup --serial <port> --code <code> [hub <ota url>]\n".utf8))
    exit(64)
}
do {
    let serial = try SerialTransport(path: port)
    if args.contains("--verbose") { serial.echo = { FileHandle.standardError.write(Data("  | \($0)\n".utf8)) } }
    let session = SetupSession(transport: serial)
    try await session.open(code: code)
    print("session open")
    if let at = args.firstIndex(of: "hub"), at + 1 < args.count {
        print(try await session.call("eve-hub", json: ["v": 1, "ota": args[at + 1]]))
    }
} catch {
    print("failed: \(error)")
    exit(1)
}
