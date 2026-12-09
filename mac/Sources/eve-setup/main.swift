import EveSetupKit
import Foundation

// eve-setup --serial <port> --code <six digits> [hub <ota url>] [scan] [wifi <ssid> [--password-stdin]] [done]:
// the set-up the Mac app does, over the charm's USB console, to test the protocol on a real board.
// The app itself uses Bluetooth. A password is read from stdin, never from the command line.
let args = CommandLine.arguments
func value(_ flag: String) -> String? { args.firstIndex(of: flag).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }
guard let port = value("--serial"), let code = value("--code") else {
    FileHandle.standardError.write(Data("usage: eve-setup --serial <port> --code <code> [hub <url>] [scan] [wifi <ssid> [--password-stdin]] [done]\n".utf8))
    exit(64)
}
do {
    let serial = try SerialTransport(path: port)
    if args.contains("--verbose") { serial.echo = { FileHandle.standardError.write(Data("  | \($0)\n".utf8)) } }
    let session = SetupSession(transport: serial)
    try await session.open(code: code)
    print("session open")
    let charm = Charm(session: session)
    if let ota = value("hub") { print("hub stored; charm", try await charm.setHub(ota: ota)) }
    if args.contains("scan") {
        for network in try await charm.networks() { print(String(format: "%4d dBm  %@%@%@", network.rssi, network.ssid, network.secure ? "" : "  (open)", network.known ? "  (known)" : "")) }
    }
    if let ssid = value("wifi") {
        let password = args.contains("--password-stdin") ? readLine(strippingNewline: true) : nil
        print("joining:", try await charm.join(ssid: ssid, password: password))
    }
    if args.contains("done") { try await charm.finish(); print("restarting onto its network") }
} catch {
    print("failed: \(error)")
    exit(1)
}
