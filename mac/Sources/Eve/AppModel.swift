import EveSetupKit
import Foundation

/// The app's shared state: the linked hub (secret in Keychain), its charms, and the local Mac companion.
@MainActor
final class AppModel: ObservableObject {
    @Published private(set) var hub: HubClient?
    @Published private(set) var charms: [HubCharm] = []
    @Published var problem: String?
    @Published var wantAddCharm = false
    @Published private(set) var companion = CompanionSnapshot(state: .notInstalled, status: nil)
    @Published private(set) var allowlistExists = false

    /// The snapshots' stand-in: charms and companion state shown without a hub or launchctl.
    var preview = false
    /// Tracks whether the user explicitly asked to open the home window from the menu bar.
    var windowRequested = false
    /// Ensures first-launch window handling runs once.
    var didCheckInitialWindow = false

    private let defaults = UserDefaults.standard
    private var backgroundTask: Task<Void, Never>?

    init() {
        if let data = defaults.data(forKey: "hub"), let link = try? JSONDecoder().decode(HubLink.self, from: data), let secret = HubKeychain.secret(for: link.clientId) {
            hub = HubClient(link: link, secret: secret)
        }
    }

    /// Starts periodic background refresh so the menu bar icon and charm list stay current.
    func startBackgroundRefresh() {
        guard backgroundTask == nil, !preview else { return }
        backgroundTask = Task { [weak self] in
            while let self, !Task.isCancelled {
                await self.refreshCompanion()
                await self.refresh()
                try? await Task.sleep(for: .seconds(20))
            }
        }
    }

    /// Template SF Symbol for the menu bar status item: normal face, problem, or paused.
    var menuBarSymbol: String {
        if problem != nil || companion.state == .refusing || companion.state == .offline {
            return "exclamationmark.circle"
        }
        if companion.state == .paused {
            return "pause.circle"
        }
        return "face.smiling"
    }

    var menuBarAccessibilityLabel: String {
        if problem != nil || companion.state == .refusing || companion.state == .offline { return "eve — problem" }
        if companion.state == .paused { return "eve — paused" }
        return "eve"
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
        problem = nil
    }

    func showing(_ charms: [HubCharm], hub: HubClient? = nil, companion: CompanionSnapshot? = nil, allowlistExists: Bool = false) -> AppModel {
        preview = true
        self.charms = charms
        self.hub = hub
        if let companion { self.companion = companion }
        self.allowlistExists = allowlistExists
        return self
    }

    func refresh() async {
        guard !preview, let hub else { return }
        do { charms = try await hub.charms(); problem = nil } catch { problem = "\(error)" }
    }

    func refreshCompanion() async {
        guard !preview else { return }
        let result = await CompanionControl.read()
        companion = result.snapshot
        allowlistExists = result.allowlistExists
    }

    func pauseCompanion() async {
        guard !preview else { return }
        await CompanionControl.pause()
        await refreshCompanion()
    }

    func resumeCompanion() async {
        guard !preview else { return }
        await CompanionControl.resume()
        await refreshCompanion()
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
