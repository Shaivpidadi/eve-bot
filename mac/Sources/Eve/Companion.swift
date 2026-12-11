import SwiftUI

/// eve's own face in the app: a glowing pebble whose eyes and motion say what is happening, so a
/// glance tells the state without words (the status at the top of the screen, as the charm's face is).
struct Companion: View {
    enum Mood: Hashable { case idle, searching, working, happy, sad }

    var mood: Mood = .idle
    var size: CGFloat = 96
    @Environment(\.snapshotting) private var snapshotting
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        TimelineView(.animation(paused: snapshotting || still)) { context in
            let t = snapshotting || still ? 0.9 : context.date.timeIntervalSinceReferenceDate
            ZStack {
                if mood == .searching { ripples(t) }
                pebble(t)
            }
            .frame(width: size * 1.6, height: size * 1.35)   // the ripples reach past it, drawn over what is around
        }
        .accessibilityLabel(label)
    }

    private var label: String {
        switch mood {
        case .idle: return "eve, resting"
        case .searching: return "eve, looking"
        case .working: return "eve, working"
        case .happy: return "eve, happy"
        case .sad: return "eve, stuck"
        }
    }

    private func ripples(_ t: Double) -> some View {
        ForEach(0..<3) { i in
            let phase = (t / 2.4 + Double(i) / 3).truncatingRemainder(dividingBy: 1)
            Circle()
                .stroke(Theme.accent.opacity(0.45 * (1 - phase)), lineWidth: 2)
                .frame(width: size * (0.9 + phase * 0.9), height: size * (0.9 + phase * 0.9))
        }
    }

    private func pebble(_ t: Double) -> some View {
        let float = mood == .sad ? 3.0 : sin(t * 1.6) * (mood == .happy ? 0 : 4)
        let hop = mood == .happy ? -abs(sin(t * 4)) * 10 : 0
        let breathe = mood == .working ? 1 + sin(t * 5) * 0.035 : 1 + sin(t * 1.6) * 0.012
        return ZStack {
            Ellipse()   // its glow (a gradient, not a blur: the same on screen and in a snapshot)
                .fill(RadialGradient(colors: [Theme.accent.opacity(0.35), Theme.accent.opacity(0)], center: .center, startRadius: size * 0.3, endRadius: size * 0.7))
                .frame(width: size * 1.6, height: size * 1.4)
            RoundedRectangle(cornerRadius: size * 0.46, style: .continuous)
                .fill(LinearGradient(colors: [Theme.pebbleTop, Theme.pebbleBottom], startPoint: .topLeading, endPoint: .bottomTrailing))
                .frame(width: size * 1.08, height: size * 0.92)
                .overlay(alignment: .topLeading) {   // a highlight, as on something smooth
                    Capsule().fill(.white.opacity(0.35)).frame(width: size * 0.26, height: size * 0.1)
                        .rotationEffect(.degrees(-18)).offset(x: size * 0.18, y: size * 0.14)
                }
            eyes(t).offset(y: mood == .sad ? size * 0.06 : -size * 0.02)
        }
        .scaleEffect(breathe)
        .offset(y: float + hop)
    }

    private func eyes(_ t: Double) -> some View {
        let blink = mood == .idle && (t.truncatingRemainder(dividingBy: 4.2)) < 0.14
        let look = mood == .searching ? sin(t * 1.3) * size * 0.06 : 0
        return HStack(spacing: size * 0.24) {
            ForEach(0..<2) { side in eye(blink: blink, side: side) }
        }
        .offset(x: look)
    }

    @ViewBuilder private func eye(blink: Bool, side: Int) -> some View {
        let w = size * 0.11, h = size * 0.17
        switch mood {
        case .happy:   // ^ ^
            Arc().stroke(.white, style: StrokeStyle(lineWidth: size * 0.05, lineCap: .round)).frame(width: w * 1.5, height: w)
        case .working:   // a calm squint while it works
            Capsule().fill(.white).frame(width: w * 1.3, height: size * 0.05)
        case .sad:   // drooping, each toward the outside
            Capsule().fill(.white).frame(width: w * 1.9, height: size * 0.06).rotationEffect(.degrees(side == 0 ? -20 : 20))
        default:
            Capsule().fill(.white).frame(width: w, height: blink ? size * 0.02 : h)
        }
    }
}

/// The top half of a circle, for a smiling eye.
private struct Arc: Shape {
    func path(in rect: CGRect) -> Path {
        Path { p in p.addArc(center: CGPoint(x: rect.midX, y: rect.maxY), radius: rect.width / 2, startAngle: .degrees(180), endAngle: .degrees(0), clockwise: false) }
    }
}
