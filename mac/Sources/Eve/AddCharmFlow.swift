import EveSetupKit
import Foundation

/// Adding a charm, one step at a time: find it over Bluetooth, prove the code on its screen, give it
/// the hub's address and a network, then wait for it to reach the hub and pair it (decision 0006).
@MainActor
final class AddCharmFlow: ObservableObject {
    enum Step: Equatable {
        case finding, code, wifi
        case working(String)
        case done(String)
        case failed(String)
    }

    @Published var step = Step.finding
    @Published var nearby: [NearbyCharm] = []
    @Published var chosen: NearbyCharm?
    @Published var code = ""
    @Published var codeProblem: String?
    @Published var networks: [Network] = []
    @Published var ssid = ""
    @Published var password = ""
    @Published var name = "Charm"
    @Published var wifiProblem: String?
    @Published var busy = false

    let hub: HubClient
    private lazy var radio = CharmRadio()   // made when first used: Bluetooth permission is asked then
    private var session: SetupSession?
    private var identity: CharmIdentity?

    init(hub: HubClient) { self.hub = hub }

    /// For the snapshots: a step as it would look, without Bluetooth.
    init(hub: HubClient, showing step: Step, nearby: [NearbyCharm] = [], networks: [Network] = []) {
        self.hub = hub
        self.step = step
        self.nearby = nearby
        self.networks = networks
        ssid = networks.first?.ssid ?? ""
    }

    /// "PROV_eve_AABC" as the owner reads it: the last bytes of its address tell two charms apart.
    static func title(_ charm: NearbyCharm) -> String { "Charm " + charm.name.replacingOccurrences(of: "PROV_eve_", with: "") }

    var chosenNetwork: Network? { networks.first { $0.ssid == ssid } }

    func find() async {
        do {
            try await radio.scan { [weak self] charm in
                Task { @MainActor in
                    guard let self else { return }
                    self.nearby.removeAll { $0.id == charm.id }
                    self.nearby.append(charm)
                    self.nearby.sort { $0.rssi > $1.rssi }
                }
            }
        } catch {
            step = .failed("\(error)")
        }
    }

    func choose(_ charm: NearbyCharm) {
        radio.stopScan()
        chosen = charm
        name = Self.title(charm)
        step = .code
    }

    /// The code proves this Mac is next to the charm; then it is told the hub and asked what it hears.
    func submitCode() async {
        guard let chosen, code.count == 6 else { return }
        busy = true
        defer { busy = false }
        codeProblem = nil
        do {
            if session == nil { session = SetupSession(transport: try await radio.connect(chosen)) }
            try await session!.open(code: code)
            let charm = Charm(session: session!)
            identity = try await charm.setHub(ota: hub.link.otaURL())
            networks = try await charm.networks()
            ssid = networks.first(where: \.known)?.ssid ?? networks.first?.ssid ?? ""
            step = .wifi
        } catch SetupError.wrongCode {
            code = ""
            codeProblem = "That is not the code on the charm. After three tries it shows a new one."
        } catch {
            session = nil
            step = .failed("\(error)")
        }
    }

    func join() async {
        guard let session, let identity, !ssid.isEmpty else { return }
        let charm = Charm(session: session)
        wifiProblem = nil
        step = .working("Joining \(ssid)…")
        do {
            let known = chosenNetwork?.known == true && password.isEmpty
            switch try await charm.join(ssid: ssid, password: known ? nil : password) {
            case .joined:
                try await charm.finish()
                radio.disconnect()
                step = .working("Restarting onto \(ssid) and reaching your hub…")
                switch try await hub.pairWhenReady(identity, name: name.trimmingCharacters(in: .whitespaces).isEmpty ? "Charm" : name) {
                case .paired(let paired, _): step = .done(paired)
                case .waiting: step = .failed("The charm joined \(ssid) but has not reached your hub. Is the hub on a network the charm can reach?")
                case .otherWorkspace: step = .failed("This charm belongs to another workspace. Remove it there first.")
                }
            case .failed(let reason):
                wifiProblem = reason == "wrong password" ? "Wrong password for \(ssid)." : "Could not join \(ssid): \(reason)."
                step = .wifi
            case .idle, .connecting:
                wifiProblem = "\(ssid) did not answer in time."
                step = .wifi
            }
        } catch {
            step = .failed("\(error)")
        }
    }

    func cancel() {
        radio.stopScan()
        radio.disconnect()
    }
}
