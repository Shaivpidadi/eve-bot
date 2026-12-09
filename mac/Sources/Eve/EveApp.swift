import AppKit
import EveSetupKit
import SwiftUI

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
        WindowGroup("eve") {
            ContentView()
                .environmentObject(model)
                .frame(minWidth: 520, idealWidth: 560, minHeight: 560, idealHeight: 620)
                .onAppear { NSApplication.shared.activate(ignoringOtherApps: true) }
        }
        .windowResizability(.contentSize)
    }
}

struct ContentView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        if model.hub == nil && !model.preview { ConnectView() } else { HomeView() }
    }
}

/// The first run: the console's code for this Mac, which says where the hub is and lets it pair charms.
struct ConnectView: View {
    @EnvironmentObject var model: AppModel
    @State private var code = ""
    @State private var busy = false

    var body: some View {
        VStack(spacing: 22) {
            Spacer()
            Image(systemName: "sparkles").font(.system(size: 46, weight: .light)).foregroundStyle(.tint)
            VStack(spacing: 8) {
                Text("Connect eve to your hub").font(.title.weight(.semibold))
                Text("In eve's console, open **API clients** and choose **Connect the Mac app**. Paste the code it gives you here.")
                    .multilineTextAlignment(.center).foregroundStyle(.secondary).frame(maxWidth: 380)
            }
            SecureField("eve-hub:…", text: $code)
                .textFieldStyle(.roundedBorder).font(.body.monospaced()).frame(maxWidth: 380)
                .onSubmit(connect)
            if let problem = model.problem { Text(problem).foregroundStyle(.red).font(.callout).multilineTextAlignment(.center).frame(maxWidth: 380) }
            Button(action: connect) {
                if busy { ProgressView().controlSize(.small).frame(width: 90) } else { Text("Connect").frame(width: 90) }
            }
            .buttonStyle(.borderedProminent).controlSize(.large).disabled(code.isEmpty || busy)
            Spacer()
        }
        .padding(32)
    }

    func connect() {
        busy = true
        Task { await model.connect(code: code); busy = false }
    }
}

/// The hub this Mac pairs charms with, its charms, and adding one.
struct HomeView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.snapshotting) private var snapshotting
    @State private var adding = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Charms").font(.largeTitle.weight(.semibold))
                    Text(model.hub?.link.url.host ?? "").font(.callout).foregroundStyle(.secondary)
                }
                Spacer()
                Menu {
                    Button("Disconnect from this hub", role: .destructive) { model.disconnect() }
                } label: { Image(systemName: "ellipsis.circle") }
                .menuStyle(.borderlessButton).fixedSize()
            }
            .padding([.horizontal, .top], 28).padding(.bottom, 16)

            if model.charms.isEmpty {
                VStack(spacing: 10) {
                    Spacer()
                    Image(systemName: "circle.dashed").font(.system(size: 40, weight: .ultraLight)).foregroundStyle(.tertiary)
                    Text("No charms yet").font(.headline)
                    Text("Add one and it talks to this hub.").foregroundStyle(.secondary)
                    Spacer()
                }
                .frame(maxWidth: .infinity)
            } else {
                List(model.charms) { charm in CharmRow(charm: charm) }
                    .listStyle(.inset(alternatesRowBackgrounds: false))
            }
            if let problem = model.problem { Text(problem).font(.callout).foregroundStyle(.red).padding(.horizontal, 28) }
            HStack {
                Spacer()
                Button { adding = true } label: { Label("Add a charm", systemImage: "plus") }
                    .buttonStyle(.borderedProminent).controlSize(.large)
            }
            .padding(24)
        }
        .sheet(isPresented: $adding) {
            if let hub = model.hub { AddCharmView(flow: AddCharmFlow(hub: hub)) { adding = false; Task { await model.refresh() } } }
        }
        .task {
            while !Task.isCancelled && !snapshotting {
                await model.refresh()
                try? await Task.sleep(for: .seconds(20))
            }
        }
    }
}

struct CharmRow: View {
    let charm: HubCharm

    /// The hub notes a connection at most once a minute: within three, it is there.
    var online: Bool { charm.connectedAt.map { Date().timeIntervalSince($0) < 180 } ?? false }

    var body: some View {
        HStack(spacing: 14) {
            Circle().fill(online ? Color.green : Color.secondary.opacity(0.35)).frame(width: 9, height: 9)
            VStack(alignment: .leading, spacing: 2) {
                Text(charm.name).font(.headline)
                Text(status).font(.callout).foregroundStyle(.secondary)
            }
            Spacer()
            Text(charm.deviceId).font(.caption.monospaced()).foregroundStyle(.tertiary)
        }
        .padding(.vertical, 6)
    }

    var status: String {
        if online { return "Online" }
        guard let seen = charm.connectedAt else { return "Not connected yet" }
        return "Last seen " + RelativeDateTimeFormatter().localizedString(for: seen, relativeTo: Date())
    }
}
