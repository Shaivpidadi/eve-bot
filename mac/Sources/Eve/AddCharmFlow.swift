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
    @Published var notice: String?
    @Published var shakes = 0                // bumped on a wrong code: the boxes shake

    let hub: HubClient
    private lazy var radio = CharmRadio()   // made when first used: Bluetooth permission is asked then
    private var session: SetupSession?
    private var identity: CharmIdentity?
    private var wrongCodes = 0               // the charm draws a new code after three
    private var work: Task<Void, Never>?   // what Cancel stops: a code being checked, a join, the pairing

    init(hub: HubClient) { self.hub = hub }

    /// For the snapshots: a step as it would look, without Bluetooth.
    init(hub: HubClient, showing step: Step, nearby: [NearbyCharm] = [], networks: [Network] = []) {
        self.hub = hub
        self.step = step
        self.nearby = nearby
        self.networks = networks
        ssid = networks.first?.ssid ?? ""
    }

    /// For the snapshots: digits already typed.
    func typed(_ digits: String) -> Self { code = digits; return self }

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
        notice = nil
        chosen = charm
        wrongCodes = 0
        name = Self.title(charm)
        step = .code
    }

    func submitCode() { run { await self.checkCode() } }
    func join() { run { await self.joinNetwork() } }

    private func run(_ job: @escaping () async -> Void) {
        guard !busy else { return }
        busy = true
        work = Task { await job(); self.busy = false }
    }

    /// The code proves this Mac is next to the charm; then it is told the hub and asked what it hears.
    private func checkCode() async {
        guard let chosen, code.count == 6 else { return }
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
            shakes += 1
            wrongCodes += 1
            guard wrongCodes >= 3 else {
                codeProblem = "That is not the code on the charm. After three tries it shows a new one."
                return
            }
            radio.disconnect()   // the charm has dropped this link and is drawing a new code
            session = nil
            nearby = []
            step = .finding
            notice = "Three wrong codes: the charm shows a new one in 30 s. Choose it again then."
            await find()
        } catch {
            // After a third wrong code the charm drops the link and shows a new code in 30 s, advertising again.
            guard !Task.isCancelled else { return }
            radio.disconnect()
            session = nil
            code = ""
            nearby = []
            codeProblem = nil
            step = .finding
            notice = "The charm is showing a new code. Choose it again when it appears."
            await find()
        }
    }

    private func joinNetwork() async {
        guard let session, let identity, !ssid.isEmpty else { return }
        let began = Date()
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
                case .paired(let paired, _):
                    // Paired is a record; ready is the charm checking in with the hub after this set-up began
                    // (each boot's check is noted; a few seconds allow for the hub's clock).
                    step = .working("Waiting for \(paired) to say hello to your hub…")
                    step = try await reached(identity, since: began.addingTimeInterval(-5))
                        ? .done(paired)
                        : .failed("\(paired) is paired but has not reached your hub. Is it on a network that can reach it?")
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
            if !Task.isCancelled { step = .failed("\(error)") }
        }
    }

    private func reached(_ charm: CharmIdentity, since: Date) async throws -> Bool {
        for _ in 0..<30 {
            if let found = try await hub.charms().first(where: { $0.deviceId.lowercased() == charm.deviceId.lowercased() }), let seen = found.connectedAt, seen >= since { return true }
            try await Task.sleep(for: .seconds(2))
        }
        return false
    }

    func cancel() {
        work?.cancel()
        radio.stopScan()
        radio.disconnect()
    }
}
