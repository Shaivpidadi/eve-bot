import EveSetupKit
import SwiftUI

/// Adding a charm: find it, type its code, choose its Wi-Fi, name it, and it is ready.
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
            Steps(current: index, stopped: mood == .sad).padding(.top, 20)
            Companion(mood: mood, size: isDone ? 84 : 54).padding(.vertical, isDone ? 22 : 10)
            Group {
                switch flow.step {
                case .finding: finding
                case .code: code
                case .wifi: wifi
                case .name: naming
                case .working(let text): Moment(title: text, detail: "Keep the charm close.") { ProgressView().controlSize(.small) }
                case .done(let name): Moment(title: "Say hello to \(name)", detail: "It's on its Wi-Fi and talking to your hub.") { EmptyView() }
                case .failed(let why, let detail): failed(why, detail: detail)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .padding(.horizontal, 32)
            .id(key)   // each step slides in fresh
            .transition(.asymmetric(insertion: .move(edge: .trailing).combined(with: .opacity), removal: .opacity))
            HStack {
                if !isDone {
                    Button(flow.step == .name ? "Back" : "Cancel") { flow.step == .name ? (flow.step = .wifi) : { flow.cancel(); close() }() }
                        .keyboardShortcut(.cancelAction).buttonStyle(.plain).foregroundStyle(Theme.dim)
                }
                Spacer()
                primary
            }
            .padding(22)
        }
        .frame(width: 500, height: 600)
        .background(Theme.canvas)
        .animation(Theme.spring, value: key)
        .task { if !snapshotting { await flow.find() } }
    }

    var index: Int {
        switch flow.step {
        case .finding: return 0
        case .code: return 1
        case .wifi, .name, .working: return 2
        case .done, .failed: return 3
        }
    }

    var key: String { if case .working = flow.step { return "working" } else { return "\(flow.step)" } }

    /// eve's face follows the step: looking, waiting on the code, working, pleased, or stuck.
    var mood: Companion.Mood {
        switch flow.step {
        case .finding: return .searching
        case .code: return flow.busy ? .working : .idle
        case .wifi, .name: return .idle
        case .working: return .working
        case .done: return .happy
        case .failed: return .sad
        }
    }

    var isDone: Bool { if case .done = flow.step { return true } else { return false } }

    var needsPassword: Bool { flow.chosenNetwork?.secure != false && flow.chosenNetwork?.known != true }

    @ViewBuilder var primary: some View {
        switch flow.step {
        case .code:
            Button("Continue") { flow.submitCode() }
                .buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction).disabled(flow.code.count != 6 || flow.busy)
        case .wifi:
            Button("Next") { flow.wifiProblem = nil; flow.step = .name }
                .buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction)
                .disabled(flow.ssid.isEmpty || (needsPassword && flow.password.isEmpty))
        case .name:
            Button("Join \(flow.ssid)") { flow.join() }.buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction)
        case .done:
            Button("Done") { close() }.buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction)
        case .failed:
            Button("Try again") { flow.restart() }.buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction)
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

    var naming: some View {
        VStack(spacing: 18) {
            Header(title: "What should we call it?", detail: "You'll see this name in eve and the console.")
            TextField("Charm", text: $flow.name)
                .textFieldStyle(.plain).font(Theme.title(24)).multilineTextAlignment(.center)
                .padding(.vertical, 14).card(padding: 0).frame(maxWidth: 320)
                .onSubmit { flow.join() }
        }
    }

    func failed(_ why: String, detail: String?) -> some View {
        VStack(spacing: 12) {
            Header(title: "That didn't work", detail: why)
            if let detail {
                DisclosureGroup("Details") {
                    Text(detail).font(.caption.monospaced()).foregroundStyle(Theme.dim).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4)
                }
                .font(.callout).tint(Theme.dim).frame(maxWidth: 360)
            }
        }
    }
}

/// A step with nothing to choose: what is happening, centred under eve.
private struct Moment<Accessory: View>: View {
    let title: String
    let detail: String
    @ViewBuilder let accessory: Accessory
    var body: some View {
        VStack(spacing: 12) {
            Header(title: title, detail: detail)
            accessory
        }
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

/// Find, Code, Wi-Fi, Ready: where this is, as a row of pills that fill.
private struct Steps: View {
    let current: Int
    var stopped = false
    static let labels = ["Find", "Code", "Wi-Fi", "Ready"]
    var body: some View {
        VStack(spacing: 6) {
            HStack(spacing: 6) {
                ForEach(Self.labels.indices, id: \.self) { index in
                    Capsule().fill(index <= current ? Theme.accent : Theme.edge.opacity(0.1))
                        .frame(width: index == current ? 34 : 18, height: 6)
                }
            }
            Text(stopped ? "Stopped" : Self.labels[min(current, Self.labels.count - 1)]).font(.system(size: 11, weight: .semibold, design: .rounded)).foregroundStyle(Theme.dim)
        }
        .accessibilityElement().accessibilityLabel("Step \(current + 1) of 4, \(Self.labels[min(current, 3)])")
    }
}
