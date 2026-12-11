import AppKit
import EveSetupKit
import SwiftUI

/// The menu bar panel: hub status, charms, quick actions, and everything the Mac companion
/// status item previously showed. Always dark (true black canvas, no bright full fills).
struct MenuPanelView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openURL) private var openURL
    @Environment(\.snapshotting) private var snapshotting
    @State var copiedCommand = false

    private var shownCharms: ArraySlice<HubCharm> { model.charms.prefix(4) }
    private var hiddenCharmCount: Int { max(0, model.charms.count - 4) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            hubHeader
            if model.hub != nil || model.preview {
                charmsSection
            }
            hairline
            thisMacSection
            hairline
            menuRow("Quit eve", icon: "power") {
                NSApplication.shared.terminate(nil)
            }
        }
        .padding(14)
        .frame(width: 320, alignment: .leading)
        .background(Color.black)
        .preferredColorScheme(.dark)
        .task {
            guard !snapshotting else { return }
            async let charmsOnce: Void = model.refresh()
            await model.refreshCompanion()
            _ = await charmsOnce
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                if Task.isCancelled { break }
                await model.refreshCompanion()
            }
        }
    }

    private var hubHeader: some View {
        HStack(spacing: 10) {
            Circle().fill(hubDotColor).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(hubTitle).font(.system(size: 13, weight: .semibold, design: .rounded)).foregroundStyle(.white)
                if let host = model.hub?.link.url.host {
                    Text(host).font(.caption).foregroundStyle(Theme.dim).lineLimit(1)
                }
            }
            Spacer()
            if model.hub == nil && !model.preview {
                Button("Link a hub…") { openHome(addCharm: false) }
                    .buttonStyle(MenuActionStyle(accent: true))
            }
        }
        .padding(10)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.edge.opacity(0.06), lineWidth: 1))
    }

    private var hubTitle: String {
        if model.hub == nil && !model.preview { return "Not linked yet" }
        return model.problem != nil ? "Can't reach your hub" : "Connected to your hub"
    }

    private var hubDotColor: Color {
        if model.hub == nil && !model.preview { return Theme.dim }
        return model.problem != nil ? Theme.problem : Theme.ok
    }

    private var charmsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !shownCharms.isEmpty {
                VStack(spacing: 4) {
                    ForEach(shownCharms) { charm in
                        Button { openHome(addCharm: false) } label: {
                            HStack(spacing: 10) {
                                Circle().fill(charm.online ? Theme.ok : Theme.dim.opacity(0.5)).frame(width: 7, height: 7)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(charm.name).font(.system(size: 13, weight: .medium, design: .rounded)).foregroundStyle(.white).lineLimit(1)
                                    Text(charmStatus(charm)).font(.caption2).foregroundStyle(Theme.dim).lineLimit(1)
                                }
                                Spacer()
                                if let level = charm.battery {
                                    Label("\(level)%", systemImage: batterySymbol(level: level, charging: charm.charging))
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(level <= 20 && !charm.charging ? Theme.warn : Theme.dim)
                                }
                            }
                            .padding(.horizontal, 10).padding(.vertical, 7)
                            .background(Theme.card, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.edge.opacity(0.05), lineWidth: 1))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    if hiddenCharmCount > 0 {
                        Button { openHome(addCharm: false) } label: {
                            Text("and \(hiddenCharmCount) more")
                                .font(.caption).foregroundStyle(Theme.dim)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 10).padding(.vertical, 3)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            menuRow("Add a charm…", icon: "plus.circle", tint: Theme.accent) {
                openHome(addCharm: true)
            }
            if let hub = model.hub {
                menuRow("Open the console", icon: "arrow.up.right.square") {
                    openURL(hub.link.consoleURL())
                }
            }
        }
    }

    var hairline: some View {
        Rectangle().fill(Theme.edge.opacity(0.08)).frame(height: 1)
    }

    func menuRow(_ title: String, icon: String, tint: Color = .white, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon).font(.system(size: 12)).foregroundStyle(tint).frame(width: 16)
                Text(title).font(.system(size: 13, weight: .medium)).foregroundStyle(tint)
                Spacer()
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func openHome(addCharm: Bool) {
        model.windowRequested = true
        if addCharm { model.wantAddCharm = true }
        openWindow(id: EveWindow.home)
        NSApplication.shared.activate(ignoringOtherApps: true)
    }

    private func charmStatus(_ charm: HubCharm) -> String {
        if charm.online { return "Awake" }
        guard let seen = charm.connectedAt else { return "Hasn't checked in yet" }
        return "Last seen " + RelativeDateTimeFormatter().localizedString(for: seen, relativeTo: Date())
    }

    private func batterySymbol(level: Int, charging: Bool) -> String {
        charging ? "battery.100.bolt" : level <= 20 ? "battery.25" : level <= 60 ? "battery.50" : "battery.100"
    }

}

struct MenuActionStyle: ButtonStyle {
    var accent = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12, weight: .semibold, design: .rounded))
            .padding(.horizontal, 10).padding(.vertical, 5)
            .foregroundStyle(accent ? Theme.accent : .white)
            .background(accent ? Theme.accentSoft : Theme.edge.opacity(0.08), in: Capsule())
            .opacity(configuration.isPressed ? 0.75 : 1)
    }
}
