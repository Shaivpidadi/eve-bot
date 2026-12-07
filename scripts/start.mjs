#!/usr/bin/env node
/**
 * `npm start`: a standalone Bot server.
 *
 * Two processes make one deployment: the agent that `eve build` wrote to
 * `.output/` (HQ, the Bots, the console API, and the schedule runner), and the
 * Next.js console, whose build rewrote `/eve/v1` and `/bot/v1` to the agent on
 * 127.0.0.1:4274 (`EVE_NEXT_PRODUCTION_PORT`, which must match at build time).
 * Since eve 0.82, `next start` starts that agent itself (`withEve`), with the
 * console's environment, and stops it when the console stops; starting a
 * second one here as well left two fighting for the port. So this script
 * prepares the environment (`.env`, saved settings, a build when one is due)
 * and starts the console. The agent stops the team's computer on the way out
 * and reattaches to it on the next start.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import nextEnv from "@next/env";

import { overlaySettings, savedSettings } from "./settings.mjs";

nextEnv.loadEnvConfig(process.cwd(), false);

// Settings saved in the console that the agent's build fixes (caps, where the
// computer runs) win over .env; a change since the last build rebuilds it.
const plan = savedSettings("plan");
overlaySettings(plan?.overlay);
// Saved secrets the server reads when it starts (the Postgres world's address): into its environment, never into a build.
for (const [name, value] of Object.entries(plan?.secrets ?? {})) process.env[name] = value;

const agentEntry = join(process.cwd(), ".output", "server", "index.mjs");

// A production server never builds the team computer's template on demand, and
// since eve 0.79 `eve build` makes it (a Docker image, minutes the first time,
// seconds after) and records it in .output/. A build made without it (such as
// `npm run build` with BOT_SKIP_SANDBOX_PREWARM=1) is built again here for a
// local computer. BOT_PREWARM_ON_START=0 skips that, for a host that
// provisions the template another way.
const prepared = join(process.cwd(), ".output", ".eve", "compile", "sandbox-prepared-artifacts.json");
const templateMissing = process.env.BOT_PREWARM_ON_START !== "0" && process.env.BOT_COMPUTER === "local" && !existsSync(prepared);

// In a container the agent builds here rather than in the image, because it
// decides a few things (which web search, which model endpoint) from the
// environment it starts with. BOT_BUILD_ON_START=1 asks for that; a missing
// build gets one either way.
const needed = process.env.BOT_BUILD_ON_START === "1" || !existsSync(agentEntry) || plan?.changed === true;
if (needed || templateMissing) {
  console.log(
    needed
      ? plan?.changed === true && existsSync(agentEntry)
        ? "[bot] Settings changed since the last build; building the agent again..."
        : "[bot] Building the agent..."
      : "[bot] Building the agent with the team computer's template...",
  );
  // A due build is the whole one (scripts/build.mjs: the agent, and the console, whose build
  // carries the engines' route and the saved settings); a missing template only needs the agent's.
  // Both run their tools' own entries with this Node (`.bin/*` are `.cmd` files on Windows).
  const built = needed
    ? spawnSync(process.execPath, [join(process.cwd(), "scripts", "build.mjs")], { stdio: "inherit" })
    : spawnSync(process.execPath, [join(process.cwd(), "node_modules", "eve", "bin", "eve.js"), "build"], { stdio: "inherit" });
  // scripts/build.mjs records what it used itself.
  if (built.status === 0) {
    if (!needed) savedSettings("record");
  } else if (needed) {
    console.error("[bot] The agent did not build; see above.");
    process.exit(built.status ?? 1);
  } else {
    // The build that is there still serves; only the computer is missing.
    console.error("[bot] Could not build the computer's template; see above. The first job will fail until it exists. Is Docker running?");
  }
}
if (!existsSync(agentEntry)) {
  console.error("[bot] No agent build at .output/. Run `npm run build` first.");
  process.exit(1);
}

const agentPort = process.env.EVE_NEXT_PRODUCTION_PORT?.trim() || "4274";
const consolePort = process.env.PORT?.trim() || "3000";
const host = process.env.HOST?.trim() || "0.0.0.0";

// NODE_ENV is what tells the agent it is serving rather than being developed:
// without it a server started here treats itself as a dev box and, with no
// console token set, leaves /bot/v1 open to anyone who can reach the port.
// A job whose run was lost to the restart (a rebuild strands it on a local
// Workflow world) is picked up by a sweep a minute after boot rather than by
// the daily tick. BOT_TICK_ON_START=off leaves it to the cron.
if (process.env.BOT_TICK_ON_START !== "off") {
  const token = process.env.BOT_CONSOLE_TOKEN?.trim() || process.env.BOT_CONSOLE_TOKENS?.split(",")[0]?.split("=")[0]?.trim();
  setTimeout(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${agentPort}/bot/v1/jobs/sweep`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(60_000),
      });
      const body = await response.json().catch(() => null);
      if (response.ok && body?.swept) console.log(`[bot] start sweep: ${body.due} due, ${body.dispatched} dispatched${body.stranded ? `, ${body.stranded} stranded by the restart` : ""}`);
      else if (!response.ok) console.warn(`[bot] start sweep: ${response.status}`);
    } catch (error) {
      console.warn(`[bot] start sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, 60_000).unref();
}

// The background worker, as a Vercel Daemon is on Vercel: the watchdog's work
// (due jobs, routines, teammates' notes, the outbox) every 30 seconds, so none
// of it waits for a console to be open. Settings → Background work pauses it or
// changes the pace; BOT_WORKER=off leaves it to the daily tick. The calls carry
// a secret made for this start and go to the agent itself, which also uses
// that address to call itself (BOT_PUBLIC_URL, unless set).
process.env.BOT_INTERNAL_SECRET ||= randomBytes(32).toString("base64url");
process.env.BOT_PUBLIC_URL ||= `http://127.0.0.1:${agentPort}`;
const workerOn = !/^(0|off|false|no)$/i.test(process.env.BOT_WORKER?.trim() ?? "");
if (workerOn) {
  process.env.BOT_WORKER = "on";
  let every = 30;
  const pass = async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${agentPort}/bot/v1/internal/tick`, {
        method: "POST",
        headers: { "x-bot-internal": process.env.BOT_INTERNAL_SECRET },
        signal: AbortSignal.timeout(120_000),
      });
      const body = await response.json().catch(() => null);
      if (response.ok && typeof body?.everySeconds === "number" && body.everySeconds >= 10) every = body.everySeconds;
    } catch {
      // The agent is still starting, or restarting: the next pass tries again.
    }
    setTimeout(pass, every * 1000).unref();
  };
  setTimeout(pass, 45_000).unref();
}

// The console, which starts the agent (above) with this environment.
const children = [
  spawn(process.execPath, [join(process.cwd(), "node_modules", "next", "dist", "bin", "next"), "start", "-H", host, "-p", consolePort], {
    stdio: "inherit",
    env: {
      ...process.env,
      // NODE_ENV is what tells the agent it is serving rather than being developed (see above).
      NODE_ENV: "production",
      EVE_NEXT_PRODUCTION_PORT: agentPort,
    },
  }),
];

// The charm's socket (docs/plan/charm.md, C4.2): Next.js cannot upgrade a
// connection here, so a small server on port 4275 (what the charm's boot
// check hands out, agent/lib/charm/ota.ts) takes the board's socket and talks
// to the agent over HTTP. The charm is optional: the server starts only once
// a charm is paired (asked of the agent every 30 seconds until one is), so a
// deployment without one never opens the port.
const tsxCli = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
const charmPaired = async () => {
  try {
    const response = await fetch(`http://127.0.0.1:${agentPort}/bot/v1/internal/charm`, {
      method: "POST",
      headers: { "x-bot-internal": process.env.BOT_INTERNAL_SECRET },
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok && (await response.json().catch(() => null))?.paired === true;
  } catch {
    return false;   // the agent is still starting
  }
};
const startCharm = () => {
  const charm = spawn(process.execPath, [tsxCli, join(process.cwd(), "scripts", "charm-server.ts"), "--hub", `http://127.0.0.1:${agentPort}`, "--port", "4275", "--host", host], {
    stdio: "inherit",
    env: process.env,
  });
  // The charm is extra: if its server stops, the console keeps running.
  charm.on("exit", (code, signal) => {
    if (!stopping) console.error(`[bot] The charm's socket server stopped (${signal ?? code}); the console keeps running.`);
  });
  process.once("exit", () => charm.exitCode === null && charm.kill("SIGTERM"));
};
if (existsSync(tsxCli)) {
  const watch = async () => {
    if (await charmPaired()) return startCharm();
    setTimeout(watch, 30_000).unref();
  };
  setTimeout(watch, 5_000).unref();
}

let stopping = false;

function stop(code, signal = "SIGTERM") {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill(signal);
  // The agent stops the team's computer before it exits; give it a moment.
  setTimeout(() => process.exit(code), 15_000).unref();
  let open = children.filter((child) => child.exitCode === null).length;
  if (open === 0) process.exit(code);
  for (const child of children) {
    child.once("exit", () => {
      open -= 1;
      if (open === 0) process.exit(code);
    });
  }
}

for (const child of children) {
  child.on("exit", (code, signal) => {
    if (stopping) return;
    console.error(`[bot] The console exited (${signal ?? code}); stopping.`);
    stop(code ?? 1);
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop(0, signal));
