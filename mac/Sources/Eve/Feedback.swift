import AppKit

/// The small moments set-up marks by touch and sound: a charm found, each digit, a wrong code, ready.
/// Trackpad haptics where there is one; the system's own quiet sounds, only when "Play user interface
/// sound effects" is on (Sound settings).
@MainActor
enum Feedback {
    static func found() { feel(.alignment); play("Pop") }
    static func digit() { feel(.alignment) }
    static func wrong() { feel(.generic) }
    static func ready() { feel(.levelChange); play("Glass") }

    private static func feel(_ pattern: NSHapticFeedbackManager.FeedbackPattern) {
        NSHapticFeedbackManager.defaultPerformer.perform(pattern, performanceTime: .now)
    }

    private static var soundsOn: Bool {
        (UserDefaults.standard.object(forKey: "com.apple.sound.uiaudio.enabled") as? Bool) ?? true
    }

    private static func play(_ name: String) {
        guard soundsOn, let sound = NSSound(named: NSSound.Name(name)) else { return }
        sound.stop()   // a shared instance: one still playing would swallow this one
        sound.volume = 0.35
        sound.play()
    }
}
