import AppKit
import EveSetupKit
import SwiftUI

enum EveWindow {
    static let home = "home"
}

@main
struct EveApp: App {
    @StateObject private var model = AppModel()

    init() {
        if let at = CommandLine.arguments.firstIndex(of: "--snapshot"), at + 1 < CommandLine.arguments.count {
            let rest = CommandLine.arguments.dropFirst(at + 2)
            Snapshots.write(to: CommandLine.arguments[at + 1], appearance: rest.contains("dark") ? .darkAqua : rest.contains("light") ? .aqua : nil)
            exit(0)
        }
    }

    var body: some Scene {
        MenuBarExtra {
            MenuPanelView()
                .environmentObject(model)
        } label: {
            MenuBarIconView(model: model)
        }
        .menuBarExtraStyle(.window)

        WindowGroup("eve", id: EveWindow.home) {
            ContentView()
                .environmentObject(model)
                .frame(minWidth: 520, idealWidth: 560, minHeight: AddCharmView.size.height, idealHeight: AddCharmView.size.height + 40)   // tall enough to hold the set-up sheet
                .background(InitialWindowGate(model: model))
                .preferredColorScheme(.dark)
        }
        .windowResizability(.contentSize)
    }
}

/// Template status-bar icon reflecting hub & companion health; starts background refresh and
/// opens the link window on first launch when no hub is linked yet.
private struct MenuBarIconView: View {
    @ObservedObject var model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Image(systemName: model.menuBarSymbol)
            .symbolRenderingMode(.monochrome)
            .accessibilityLabel(model.menuBarAccessibilityLabel)
            .onAppear {
                model.startBackgroundRefresh()
                if model.hub == nil && !model.preview && !model.didCheckInitialWindow {
                    model.didCheckInitialWindow = true
                    openWindow(id: EveWindow.home)
                    NSApplication.shared.activate(ignoringOtherApps: true)
                }
            }
    }
}

/// Keeps normal launches quiet in the menu bar when a hub is already linked (on macOS 13,
/// WindowGroup auto-opens on launch), while bringing the window forward once when unlinked or requested.
private struct InitialWindowGate: NSViewRepresentable {
    let model: AppModel

    final class Coordinator {
        var handled = false
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        guard !context.coordinator.handled else { return }
        DispatchQueue.main.async {
            guard !context.coordinator.handled, let window = view.window else { return }
            context.coordinator.handled = true
            model.startBackgroundRefresh()
            if !model.preview && !model.didCheckInitialWindow {
                model.didCheckInitialWindow = true
                if model.hub != nil && !model.windowRequested {
                    window.close()
                    return
                }
            }
            NSApplication.shared.activate(ignoringOtherApps: true)
        }
    }
}

struct ContentView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        if model.hub == nil && !model.preview { ConnectView() } else { HomeView() }
    }
}

/// The first run: a hello, and the console's code for this Mac, which says where the hub is and lets it pair charms.
struct ConnectView: View {
    @EnvironmentObject var model: AppModel
    @State private var code = ""
    @State private var busy = false
    @FocusState private var pasting: Bool

    var body: some View {
        VStack(spacing: 20) {
            Spacer()
            Companion(mood: busy ? .working : model.problem != nil ? .sad : .idle, size: 86)
            VStack(spacing: 8) {
                Text("Hi, I'm eve").font(Theme.title(30))
                Text("Let's link this Mac to your hub, so it can set up charms.").foregroundStyle(Theme.dim).multilineTextAlignment(.center)
            }
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(Self.steps.enumerated()), id: \.offset) { i, step in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Image(systemName: "\(i + 1).circle.fill").foregroundStyle(Theme.accent)
                        Text(LocalizedStringKey(step))   // its **bold**
                    }
                }
            }
            .font(.callout).frame(maxWidth: .infinity, alignment: .leading).card().frame(maxWidth: 380)
            SecureField("eve-hub:…", text: $code)
                .textFieldStyle(.plain).font(.body.monospaced()).padding(12).card(padding: 0).frame(maxWidth: 380)
                .onSubmit(connect)
                .focused($pasting).onAppear { pasting = true }   // ready for ⌘V
            if let problem = model.problem {
                Text(problem).foregroundStyle(Theme.problem).font(.callout).multilineTextAlignment(.center).frame(maxWidth: 380)
            }
            Button(action: connect) {
                if busy { ProgressView().controlSize(.small).frame(width: 90) } else { Text("Link my hub").frame(minWidth: 90) }
            }
            .buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction).disabled(code.isEmpty || busy)
            Spacer()
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.canvas)
    }

    static let steps = ["Open your hub's console (/bot) and go to Settings.", "Under API clients, choose **Connect the Mac app**.", "Paste the code it shows below."]

    func connect() {
        busy = true
        Task { await model.connect(code: code); busy = false }
    }
}

