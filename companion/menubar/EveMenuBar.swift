// eve's menu bar item on the Mac (docs/mac.md): what the companion is doing, and a way to pause it.
// It only shows and pauses: approvals stay on the charm, and the allowlist stays root's.
// Built by `npm run companion -- install`: swiftc -swift-version 5 EveMenuBar.swift.
import AppKit

let home = FileManager.default.homeDirectoryForCurrentUser
let support = home.appendingPathComponent("Library/Application Support/eve-bot")
let statusFile = support.appendingPathComponent("status.json")
let logFile = home.appendingPathComponent("Library/Logs/eve-bot-companion.log")
let allowlist = URL(fileURLWithPath: "/Library/Application Support/eve-bot/allowlist.json")
let plist = home.appendingPathComponent("Library/LaunchAgents/com.eve-bot.companion.plist")
let domain = "gui/\(getuid())"
// The checkout it was installed from, for the allowlist's install command.
let repo = CommandLine.arguments.dropFirst().first ?? ""

struct Call: Decodable { let at: String; let tool: String; let what: String; let ok: Bool; let bucket: String?; let error: String? }
struct Status: Decodable { let hub: String; let name: String; let at: String; let connected: Bool; let problem: String?; let recent: [Call] }

enum State { case connected, refusing, offline, paused }

@discardableResult
func launchctl(_ args: [String]) -> Int32 {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    process.arguments = args
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do { try process.run() } catch { return -1 }
    process.waitUntilExit()
    return process.terminationStatus
}

let iso: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
}()

func ago(_ stamp: String) -> String {
    guard let date = iso.date(from: stamp) else { return "" }
    let seconds = Int(-date.timeIntervalSinceNow)
    if seconds < 60 { return "just now" }
    if seconds < 3600 { return "\(seconds / 60) min ago" }
    return "\(seconds / 3600) h ago"
}

final class Menu: NSObject, NSApplicationDelegate, NSMenuDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let menu = NSMenu()

    func applicationDidFinishLaunching(_ notification: Notification) {
        menu.delegate = self
        item.menu = menu
        refresh()
        Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.refresh() }
    }

    func read() -> (State, Status?) {
        let status = (try? Data(contentsOf: statusFile)).flatMap { try? JSONDecoder().decode(Status.self, from: $0) }
        if launchctl(["print", "\(domain)/com.eve-bot.companion"]) != 0 { return (.paused, status) }
        // The companion writes it after every poll, every few seconds: older than that, it is not getting through.
        guard let status, let at = iso.date(from: status.at), -at.timeIntervalSinceNow < 20, status.connected else { return (.offline, status) }
        return (status.problem == nil ? .connected : .refusing, status)
    }

    func refresh() {
        let (state, _) = read()
        let symbol: String
        switch state {
        case .connected: symbol = "laptopcomputer"
        case .refusing: symbol = "laptopcomputer.trianglebadge.exclamationmark"
        case .offline, .paused: symbol = "laptopcomputer.slash"
        }
        let image = NSImage(systemSymbolName: symbol, accessibilityDescription: "eve")
        image?.isTemplate = true
        item.button?.image = image
    }

    // Built fresh each time it opens, from the file as it is now.
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let (state, status) = read()
        let host = status.flatMap { URL(string: $0.hub)?.host } ?? "the hub"
        switch state {
        case .connected: note("eve can work on this Mac (\(host))")
        case .refusing: note("eve refuses everything on this Mac"); note(status?.problem ?? "", small: true)
        case .offline: note("Not connected to \(host)"); if let problem = status?.problem { note(problem, small: true) }
        case .paused: note("Paused: eve cannot reach this Mac")
        }
        menu.addItem(.separator())
        let recent = status?.recent ?? []
        note(recent.isEmpty ? "Nothing done yet" : "Recently")
        for call in recent.prefix(6) {
            // The bucket it was in: safe (ran at once), confirm (one tap), destructive (a spoken yes).
            let kind = call.bucket.map { "[\($0)] " } ?? ""
            note("\(call.ok ? "✓" : "✗") \(kind)\(call.what)  ·  \(ago(call.at))", small: true, tip: call.error)
        }
        menu.addItem(.separator())
        if state == .paused { add("Resume", #selector(resume)) } else { add("Pause", #selector(pause)) }
        if FileManager.default.fileExists(atPath: allowlist.path) { add("Show the allowlist", #selector(showAllowlist)) }
        else { note("Open: reads run at once, changes ask on the charm", small: true); add("Copy the command to limit eve (optional)", #selector(copyInstall)) }
        add("Open the log", #selector(openLog))
        menu.addItem(.separator())
        add("Quit the menu (eve keeps running)", #selector(quit))
    }

    func note(_ text: String, small: Bool = false, tip: String? = nil) {
        let entry = NSMenuItem(title: text, action: nil, keyEquivalent: "")
        entry.isEnabled = false
        if small { entry.attributedTitle = NSAttributedString(string: text, attributes: [.font: NSFont.menuFont(ofSize: 11)]) }
        entry.toolTip = tip
        menu.addItem(entry)
    }

    func add(_ title: String, _ action: Selector) {
        let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
        entry.target = self
        menu.addItem(entry)
    }

    @objc func pause() { launchctl(["bootout", domain, plist.path]); refresh() }
    @objc func resume() { launchctl(["bootstrap", domain, plist.path]); refresh() }
    @objc func openLog() { NSWorkspace.shared.open(logFile) }
    @objc func showAllowlist() { NSWorkspace.shared.activateFileViewerSelecting([allowlist]) }
    @objc func copyInstall() {
        let command = repo.isEmpty ? "sudo scripts/install-allowlist.sh allowlist.json" : "cd '\(repo)' && sudo scripts/install-allowlist.sh allowlist.json"
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(command, forType: .string)
    }
    @objc func quit() { NSApp.terminate(nil) }
}

let app = NSApplication.shared
let delegate = Menu()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
