import EveSetupKit
import SwiftUI

/// Adding a charm: find it, type its code, choose its Wi-Fi, and it is ready.
struct AddCharmView: View {
    @StateObject var flow: AddCharmFlow
    @Environment(\.snapshotting) private var snapshotting
    @FocusState private var typing: Bool
    let close: () -> Void

    init(flow: AddCharmFlow, close: @escaping () -> Void) {
        _flow = StateObject(wrappedValue: flow)
        self.close = close
    }

    var body: some View {
        VStack(spacing: 0) {
            Steps(current: index).padding(.top, 20)
            Companion(mood: mood, size: 54).padding(.top, 2)
            Group {
                switch flow.step {
                case .finding: finding
                case .code: code
                case .wifi: wifi
                case .working(let text): Centered(symbol: nil, title: text, detail: "Keep the charm close.") { ProgressView() }
                case .done(let name): Centered(symbol: "checkmark.circle.fill", title: "\(name) is ready", detail: "It is on its network and talks to your hub. Say hello.") { EmptyView() }
                case .failed(let why): Centered(symbol: "exclamationmark.triangle", title: "Set-up stopped", detail: why) { EmptyView() }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.horizontal, 32)
            .id(index)   // each step slides in fresh
            .transition(.asymmetric(insertion: .move(edge: .trailing).combined(with: .opacity), removal: .opacity))
            HStack {
                Button(isDone ? "Done" : "Cancel") { flow.cancel(); close() }.keyboardShortcut(.cancelAction)
                    .buttonStyle(.plain).foregroundStyle(Theme.dim)
                Spacer()
                primary
            }
            .padding(22)
        }
        .frame(width: 500, height: 600)
        .background(Theme.canvas)
        .animation(Theme.spring, value: index)
        .task { if !snapshotting { await flow.find() } }
    }

    var index: Int {
        switch flow.step {
        case .finding: return 0
        case .code: return 1
        case .wifi, .working: return 2
        case .done, .failed: return 3
        }
    }

    /// eve's face follows the step: looking, waiting on the code, working, pleased, or stuck.
    var mood: Companion.Mood {
        switch flow.step {
        case .finding: return .searching
        case .code: return flow.busy ? .working : .idle
        case .wifi: return .idle
        case .working: return .working
        case .done: return .happy
        case .failed: return .sad
        }
    }

    var isDone: Bool { if case .done = flow.step { return true } else { return false } }

    @ViewBuilder var primary: some View {
        switch flow.step {
        case .code:
            Button("Continue") { flow.submitCode() }
                .buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction).disabled(flow.code.count != 6 || flow.busy)
        case .wifi:
            Button("Join") { flow.join() }
                .buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction)
                .disabled(flow.ssid.isEmpty || (flow.chosenNetwork?.secure != false && flow.chosenNetwork?.known != true && flow.password.isEmpty))
        default: EmptyView()
        }
    }

    var finding: some View {
        VStack(alignment: .leading, spacing: 16) {
            Header(title: "Put your charm in set-up", detail: "A new charm starts there. Otherwise, on the charm open Apps, then Wi-Fi, then Join a network. It shows “Set up with eve”.")
            if let notice = flow.notice { Label(notice, systemImage: "info.circle").foregroundStyle(.secondary).font(.callout) }
            if flow.nearby.isEmpty {
                HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Looking for charms nearby…").foregroundStyle(.secondary) }
                    .frame(maxWidth: .infinity, minHeight: 120)
            } else {
                ForEach(flow.nearby) { charm in
                    Button { flow.choose(charm) } label: {
                        HStack {
                            Image(systemName: "dot.radiowaves.left.and.right").foregroundStyle(.tint)
                            Text(AddCharmFlow.title(charm)).font(.headline)
                            Text("\(charm.rssi) dBm").font(.caption).foregroundStyle(.tertiary)
                            Spacer()
                            Image(systemName: "chevron.right").foregroundStyle(.tertiary)
                        }
                        .padding(14).background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 10))
                    }
                    .buttonStyle(.plain)
                }
            }
            Spacer()
        }
    }

    var code: some View {
        VStack(spacing: 18) {
            Header(title: "Type the code on its screen", detail: "Six digits under “Set up with eve”. They prove this Mac is next to the charm.")
            ZStack {
                TextField("", text: $flow.code)   // takes the typing; the boxes show it
                    .focused($typing).opacity(0.01).frame(width: 1, height: 1)
                    .onChange(of: flow.code) { typed in
                        let digits = String(typed.filter(\.isNumber).prefix(6))
                        if digits != typed { flow.code = digits; return }   // the cleaned value comes back through here
                        if digits.count == 6 { flow.submitCode() }
                    }
                HStack(spacing: 10) {
                    ForEach(0..<6, id: \.self) { i in digit(i) }
                }
                .contentShape(Rectangle())
                .onTapGesture { typing = true }
            }
            .shake(flow.shakes)
            .onAppear { typing = true }
            .accessibilityElement().accessibilityLabel("Code, \(flow.code.count) of 6 digits")
            if flow.busy { HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Checking…").foregroundStyle(Theme.dim) } }
            if let problem = flow.codeProblem { Text(problem).foregroundStyle(Theme.problem).font(.callout).multilineTextAlignment(.center) }
            Spacer()
        }
    }

    private func digit(_ i: Int) -> some View {
        let chars = Array(flow.code)
        let active = typing && i == chars.count && !flow.busy
        return ZStack {
            RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Theme.card)
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(active ? Theme.accent : flow.codeProblem != nil ? Theme.problem.opacity(0.5) : Theme.edge.opacity(0.08), lineWidth: active ? 2 : 1)
            if i < chars.count {
                Text(String(chars[i])).font(Theme.title(30).monospacedDigit()).transition(.scale.combined(with: .opacity))
            }
        }
        .frame(width: 50, height: 62)
        .animation(.spring(response: 0.25, dampingFraction: 0.6), value: chars.count)
    }

    var wifi: some View {
        VStack(alignment: .leading, spacing: 14) {
            Header(title: "Choose its Wi-Fi", detail: "The networks the charm hears. It saves one only once it has joined.")
            List(flow.networks, id: \.ssid, selection: $flow.ssid) { network in
                HStack {
                    Image(systemName: network.rssi > -75 ? "wifi" : "wifi.exclamationmark").foregroundStyle(network.rssi > -75 ? .primary : .secondary)
                    Text(network.ssid)
                    Spacer()
                    if network.known { Text("Known").font(.caption).foregroundStyle(.secondary) }
                    if network.secure { Image(systemName: "lock.fill").font(.caption).foregroundStyle(.secondary) }
                }
            }
            .frame(minHeight: 150).clipShape(RoundedRectangle(cornerRadius: 8))
            Grid(alignment: .leading, verticalSpacing: 10) {
                if flow.chosenNetwork?.secure != false {
                    GridRow {
                        Text("Password").foregroundStyle(.secondary)
                        SecureField(flow.chosenNetwork?.known == true ? "Known to the charm: type to change it" : "Required", text: $flow.password).textFieldStyle(.roundedBorder)
                    }
                }
                GridRow {
                    Text("Name").foregroundStyle(.secondary)
                    TextField("Charm", text: $flow.name).textFieldStyle(.roundedBorder)
                }
            }
            if let problem = flow.wifiProblem { Text(problem).foregroundStyle(.red).font(.callout) }
        }
        .padding(.top, 8)
    }
}

