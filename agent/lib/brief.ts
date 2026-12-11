import { currentKind, describeKind } from "./hands/kinds";
import { journalOf, renderJournal } from "./journal";
import { DEFAULT_EFFORT, modelLine } from "./models";
import { describeSchedule } from "./schedule";
import type { MacComputer } from "./mac/hands";
import type { Bot, Job } from "./types";

/** One line for a brief: the owner's own Mac, beside the team's computer, and what it allows. */
export function describeMac(mac: MacComputer): string {
  const list = (items: readonly (readonly string[])[]) => items.map((argv) => argv.join(" ")).join("; ") || "none";
  if (mac.blocked) return `mac: "${mac.name}", the owner's own Mac, is online but its companion refuses every Mac action: ${mac.blocked} If the job needs the Mac, tell the owner exactly that instead of trying.`;
  if (mac.allowlist.open) {
    return `mac: "${mac.name}", the owner's own Mac (not the team's computer), through mac_find, mac_run, mac_look, mac_do, mac_write, mac_browse (its own browser, or the owner's Chrome tabs they put in a group named eve), mac_shortcut (their Shortcuts, and the clipboard) and mac_mcp (their local MCP servers). Any app, folder, site or command. Reading and opening (an app, a page, a folder: mac_do open_folder opens Terminal there) run at once; a change that can be undone runs at once too; what cannot be undone, a command eve does not know, typing into a terminal, or anything near keys and passwords is always asked, marked as cannot be undone (a tap or a yes approves either).`;
  }
  const folders = [...mac.allowlist.writeFolders, ...(mac.allowlist.readFolders ?? [])];
  return [
    `mac: "${mac.name}", the owner's own Mac (not the team's computer), through mac_find, mac_run, mac_look, mac_do, mac_write, mac_browse (its own browser), mac_shortcut (their Shortcuts, and the clipboard) and mac_mcp (their local MCP servers). Only what its allowlist names; only a change that cannot be undone waits for a person's approval.`,
    `  commands that only look: ${list(mac.allowlist.reads ?? [])}; that change: ${list(mac.allowlist.commands)}; folders: ${folders.join(", ") || "none"}; apps: ${mac.allowlist.apps.join(", ") || "none"}; sites: ${mac.allowlist.hosts.join(", ") || "none"}`,
  ].join("\n");
}

/**
 * Everything a teammate needs, in one message.
 *
 * A subagent never sees the parent's conversation, so the brief is the whole
 * contract: who the bot is, what it learned last time, what was asked for, and
 * what counts as done. It also carries the run's lease token, which the bot
 * hands back to `job_brief` to prove it is the run that owns the job (see
 * `bindRun` in `jobs.ts`); the parent cannot know its child's session in advance.
 */
export function renderBrief(
  bot: Bot,
  job: Job,
  run: {
    readonly token: string;
    readonly model?: { readonly id: string; readonly context?: number | null; readonly reasoning?: boolean | null } | null;
    /** The owner's paired Mac, when one is online (docs/mac.md): a second computer, not the team's. */
    readonly mac?: MacComputer | null;
  },
): string {
  const sections = [
    `You are ${bot.name} ${bot.emoji}, ${bot.role}.`,
    bot.persona.trim(),
    bot.playbook.length > 0
      ? [
          "## How this team likes things done",
          "These were learned from earlier jobs. Where the job below asks for something one of them rules out, the rule wins: do not try it, and say so in your result.",
          ...bot.playbook.map((note) => `- ${note}`),
        ].join("\n")
      : null,
    [
      "## Job",
      `id: ${job.id}`,
      `run token: ${run.token}`,
      `title: ${job.title}`,
      `requested by: ${job.requestedBy}`,
      job.schedule != null
        ? `cadence: ${describeSchedule(job.schedule)}`
        : job.everyMinutes === null
          ? "cadence: one-off"
          : `cadence: every ${job.everyMinutes} minutes`,
      // Read back by the teammate's model choice (see models.ts); keep the format.
      `effort: ${job.effort ?? DEFAULT_EFFORT}`,
      // The model this run started on, read back the same way, so a change in the console applies from the next run.
      ...(run.model ? [modelLine(run.model)] : []),
      job.requiresSignoff ? "sign-off: a human must approve the deliverable" : "sign-off: not required",
      describeKind(currentKind()),
      ...(run.mac ? [describeMac(run.mac)] : []),
      "",
      job.brief.trim(),
    ].join("\n"),
    job.feedback
      ? [
          "## Sent back for changes",
          job.feedback.trim(),
          "",
          "A person reviewed your last result and wants the changes above. Revise that work rather than starting over:",
          job.result === null
            ? "(no previous result was recorded)"
            : `${job.result.summary}\n\n${job.result.deliverable.slice(0, 2_000)}`,
        ].join("\n")
      : null,
    job.rewound
      ? [
          "## Rewound",
          `${job.rewound.by} took this job back to step ${job.rewound.index} on ${job.rewound.at.slice(0, 16).replace("T", " ")} UTC. The files this job owns are as they were at that step. Carry on from there; the steps after it were undone on purpose, so do not repeat them unless the brief still asks for them.`,
          ...(job.rewound.kept && job.rewound.kept.length > 0
            ? ["", "Already done and cannot be undone (do not do these again):", ...job.rewound.kept.map((line) => `- ${line}`)]
            : []),
        ].join("\n")
      : null,
    // A run that follows another on the same job continues it rather than starting over.
    journalOf(job).length > 0 ? renderJournal(journalOf(job)) : null,
    job.successCriteria.length > 0
      ? ["## Done means", ...job.successCriteria.map((item) => `- ${item}`)].join("\n")
      : null,
    [
      "## Working agreement",
      `Call job_brief with jobId "${job.id}" and runToken "${run.token}" first — it is the authoritative copy of this job, and it makes this session the job's run.`,
      "If a tool says this run no longer owns the job, stop: another run has it, and nothing more you do will count.",
      "Log each meaningful step with log_progress so the operator can follow along.",
      "Save anything worth keeping with save_artifact before you finish.",
      "If you are blocked on a decision only a human can make, ask_question instead of guessing.",
      "Close the job with finish_job. Do not report success you have not verified.",
    ].join("\n"),
  ];

  return sections.filter((section): section is string => section !== null).join("\n\n");
}
