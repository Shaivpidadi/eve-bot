import AppKit
import EveSetupKit
import Foundation

/// File IO and `launchctl` actions for the Mac companion LaunchAgent (`com.eve-bot.companion`).
/// Mirrors `companion/menubar/EveMenuBar.swift` without blocking the main actor.
enum CompanionControl {
    static let label = "com.eve-bot.companion"
    static let allowlistCommand = "sudo scripts/install-allowlist.sh allowlist.json"

    private static var home: URL { FileManager.default.homeDirectoryForCurrentUser }
    private static var statusFile: URL { home.appendingPathComponent("Library/Application Support/eve-bot/status.json") }
    private static var logFile: URL { home.appendingPathComponent("Library/Logs/eve-bot-companion.log") }
    private static var plist: URL { home.appendingPathComponent("Library/LaunchAgents/\(label).plist") }
    private static let allowlist = URL(fileURLWithPath: "/Library/Application Support/eve-bot/allowlist.json")
    private static var domain: String { "gui/\(getuid())" }

    static func read() async -> (snapshot: CompanionSnapshot, allowlistExists: Bool) {
        await Task.detached(priority: .utility) {
            let fm = FileManager.default
            let plistExists = fm.fileExists(atPath: plist.path)
            let allowlistExists = fm.fileExists(atPath: allowlist.path)
            let data = try? Data(contentsOf: statusFile)
            let loaded = plistExists && launchctl(["print", "\(domain)/\(label)"]) == 0
            let snapshot = CompanionSnapshot.evaluate(data: data, agentLoaded: loaded, plistExists: plistExists)
            return (snapshot, allowlistExists)
        }.value
    }

    static func pause() async {
        await Task.detached(priority: .userInitiated) {
            _ = launchctl(["bootout", domain, plist.path])
        }.value
    }

    static func resume() async {
        await Task.detached(priority: .userInitiated) {
            _ = launchctl(["bootstrap", domain, plist.path])
        }.value
    }

    @MainActor
    static func showAllowlist() {
        NSWorkspace.shared.activateFileViewerSelecting([allowlist])
    }

    @MainActor
    static func copyAllowlistCommand() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(allowlistCommand, forType: .string)
    }

    @MainActor
    static func openLog() {
        NSWorkspace.shared.open(logFile)
    }

    @discardableResult
    private static func launchctl(_ args: [String]) -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = args
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return -1 }
        process.waitUntilExit()
        return process.terminationStatus
    }
}
