import AppKit
import EveSetupKit
import SwiftUI

/// The menu panel's "This Mac" section: what the companion is doing here, and pausing it (once companion/menubar).
extension MenuPanelView {
    var thisMacSection: some View {
        let state = model.companion.state
        let status = model.companion.status
        let host = status?.hubHost ?? "the hub"
        let recent = Array((status?.recent ?? []).prefix(6))

        return VStack(alignment: .leading, spacing: 8) {
            Text("THIS MAC").font(.caption2.weight(.semibold)).tracking(0.6).foregroundStyle(Theme.dim).padding(.horizontal, 4)

            HStack(alignment: .top, spacing: 8) {
                Circle().fill(companionDotColor(state)).frame(width: 7, height: 7).padding(.top, 5)
                VStack(alignment: .leading, spacing: 3) {
                    Text(companionHeadline(state, host: host))
                        .font(.system(size: 12.5, weight: .medium, design: .rounded))
                        .foregroundStyle(.white)
                    if let problem = status?.problem, !problem.isEmpty, state == .refusing || state == .offline {
                        Text(problem).font(.caption2).foregroundStyle(Theme.problem).fixedSize(horizontal: false, vertical: true)
                    }
                    if let notice = status?.notice, !notice.isEmpty {
                        Text(notice).font(.caption2).foregroundStyle(Theme.warn).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .padding(.horizontal, 4)

            if state != .notInstalled {
                VStack(alignment: .leading, spacing: 4) {
                    if recent.isEmpty {
                        Text("Nothing done yet").font(.caption).foregroundStyle(Theme.dim).padding(.horizontal, 8).padding(.vertical, 6)
                    } else {
                        ForEach(Array(recent.enumerated()), id: \.offset) { _, call in
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text(call.ok ? "✓" : "✗")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(call.ok ? Theme.ok : Theme.problem)
                                Text(recentLine(call))
                                    .font(.caption)
                                    .foregroundStyle(.white.opacity(0.9))
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                Spacer(minLength: 4)
                                Text(CompanionStatus.relativeTime(call.at))
                                    .font(.caption2)
                                    .foregroundStyle(Theme.dim)
                            }
                            .padding(.horizontal, 8).padding(.vertical, 3)
                            .help(call.error ?? "")
                        }
                    }
                }
                .padding(.vertical, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.card, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.edge.opacity(0.05), lineWidth: 1))

                VStack(alignment: .leading, spacing: 2) {
                    if state == .paused {
                        menuRow("Resume", icon: "play.fill", tint: Theme.ok) { Task { await model.resumeCompanion() } }
                    } else {
                        menuRow("Pause", icon: "pause.fill", tint: Theme.warn) { Task { await model.pauseCompanion() } }
                    }
                    if model.allowlistExists {
                        menuRow("Show the allowlist", icon: "lock.doc") { CompanionControl.showAllowlist() }
                    } else {
                        Text("Open: reads run at once, changes ask on the charm")
                            .font(.caption2).foregroundStyle(Theme.dim).padding(.horizontal, 8).padding(.top, 2)
                        menuRow(copiedCommand ? "Copied command" : "Copy the command to limit eve", icon: copiedCommand ? "checkmark" : "doc.on.doc") {
                            CompanionControl.copyAllowlistCommand()
                            copiedCommand = true
                            Task {
                                try? await Task.sleep(for: .seconds(2))
                                copiedCommand = false
                            }
                        }
                    }
                    menuRow("Open the log", icon: "doc.text") { CompanionControl.openLog() }
                }
            }
        }
    }


    func companionDotColor(_ state: CompanionState) -> Color {
        switch state {
        case .connected: return Theme.ok
        case .refusing: return Theme.problem
        case .paused: return Theme.warn
        case .offline, .notInstalled: return Theme.dim
        }
    }

    func companionHeadline(_ state: CompanionState, host: String) -> String {
        switch state {
        case .connected: return "eve can work on this Mac (\(host))"
        case .refusing: return "eve refuses everything on this Mac"
        case .offline: return "Not connected to \(host)"
        case .paused: return "Paused: eve cannot reach this Mac"
        case .notInstalled: return "Not set up on this Mac"
        }
    }

    func recentLine(_ call: CompanionCall) -> String {
        let kind = call.bucket.map { "[\($0)] " } ?? ""
        return "\(kind)\(call.what)"
    }
}