/// The hub this Mac pairs charms with, its charms, and adding one. eve's face and a status pill
/// on top say how things are at a glance; the hub's address and charm IDs are a click away.
struct HomeView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.snapshotting) private var snapshotting
    @State private var adding = false
    @State private var details = false

    var awake: Int { model.charms.filter(\.online).count }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Menu {
                    Button("Disconnect from this hub", role: .destructive) { model.disconnect() }
                } label: { Image(systemName: "ellipsis.circle") }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().accessibilityLabel("Hub options")
            }
            .padding([.horizontal, .top], 18)
            Companion(mood: model.problem != nil ? .sad : .idle, size: 78)
            Button { details.toggle() } label: {
                HStack(spacing: 7) {
                    Circle().fill(model.problem != nil ? Theme.problem : awake > 0 || model.charms.isEmpty ? Theme.ok : Theme.dim).frame(width: 8, height: 8)
                    Text(status).font(.system(size: 13, weight: .medium, design: .rounded))
                    Image(systemName: model.problem != nil ? "info.circle" : "chevron.down").font(.system(size: 9, weight: .bold)).foregroundStyle(Theme.dim)
                }
                .padding(.horizontal, 14).padding(.vertical, 7)
                .background(Theme.card, in: Capsule())
                .overlay(Capsule().stroke(Theme.edge.opacity(0.06), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .popover(isPresented: $details, arrowEdge: .bottom) { hubDetails }
            .padding(.bottom, 18)

            if model.charms.isEmpty {
                VStack(spacing: 8) {
                    Text("No charms yet").font(Theme.title(20))
                    Text("Add one, and it talks to your hub.").foregroundStyle(Theme.dim)
                }
                .frame(maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(spacing: 10) { ForEach(model.charms) { charm in CharmRow(charm: charm) } }
                        .padding(.horizontal, 24).padding(.vertical, 6)
                }
            }
            Button { adding = true } label: { Label("Add a charm", systemImage: "plus") }
                .buttonStyle(PillButtonStyle()).padding(22)
        }
        .background(Theme.canvas)
        .sheet(isPresented: $adding) {
            if let hub = model.hub { AddCharmView(flow: AddCharmFlow(hub: hub)) { adding = false; Task { await model.refresh() } } }
        }
        .onAppear {
            if model.wantAddCharm {
                model.wantAddCharm = false
                adding = true
            }
        }
        .onChange(of: model.wantAddCharm) { want in
            if want {
                model.wantAddCharm = false
                adding = true
            }
        }
        .task {
            while !Task.isCancelled && !snapshotting {
                await model.refresh()
                try? await Task.sleep(for: .seconds(20))
            }
        }
    }

    var status: String {
        if model.problem != nil { return "Can't reach your hub" }
        switch (model.charms.count, awake) {
        case (0, _): return "Connected to your hub"
        case (_, 0): return model.charms.count == 1 ? "Your charm is asleep" : "Your charms are asleep"
        case (_, let n): return n == 1 ? "1 charm awake" : "\(n) charms awake"
        }
    }

    /// The detail behind the pill: where the hub is, and what went wrong, in full.
    var hubDetails: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Hub").font(.headline)
            Text(model.hub?.link.url.absoluteString ?? "Not connected").font(.callout.monospaced()).textSelection(.enabled)
            if let problem = model.problem {
                Text(problem).font(.callout).foregroundStyle(Theme.problem).textSelection(.enabled)
                Button("Try again") { Task { await model.refresh() } }.buttonStyle(PillButtonStyle(prominent: false))
            }
        }
        .padding(16).frame(width: 300, alignment: .leading)
    }
}

extension HubCharm {
    /// The hub notes a connection at most once a minute: within three, it is there.
    var online: Bool { connectedAt.map { Date().timeIntervalSince($0) < 180 } ?? false }
}

