import EveSetupKit
import Foundation

/// The app's own state: which hub it is connected to (the secret in the Keychain) and its charms.
@MainActor
final class AppModel: ObservableObject {
    @Published private(set) var hub: HubClient?
    @Published private(set) var charms: [HubCharm] = []
    @Published var problem: String?
    /// The snapshots' stand-in: charms shown without a hub.
    var preview = false

    private let defaults = UserDefaults.standard

    init() {
        if let data = defaults.data(forKey: "hub"), let link = try? JSONDecoder().decode(HubLink.self, from: data), let secret = HubKeychain.secret(for: link.clientId) {
            hub = HubClient(link: link, secret: secret)
        }
    }

    /// From the code the console gives this Mac: checked against the hub before it is kept.
    func connect(code: String) async {
        guard let (link, secret) = HubLink.parse(code) else { problem = "That is not a code from eve's console."; return }
        let client = HubClient(link: link, secret: secret)
        do {
            charms = try await client.charms()
            try HubKeychain.save(secret, for: link.clientId)
            defaults.set(try JSONEncoder().encode(link), forKey: "hub")
            hub = client
            problem = nil
        } catch {
            problem = "\(error)"
        }
    }

    func disconnect() {
        if let hub { HubKeychain.delete(for: hub.link.clientId) }
        defaults.removeObject(forKey: "hub")
        hub = nil
        charms = []
    }

    func showing(_ charms: [HubCharm], hub: HubClient? = nil) -> AppModel { preview = true; self.charms = charms; self.hub = hub; return self }

    func refresh() async {
        guard let hub else { return }
        do { charms = try await hub.charms(); problem = nil } catch { problem = "\(error)" }
    }

    func rename(_ charm: HubCharm, to name: String) async -> String? {
        guard let hub else { return "Not connected to a hub." }
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return "Give the charm a name." }
        do { try await hub.rename(charm.id, to: clean); await refresh(); return nil } catch { return "\(error)" }
    }

    func forget(_ charm: HubCharm) async {
        guard let hub else { return }
        do { try await hub.forget(charm.id); await refresh() } catch { problem = "\(error)" }
    }
}
