import AppKit
import EveSetupKit
import SwiftUI

/// `eve --snapshot <dir> [light|dark]`: each screen drawn off-screen to a PNG, with made-up charms and networks,
/// to look at the app without Bluetooth, a hub, or a window on the screen.
@MainActor
enum Snapshots {
    static func write(to directory: String, appearance: NSAppearance.Name? = nil) {
        NSApplication.shared.appearance = appearance.flatMap(NSAppearance.init(named:))
        let hub = HubClient(link: HubLink(url: URL(string: "http://localhost:3000")!, clientId: "default.cli_preview"), secret: "")
        let now = Date()
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let charms = [HubCharm(id: "1", name: "Desk charm", deviceId: "44:bd:8d:79:aa:bc", connectedAt: now, battery: 84, charging: true), HubCharm(id: "2", name: "Kitchen", deviceId: "44:bd:8d:10:22:01", connectedAt: now.addingTimeInterval(-3600 * 5), battery: 17)]
        let companion = CompanionSnapshot(
            state: .connected,
            status: CompanionStatus(
                hub: "https://eve.example.app",
                name: "MacBook",
                at: iso.string(from: now),
                connected: true,
                recent: [
                    CompanionCall(at: iso.string(from: now.addingTimeInterval(-90)), tool: "run", what: "git status", ok: true, bucket: "safe"),
                    CompanionCall(at: iso.string(from: now.addingTimeInterval(-600)), tool: "write", what: "/Users/me/notes.md", ok: true, bucket: "confirm"),
                ]
            )
        )
        let nearby = [NearbyCharm(id: UUID(), name: "PROV_eve_AABC", rssi: -48), NearbyCharm(id: UUID(), name: "PROV_eve_10F2", rssi: -73)]
        let networks = [Network(ssid: "Home", rssi: -52, secure: true, known: true), Network(ssid: "Home-5G", rssi: -60, secure: true, known: false), Network(ssid: "Cafe guest", rssi: -78, secure: false, known: false)]
        let screens: [(String, AnyView)] = [
            ("menu-panel", AnyView(MenuPanelView().environmentObject(AppModel().showing(charms, hub: hub, companion: companion)))),
            ("connect", AnyView(ConnectView().environmentObject(AppModel()).frame(width: 560, height: 620))),
            ("home", AnyView(HomeView().environmentObject(AppModel().showing(charms)).frame(width: 560, height: 620))),
            ("home-empty", AnyView(HomeView().environmentObject(AppModel().showing([])).frame(width: 560, height: 620))),
            ("add-find", AnyView(AddCharmView(flow: AddCharmFlow(hub: hub, showing: .finding, nearby: nearby)) {})),
            ("add-find-wait", AnyView(AddCharmView(flow: AddCharmFlow(hub: hub, showing: .finding, nearby: nearby).waiting(27)) {})),
            ("charm-menu", AnyView(CharmMenu(charm: charms[0], close: {}, onForget: {}).environmentObject(AppModel().showing(charms, hub: hub)).background(Theme.card))),
            ("add-code", AnyView(AddCharmView(flow: AddCharmFlow(hub: hub, showing: .code).typed("4030")) {})),
            ("add-wifi", AnyView(AddCharmView(flow: AddCharmFlow(hub: hub, showing: .wifi, networks: networks)) {})),
            ("add-wifi-none", AnyView(AddCharmView(flow: AddCharmFlow(hub: hub, showing: .wifi)) {})),
            ("add-name", AnyView(AddCharmView(flow: AddCharmFlow(hub: hub, showing: .name, networks: networks)) {})),
            ("add-failed", AnyView(AddCharmView(flow: AddCharmFlow(hub: hub, showing: AddCharmFlow.explain(SetupError.broken("the charm stopped answering")))) {})),
            ("add-working", AnyView(AddCharmView(flow: AddCharmFlow(hub: hub, showing: .working("Restarting onto Home and reaching your hub…", stage: 1), networks: networks)) {})),
            ("companion", AnyView(HStack(spacing: 0) { ForEach([Companion.Mood.idle, .searching, .working, .happy, .sad], id: \.self) { Companion(mood: $0, size: 64) } }.padding(20).background(Theme.canvas))),
            ("add-done", AnyView(AddCharmView(flow: AddCharmFlow(hub: hub, showing: .done("Charm AABC"))) {})),
        ]
        for (name, view) in screens {
            // The canvas the window shows, which caching the view alone leaves out.
            let host = NSHostingView(rootView: view.environment(\.snapshotting, true).background(Theme.canvas))
            host.frame = CGRect(origin: .zero, size: host.fittingSize)
            let window = NSWindow(contentRect: host.frame, styleMask: [.titled], backing: .buffered, defer: false)
            window.contentView = host
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.3))
            guard let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { continue }
            host.cacheDisplay(in: host.bounds, to: bitmap)
            try? bitmap.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: directory).appending(path: "\(name).png"))
        }
    }
}

private struct SnapshottingKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
    /// True while drawn for a snapshot: nothing starts Bluetooth or asks the hub.
    var snapshotting: Bool {
        get { self[SnapshottingKey.self] }
        set { self[SnapshottingKey.self] = newValue }
    }
}
