import AppKit
import SwiftUI

/// eve's look, shared with the charm's screen (its sheets use the same lavender and greys): warm paper
/// by day, the charm's near-black by night, soft cards, pill buttons, rounded titles.
enum Theme {
    static let canvas = dynamic(light: 0xF7F5F0, dark: 0x0B0B10)
    static let card = dynamic(light: 0xFFFFFF, dark: 0x1E1E28)
    static let cardPressed = dynamic(light: 0xEEEAF8, dark: 0x34344A)
    static let accent = dynamic(light: 0x7B5CE0, dark: 0xB79CFF)
    static let onAccent = dynamic(light: 0xFFFFFF, dark: 0x16121F)   // text on the accent: dark on the night lavender, for contrast
    static let accentSoft = dynamic(light: 0xECE6FF, dark: 0x2A2838)
    static let dim = dynamic(light: 0x6B687D, dark: 0x8C8A99)
    static let ok = dynamic(light: 0x1FA97A, dark: 0x6FF0BF)
    static let warn = dynamic(light: 0xC77A00, dark: 0xFFB547)
    static let problem = dynamic(light: 0xC62828, dark: 0xFF6B6B)
    static let pebbleTop = dynamic(light: 0x7B5CE0, dark: 0x8F6FE6)      // eve's body: deeper at night, so its eyes stand out
    static let pebbleBottom = dynamic(light: 0xF3A6C8, dark: 0xB45ED6)
    static let edge = dynamic(light: 0x000000, dark: 0xFFFFFF)          // a card's hairline, used faintly

    static let radius: CGFloat = 18
    static let spring = Animation.spring(response: 0.38, dampingFraction: 0.85)

    static func title(_ size: CGFloat = 26) -> Font { .system(size: size, weight: .semibold, design: .rounded) }

    private static func dynamic(light: UInt32, dark: UInt32) -> Color {
        Color(nsColor: NSColor(name: nil) { look in
            let hex = look.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
        })
    }
}

/// The one way forward on a screen: a filled pill.
struct PillButtonStyle: ButtonStyle {
    var prominent = true
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 14, weight: .semibold, design: .rounded))
            .padding(.horizontal, 22).padding(.vertical, 10)
            .foregroundStyle(!enabled ? Theme.dim : prominent ? Theme.onAccent : Theme.accent)
            .background(!enabled ? Theme.edge.opacity(0.08) : prominent ? Theme.accent : Theme.accentSoft, in: Capsule())   // disabled: neutral, readable in both modes
            .scaleEffect(configuration.isPressed ? 0.96 : 1)
            .animation(.spring(response: 0.25, dampingFraction: 0.7), value: configuration.isPressed)
    }
}

extension View {
    /// A soft rounded card on the canvas.
    func card(pressed: Bool = false, padding: CGFloat = 16) -> some View {
        self.padding(padding)
            .background(pressed ? Theme.cardPressed : Theme.card, in: RoundedRectangle(cornerRadius: Theme.radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius, style: .continuous).stroke(Theme.edge.opacity(0.06), lineWidth: 1))
            .shadow(color: .black.opacity(0.06), radius: 10, y: 3)
    }

    /// A short side-to-side shake, as a wrong code gets: bump `trigger` to play it.
    func shake(_ trigger: Int) -> some View { modifier(ShakeOnce(trigger: trigger)) }
}

private struct ShakeOnce: ViewModifier {
    let trigger: Int
    @Environment(\.accessibilityReduceMotion) private var still
    func body(content: Content) -> some View {
        content.modifier(Shake(animatableData: still ? 0 : CGFloat(trigger))).animation(.easeInOut(duration: 0.36), value: trigger)
    }
}

private struct Shake: GeometryEffect {
    var animatableData: CGFloat
    func effectValue(size: CGSize) -> ProjectionTransform {
        ProjectionTransform(CGAffineTransform(translationX: 9 * sin(animatableData * .pi * 4), y: 0))
    }
}
