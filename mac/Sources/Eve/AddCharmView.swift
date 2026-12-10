import EveSetupKit
import SwiftUI

/// Adding a charm: find it, type its code, choose its Wi-Fi, name it, and it is ready.
struct AddCharmView: View {
    /// The sheet's size; the main window is kept at least this tall, so the sheet never hangs past it.
    static let size = CGSize(width: 500, height: 600)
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
            Companion(mood: mood, size: isDone ? 84 : 54).padding(.vertical, isDone ? 22 : mood == .searching ? 16 : 10)
            Group {
                switch flow.step {
                case .finding: finding
                case .code: code
                case .wifi: wifi
                case .name: naming
                case .working(let text, let stage): Moment(title: text, detail: "Keep the charm close.") { Progress(stage: stage, ssid: flow.ssid) }
                case .done(let name): Moment(title: "Say hello to \(name)", detail: "It's on its Wi-Fi and talking to your hub.") { hello }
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
        .frame(width: Self.size.width, height: Self.size.height)
        .background(Theme.canvas)
        .animation(Theme.spring, value: key)
        .task { if !snapshotting { await flow.find() } }
    }

    var index: Int {
        switch flow.step {
        case .finding: return 0
        case .code: return 1
        case .wifi: return 2
        case .name, .working: return 3
        case .done, .failed: return 4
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

    var needsPassword: Bool { flow.chosenNetwork.map { $0.secure && !$0.known } ?? false }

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
            Button(flow.ssid.count > 16 ? "Join" : "Join \(flow.ssid)") { flow.join() }.buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction)
        case .done:
            Button("Done") { close() }.buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction)
        case .failed:
            Button("Try again") { flow.restart() }.buttonStyle(PillButtonStyle()).keyboardShortcut(.defaultAction)
        default: EmptyView()
        }
    }

    var finding: some View {
        VStack(spacing: 14) {
            Header(title: "Looking for your charm", detail: "Bring it close, with “Set up with eve” on its screen.")
            if flow.retryAt != nil && !snapshotting {
                TimelineView(.periodic(from: .now, by: 1)) { ctx in noticeCard(flow.waitNotice(at: ctx.date)) }
            } else {
                noticeCard(flow.waitNotice())
            }
            ForEach(flow.nearby) { charm in
                Button { flow.choose(charm) } label: {
                    HStack(spacing: 14) {
                        Image(systemName: "circle.circle.fill").font(.system(size: 22)).foregroundStyle(Theme.accent)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(AddCharmFlow.title(charm)).font(.system(size: 15, weight: .semibold, design: .rounded))
                            Text(Self.closeness(charm.rssi)).font(.callout).foregroundStyle(Theme.dim)
                        }
                        Spacer()
                        Bars(level: charm.rssi > -55 ? 3 : charm.rssi > -70 ? 2 : 1)
                        Image(systemName: "chevron.right").foregroundStyle(Theme.dim)
                    }
                    .card(padding: 14).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Bluetooth signal \(charm.rssi) dBm")
            }
            DisclosureGroup("Not seeing it?") {
                Text("Turn the charm on. A new one starts in set-up; otherwise, on the charm open Apps, then Wi-Fi, then Join a network. Bluetooth must be on, and eve allowed to use it.")
                    .font(.callout).foregroundStyle(Theme.dim).fixedSize(horizontal: false, vertical: true).padding(.top, 6)
            }
            .font(.callout).tint(Theme.accent)
        }
    }

    @ViewBuilder private func noticeCard(_ text: String?) -> some View {
        if let text {
            Label(text, systemImage: "clock").font(.callout.monospacedDigit()).foregroundStyle(Theme.warn).frame(maxWidth: .infinity, alignment: .leading).card(padding: 12)
        }
    }

    static func closeness(_ rssi: Int) -> String { rssi > -55 ? "Right next to you" : rssi > -70 ? "Nearby" : "A little far: bring it closer" }

    var code: some View {
        VStack(spacing: 18) {
            Header(title: "Type the code on its screen", detail: "Six digits under “Set up with eve”. They prove this Mac is next to the charm.")
            ZStack {
                TextField("", text: $flow.code)   // takes the typing; the boxes show it
                    .focused($typing).opacity(0.01).frame(width: 1, height: 1)
                    .accessibilityLabel("Six-digit code").accessibilityValue("\(flow.code.count) of 6 digits")
                    .onChange(of: flow.code) { typed in
                        let digits = String(typed.filter(\.isNumber).prefix(6))
                        if digits != typed { flow.code = digits; return }   // the cleaned value comes back through here
                        if !digits.isEmpty { Feedback.digit() }
                        if digits.count == 6 { flow.submitCode() }
                    }
                HStack(spacing: 10) {
                    ForEach(0..<6, id: \.self) { i in digit(i) }
                }
                .contentShape(Rectangle())
                .onTapGesture { typing = true }
                .accessibilityHidden(true)
            }
            .shake(flow.shakes)
            .onAppear { typing = true }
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
        VStack(spacing: 12) {
            Header(title: "Choose its Wi-Fi", detail: "The networks your charm can hear.")
            if flow.networks.isEmpty {
                VStack(spacing: 10) {
                    Text("The charm hears no Wi-Fi yet. Move it nearer your router.").font(.callout).foregroundStyle(Theme.dim).multilineTextAlignment(.center)
                    Button("Look again") { flow.rescan() }.buttonStyle(PillButtonStyle(prominent: false)).disabled(flow.busy)
                }
                .card()
            }
            ScrollView {
                VStack(spacing: 6) {
                    ForEach(flow.networks, id: \.ssid) { network in
                        Button { flow.ssid = network.ssid; flow.password = "" } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "wifi").foregroundStyle(network.rssi > -75 ? Theme.accent : Theme.dim)
                                Text(network.ssid).font(.system(size: 14, weight: .medium, design: .rounded))
                                if network.known { Text("Saved").font(.caption.weight(.semibold)).foregroundStyle(Theme.ok) }
                                Spacer()
                                if network.secure { Image(systemName: "lock.fill").font(.caption).foregroundStyle(Theme.dim) }
                                Image(systemName: flow.ssid == network.ssid ? "checkmark.circle.fill" : "circle").foregroundStyle(flow.ssid == network.ssid ? Theme.accent : Theme.dim.opacity(0.5))
                            }
                            .card(pressed: flow.ssid == network.ssid, padding: 12).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(12)   // room for the cards' shadows
            }
            .frame(height: min(250, CGFloat(flow.networks.count) * 54 + 24)).padding(.horizontal, -12)   // as tall as its networks, so the password sits under them
            if needsPassword || flow.chosenNetwork?.known == true {
                SecureField(flow.chosenNetwork?.known == true ? "Saved on the charm: type to change it" : "Password for \(flow.ssid)", text: $flow.password)
                    .textFieldStyle(.plain).padding(12).card(padding: 0)
            }
            if let problem = flow.wifiProblem { Text(problem).foregroundStyle(Theme.problem).font(.callout) }
            Spacer()
        }
    }

    var naming: some View {
        VStack(spacing: 18) {
            Header(title: "What should we call it?", detail: "You'll see this name in eve and the console.")
            TextField("Charm", text: $flow.name)
                .textFieldStyle(.plain).font(Theme.title(24)).multilineTextAlignment(.center)
                .padding(.vertical, 14).card(padding: 0).frame(maxWidth: 320)
                .onSubmit { flow.join() }
                .focused($typing).onAppear { typing = true }
        }
    }

    /// The first thing to try, so the owner hears it answer before closing this.
    var hello: some View {
        Label("Tap its button and say “hello”: it should answer.", systemImage: "waveform")
            .font(.callout).foregroundStyle(Theme.dim).card(padding: 12)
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
            Spacer()
            Header(title: title, detail: detail)
            accessory
            Spacer().frame(minHeight: 60)   // a little above centre, under eve
        }
    }
}

