import EveSetupKit
import Foundation

// eve-setup --serial <port> --code <six digits> [hub <ota url> | --hub-code-file <file>] [scan] [wifi <ssid> [--password-stdin]] [done]:
// the set-up the Mac app does, over the charm's USB console, to test the protocol on a real board.
// The app itself uses Bluetooth. A password is read from stdin, never from the command line.
let args = CommandLine.arguments
func value(_ flag: String) -> String? { args.firstIndex(of: flag).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }
// eve-setup --hub-code-file <file> charms: the hub's charms and when each last reached it.
if args.contains("charms"), let file = value("--hub-code-file"), let (link, secret) = HubLink.parse((try? String(contentsOfFile: file, encoding: .utf8)) ?? "") {
    for charm in try await HubClient(link: link, secret: secret).charms() { print(charm.name, charm.deviceId, charm.connectedAt.map { "reached the hub \($0)" } ?? "never connected") }
    exit(0)
}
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
    // The console's code for this Mac (in a file, so the secret is on no command line): the hub's address for the charm, then pairing.
    let hub = try value("--hub-code-file").map { file -> HubClient in
        guard let (link, secret) = HubLink.parse(try String(contentsOfFile: file, encoding: .utf8)) else { throw SetupError.broken("not an eve-hub code") }
        return HubClient(link: link, secret: secret)
    }
    var identity: CharmIdentity?
    var fromHub: String?
    if value("hub") == nil, let hub { fromHub = await hub.charmOTA() }
    if let ota = value("hub") ?? fromHub {
        identity = try await charm.setHub(ota: ota)
        print("hub stored (\(ota)); charm", identity!)
    }
    if args.contains("scan") {
        for network in try await charm.networks() { print(String(format: "%4d dBm  %@%@%@", network.rssi, network.ssid, network.secure ? "" : "  (open)", network.known ? "  (known)" : "")) }
    }
    if let ssid = value("wifi") {
        let password = args.contains("--password-stdin") ? readLine(strippingNewline: true) : nil
        print("joining:", try await charm.join(ssid: ssid, password: password))
    }
    if args.contains("done") { try await charm.finish(); print("restarting onto its network") }
    if let hub, let identity {
        print("pairing:", try await hub.pairWhenReady(identity, name: value("--name") ?? "Charm"))
    }
} catch {
    print("failed: \(error)")
    exit(1)
}