private struct Header: View {
    let title: String
    let detail: String
    var body: some View {
        VStack(spacing: 6) {
            Text(title).font(Theme.title(22)).multilineTextAlignment(.center)
            Text(detail).foregroundStyle(Theme.dim).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 8)
    }
}

private struct Centered<Accessory: View>: View {
    let symbol: String?
    let title: String
    let detail: String
    @ViewBuilder let accessory: Accessory
    var body: some View {
        VStack(spacing: 14) {
            if let symbol { Image(systemName: symbol).font(.system(size: 48, weight: .light)).foregroundStyle(symbol.hasPrefix("checkmark") ? .green : .orange) }
            accessory
            Text(title).font(.title2.weight(.semibold)).multilineTextAlignment(.center)
            Text(detail).foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 380)
        }
    }
}

/// Find, Code, Wi-Fi, Ready: where this is, as a row of pills that fill.
private struct Steps: View {
    let current: Int
    static let labels = ["Find", "Code", "Wi-Fi", "Ready"]
    var body: some View {
        VStack(spacing: 6) {
            HStack(spacing: 6) {
                ForEach(Self.labels.indices, id: \.self) { index in
                    Capsule().fill(index <= current ? Theme.accent : Theme.edge.opacity(0.1))
                        .frame(width: index == current ? 34 : 18, height: 6)
                }
            }
            Text(Self.labels[min(current, Self.labels.count - 1)]).font(.system(size: 11, weight: .semibold, design: .rounded)).foregroundStyle(Theme.dim)
        }
        .accessibilityElement().accessibilityLabel("Step \(current + 1) of 4, \(Self.labels[min(current, 3)])")
    }
}