/// Joining, reaching the hub, its hello: done ones ticked, the current one turning.
private struct Progress: View {
    let stage: Int
    let ssid: String
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array([ssid.isEmpty ? "On its Wi-Fi" : "On \(ssid)", "Reached your hub", "Said hello"].enumerated()), id: \.offset) { i, label in
                HStack(spacing: 10) {
                    Group {
                        if i < stage { Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.ok) }
                        else if i == stage { ProgressView().controlSize(.small) }
                        else { Image(systemName: "circle").foregroundStyle(Theme.dim.opacity(0.5)) }
                    }
                    .frame(width: 18)
                    Text(label).foregroundStyle(i <= stage ? .primary : Theme.dim)
                }
                .accessibilityElement(children: .combine)
                .accessibilityValue(i < stage ? "done" : i == stage ? "in progress" : "next")
            }
        }
        .font(.callout).card(padding: 14)
        .animation(Theme.spring, value: stage)
    }
}

/// Signal strength as one to three bars.
private struct Bars: View {
    let level: Int
    var body: some View {
        HStack(alignment: .bottom, spacing: 2) {
            ForEach(1...3, id: \.self) { i in
                Capsule().fill(i <= level ? Theme.accent : Theme.dim.opacity(0.3)).frame(width: 3.5, height: CGFloat(4 + i * 4))
            }
        }
        .accessibilityLabel("Signal \(level) of 3")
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
    static let labels = ["Find", "Code", "Wi-Fi", "Name", "Ready"]
    var body: some View {
        VStack(spacing: 6) {
            HStack(spacing: 6) {
                ForEach(Self.labels.indices, id: \.self) { index in
                    Capsule().fill(stopped && index == current ? Theme.problem : index <= current ? Theme.accent : Theme.edge.opacity(0.1))
                        .frame(width: index == current ? 34 : 18, height: 6)
                }
            }
            Text(stopped ? "Stopped" : Self.labels[min(current, Self.labels.count - 1)]).font(.system(size: 11, weight: .semibold, design: .rounded)).foregroundStyle(Theme.dim)
        }
        .accessibilityElement().accessibilityLabel(stopped ? "Stopped" : "Step \(current + 1) of \(Self.labels.count), \(Self.labels[min(current, Self.labels.count - 1)])")
    }
}