/// A charm as a card: its name and whether it is awake; its board ID on hover, for support.
struct CharmRow: View {
    @EnvironmentObject var model: AppModel
    let charm: HubCharm
    @State private var open = false
    @State private var confirming = false

    var body: some View {
        Button { open = true } label: { card }.buttonStyle(.plain)
            .popover(isPresented: $open, arrowEdge: .bottom) { CharmMenu(charm: charm, close: { open = false }, onForget: { confirming = true }) }
            .alert("Forget \(charm.name)?", isPresented: $confirming) {
                Button("Forget", role: .destructive) { Task { await model.forget(charm) } }
                Button("Cancel", role: .cancel) {}
            } message: { Text("It will stop talking to your hub and need setting up again.") }
    }

    private var card: some View {
        HStack(spacing: 14) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous).fill(charm.online ? Theme.accentSoft : Theme.edge.opacity(0.05)).frame(width: 40, height: 40)
                Image(systemName: "circle.circle.fill").font(.system(size: 18)).foregroundStyle(charm.online ? Theme.accent : Theme.dim)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(charm.name).font(.system(size: 15, weight: .semibold, design: .rounded))
                HStack(spacing: 6) {
                    Circle().fill(charm.online ? Theme.ok : Theme.dim.opacity(0.5)).frame(width: 7, height: 7)
                    Text(status).font(.callout).foregroundStyle(Theme.dim)
                }
            }
            Spacer()
            if let level = charm.battery {
                Label("\(level)%", systemImage: charm.charging ? "battery.100.bolt" : level <= 20 ? "battery.25" : level <= 60 ? "battery.50" : "battery.100")
                    .font(.callout.monospacedDigit()).foregroundStyle(level <= 20 && !charm.charging ? Theme.warn : Theme.dim)
                    .help(charm.charging ? "Charging, as it last said" : "Battery, as it last said")
            }
        }
        .card(padding: 14).contentShape(Rectangle())
        .help("Board \(charm.deviceId)")
    }

    var status: String {
        if charm.online { return "Awake" }
        guard let seen = charm.connectedAt else { return "Hasn't checked in yet" }
        return "Last seen " + RelativeDateTimeFormatter().localizedString(for: seen, relativeTo: Date())
    }
}

/// Actions for one charm: rename it, jump to Voice or Devices in the console, or forget it.
struct CharmMenu: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openURL) private var openURL
    let charm: HubCharm
    let close: () -> Void
    let onForget: () -> Void
    @State private var name: String
    @State private var busy = false
    @State private var problem: String?

    init(charm: HubCharm, close: @escaping () -> Void, onForget: @escaping () -> Void) {
        self.charm = charm; self.close = close; self.onForget = onForget; _name = State(initialValue: charm.name)
    }

    var changed: Bool { let c = name.trimmingCharacters(in: .whitespacesAndNewlines); return !c.isEmpty && c != charm.name }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Name").font(.caption.weight(.semibold)).foregroundStyle(Theme.dim)
            HStack(spacing: 8) {
                TextField("Charm", text: $name).textFieldStyle(.plain).padding(9)
                    .background(Theme.canvas, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.edge.opacity(0.08), lineWidth: 1))
                    .onSubmit(save)
                Button("Save", action: save).buttonStyle(PillButtonStyle(prominent: false)).disabled(!changed || busy)
            }
            if let problem { Text(problem).font(.caption).foregroundStyle(Theme.problem) }
            Divider()
            if let hub = model.hub {
                row("Voice", "waveform") { close(); openURL(hub.link.consoleURL(area: "Voice")) }
                row("Open in console", "arrow.up.right.square") { close(); openURL(hub.link.consoleURL(area: "Devices")) }
            }
            row("Forget charm", "trash", Theme.problem) { close(); onForget() }
        }
        .padding(14).frame(width: 280, alignment: .leading)
    }

    private func row(_ title: String, _ icon: String, _ tint: Color = .primary, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { Label(title, systemImage: icon).foregroundStyle(tint).frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 3).contentShape(Rectangle()) }.buttonStyle(.plain)
    }

    private func save() {
        guard changed, !busy else { return }
        busy = true; problem = nil
        Task { problem = await model.rename(charm, to: name); busy = false; if problem == nil { close() } }
    }
}
