#!/usr/bin/env node
/**
 * multi-clawd CLI — the friendly front door.
 *
 *   npx @drakon-systems/multi-clawd setup     guided setup wizard
 *   npx @drakon-systems/multi-clawd update    update to the latest version
 *   npx @drakon-systems/multi-clawd doctor    health check
 *   npx @drakon-systems/multi-clawd hermes    sync/diagnose Hermes credentials
 *   npx @drakon-systems/multi-clawd version   versions (CLI + installed plugin)
 *
 * (Installed globally via `npm i -g @drakon-systems/multi-clawd`, the same
 * commands are just `multi-clawd setup` / `multi-clawd update` / …)
 *
 * `update` wraps the whole upgrade dance — registry version check, the
 * ClawHub install (no automatic npm fallback), gateway restart, doctor. The
 * restart is only ever offered on a terminal: an unattended run defers it (#233).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, existsSync as existsSyncEarly } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline/promises";
import { describeOpenclawConfigError, multiClawdStateDir, openclawAgentsDir, openclawConfigPath } from "./_shared.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG = "@drakon-systems/multi-clawd";
const BOLD = process.stdout.isTTY ? "\x1b[1m" : "";
const DIM = process.stdout.isTTY ? "\x1b[2m" : "";
const RESET = process.stdout.isTTY ? "\x1b[0m" : "";

const [cmd, ...rest] = process.argv.slice(2);

function usage() {
  console.log(`
${BOLD}🦞 multi-clawd${RESET} — multi-account Claude failover for OpenClaw

  ${BOLD}setup${RESET}     guided setup wizard (accounts, pool, watchdog)
  ${BOLD}login${RESET}     log a configured account in (or re-auth it) — right dir, right env
  ${BOLD}account${RESET}   disable or enable a pool account (add --dry-run to preview)
  ${BOLD}explain${RESET}   your setup in plain English — accounts, pool, fallback chain
  ${BOLD}chain${RESET}     audit your model routing — what actually serves each turn
  ${BOLD}direct${RESET}    the direct anthropic/* route — status, or \`direct sync\` to store profiles
  ${BOLD}usage${RESET}     live usage per account from the provider — what is left, and what the pool will do
  ${BOLD}update${RESET}    update the plugin to the latest version
  ${BOLD}doctor${RESET}    health check (add --probe for live turns)
  ${BOLD}hermes${RESET}    sync or diagnose Hermes Agent's Anthropic credential pool
  ${BOLD}version${RESET}   show CLI + installed plugin versions

Run via npx (${DIM}npx ${PKG} <command>${RESET}) or install globally
(${DIM}npm i -g ${PKG}${RESET}) for a bare ${DIM}multi-clawd <command>${RESET}.
Run ${DIM}multi-clawd <command> --help${RESET} for a command's flags.
`);
}

// Per-command usage, printed for `<command> --help` / `-h` before anything is
// dispatched, so asking for help never reads config, runs checks, or starts the
// setup wizard. `hermes` is absent on purpose: it handles its own help.
//
// `flags` is the complete set each command accepts and is what
// rejectUnknownFlags checks against (#121), so a flag that is not in the help
// text is, by construction, not accepted. Keep `usage` and `flags` in step.
const COMMAND_HELP = {
  setup: {
    usage: "multi-clawd setup [--dry-run]",
    flags: ["--dry-run"],
    detail: "  Guided setup wizard (accounts, pool, watchdog).\n  --dry-run   preview the changes without writing anything",
  },
  login: {
    usage: "multi-clawd login [<id>]",
    flags: [],
    detail: "  Log a configured account in (or re-auth it). Without <id>, lists the\n  configured accounts to choose from.",
  },
  account: {
    usage: "multi-clawd account <enable|disable> <id> [--dry-run]",
    flags: ["--dry-run"],
    detail: "  Disable or enable a pool account.\n  --dry-run   preview the change without writing it",
  },
  explain: {
    usage: "multi-clawd explain [--json | --history [--since 7d|24h]]",
    flags: ["--json", "--history", "--since"],
    detail: "  Your setup in plain English: accounts, pool, fallback chain.\n  --json      machine-readable output\n  --history   recent pool events; --since limits the window",
  },
  chain: {
    usage: "multi-clawd chain [--raw]",
    flags: ["--raw"],
    detail: "  Audit your model routing: what actually serves each turn.\n  --raw       show session ids unmasked (do not paste the output into issues)",
  },
  direct: {
    usage: "multi-clawd direct [status | sync [--dry-run] [--yes] [--resync]]",
    flags: ["--dry-run", "--yes", "--resync"],
    detail: "  The direct anthropic/* route. Default is status.\n  sync        store profiles for the direct route\n  --dry-run   preview without writing\n  --yes       skip the confirmation prompt\n  --resync    refresh profiles that are already stored",
  },
  usage: {
    usage: "multi-clawd usage [--json]",
    flags: ["--json"],
    detail: "  Live usage per account from the provider: what is left, and what the\n  pool will do.\n  --json      machine-readable output",
  },
  update: {
    usage: "multi-clawd update",
    flags: [],
    detail: "  Update the plugin to the latest version.\n  The gateway restart is only offered on a terminal. An unattended run installs\n  and defers it: run `openclaw gateway restart` yourself when no turns are in flight.",
  },
  doctor: {
    usage: "multi-clawd doctor [--probe] [--probe-pool] [--verbose] [--raw] [--preflight]",
    flags: ["--probe", "--probe-pool", "--verbose", "--raw", "--preflight"],
    detail: "  Health check.\n  --probe       run one live turn per account plus one for the pool (spends real turns)\n  --probe-pool  with --probe: probe the pool ref only (one turn)\n  --verbose     show more detail (env: DOCTOR_VERBOSE=1)\n  --raw         show login emails and session ids unmasked (do not paste the output into issues; env: DOCTOR_RAW=1)\n  --preflight   plan the install-manifest strip (used before an update)",
  },
  version: {
    usage: "multi-clawd version",
    flags: [],
    detail: "  Show CLI and installed plugin versions.",
  },
};

if (Object.hasOwn(COMMAND_HELP, cmd) && rest.some((a) => a === "--help" || a === "-h")) {
  console.log(`\n${COMMAND_HELP[cmd].usage}\n\n${COMMAND_HELP[cmd].detail}\n`);
  process.exit(0);
}

// #121: a flag the command's help does not list is an error, not a no-op. It
// runs before anything is dispatched — before config is read and, for `setup`
// and `doctor`, before the sibling script is spawned — so a mistyped
// `--dry-run` can never turn a preview into a write. Only the exact spellings
// in `flags` pass: `--dry-run=yes` is as unknown as `--dryrun`. A flag's value
// (`--since 24h`) is not a flag and is left to the command. `hermes` is not in
// the table and keeps handling its own flags.
//
// Positional operands are not flags. `account <enable|disable> <id>` takes a
// required id and `login [<id>]` an optional one, and an account id is any
// non-empty string, so `-1` or `-x` is a valid id and must reach the handler
// exactly as it did before #121. The account id slot is always an operand. The
// optional login slot cannot be told from a mistyped flag without the config,
// so it is passed through here and `loginTargetIsFlag` decides once the
// configured ids are known (an exact id match always wins). The version
// aliases `--version`, `-v` and `-V` are the `version` command and are checked
// as such; a stray `--help`/`-h` after an alias is still ignored, as before.
const VERSION_ALIASES = ["--version", "-v", "-V"];

function operandIndex(command, args) {
  if (command === "account" && ["enable", "disable"].includes(args[0])) return 1;
  if (command === "login") return 0;
  return -1;
}

function loginTargetIsFlag(args) {
  const target = args[0];
  if (target === undefined || !target.startsWith("-") || target.length < 2) return false;
  let accounts = [];
  try {
    const cfg = JSON.parse(readFileSync(openclawConfigPath(), "utf8"));
    const list = cfg?.plugins?.entries?.["multi-clawd"]?.config?.accounts;
    if (Array.isArray(list)) accounts = list;
  } catch {
    // Unreadable config: `login` reports that itself; treat as a flag below.
  }
  return !accounts.some((a) => a && a.id === target);
}

function rejectUnknownFlags(command, args) {
  const isAlias = VERSION_ALIASES.includes(command);
  const name = isAlias ? "version" : command;
  if (!Object.hasOwn(COMMAND_HELP, name)) return;
  const { usage, flags } = COMMAND_HELP[name];
  const skip = operandIndex(name, args);
  const unknown = args.find((a, i) => {
    if (!a.startsWith("-") || a.length < 2 || flags.includes(a)) return false;
    if (isAlias && (a === "--help" || a === "-h")) return false;
    if (i === skip) return name === "login" ? loginTargetIsFlag(args) : false;
    return true;
  });
  if (unknown === undefined) return;
  console.error(`${name}: unknown flag '${unknown}'`);
  console.error(`usage: ${usage}`);
  process.exit(1);
}
rejectUnknownFlags(cmd, rest);

const { resolveInstallDir } = await import(join(__dirname, "_shared.mjs"));

function installedVersion(installPath) {
  const dir = installPath ?? resolveInstallDir();
  if (!dir) return undefined;
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

function trackedInstallRecord(uc) {
  let inspected;
  try {
    inspected = execFileSync("openclaw", ["plugins", "inspect", "multi-clawd", "--json"], {
      encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // Legacy OpenClaw may expose the install only in openclaw.json.
  }
  return uc.parseInstallRecord(inspected, readOpenclawConfigSync());
}

function latestVersion() {
  try {
    return execFileSync("npm", ["view", PKG, "version"], { encoding: "utf8", timeout: 15000 })
      .trim();
  } catch {
    return undefined;
  }
}

function haveOpenclaw() {
  try {
    execFileSync("openclaw", ["--version"], { stdio: "pipe", timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

function runSibling(script, args) {
  const r = spawnSync(process.execPath, [join(__dirname, script), ...args], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}

async function askYes(question, dflt = true) {
  if (!process.stdin.isTTY) return dflt;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${question} ${dflt ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
  rl.close();
  if (!a) return dflt;
  return a.startsWith("y");
}

/** Exit code for a Ctrl-C at an `update` question (128 + SIGINT). */
const UPDATE_CANCELLED = 130;
let updateInputEnded = false;
let updateInputWatched = false;

/**
 * One question on the `update` path (#233). Resolves to "yes", "no", "eof" or
 * "cancel". `askYes` above is left as it is for its other callers.
 *
 * - No terminal: no question is asked. The answer is `dflt`, as before, except
 *   for an `explicit` question, which is "no".
 * - `explicit` (the gateway-restart question): only `y` or `yes` (trimmed, any
 *   case) is a yes. A blank line, `yikes` and every other answer are "no". That
 *   is a terminal and an explicit affirmative answer; it is not proof that a
 *   person is present.
 * - Otherwise a blank line is `dflt` and an answer starting with `y` is a yes,
 *   as `askYes` does.
 * - End of input is "eof": never a yes and never a blank answer. Once input
 *   has ended, every later question in the same run answers "eof" at once
 *   without being asked. Text that was typed but not ended with a newline when
 *   input closed is not an answer either.
 * - Ctrl-C at the question (or SIGINT while it is open) is "cancel".
 */
function askOnUpdate(question, { dflt = true, explicit = false } = {}) {
  if (!process.stdin.isTTY) return Promise.resolve(!explicit && dflt ? "yes" : "no");
  if (!updateInputWatched) {
    updateInputWatched = true;
    // Registered before any readline interface, so it runs before readline's
    // own end handler flushes an unterminated line.
    process.stdin.once("end", () => {
      updateInputEnded = true;
    });
  }
  if (updateInputEnded || process.stdin.readableEnded || process.stdin.destroyed) {
    updateInputEnded = true;
    return Promise.resolve("eof");
  }
  return new Promise((settle) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      process.removeListener("SIGINT", onInterrupt);
      rl.close();
      settle(outcome);
    };
    const onInterrupt = () => finish("cancel");
    rl.on("line", (line) => {
      if (updateInputEnded) return finish("eof");
      const a = line.trim().toLowerCase();
      if (explicit) return finish(a === "y" || a === "yes" ? "yes" : "no");
      if (!a) return finish(dflt ? "yes" : "no");
      return finish(a.startsWith("y") ? "yes" : "no");
    });
    rl.on("SIGINT", onInterrupt);
    rl.on("close", () => {
      if (settled) return;
      updateInputEnded = true;
      finish("eof");
    });
    process.once("SIGINT", onInterrupt);
    rl.setPrompt(`${question} ${explicit || !dflt ? "[y/N]" : "[Y/n]"} `);
    rl.prompt();
  });
}

/**
 * Reads and discards whatever is waiting on a terminal's stdin, for at most
 * 100 ms. Resolves "waiting" when anything was there, "cancel" when Ctrl-C
 * arrived in the window (so the cancel row holds before the question exists),
 * else "clear". A key pressed in the instant after the question is printed
 * cannot be told from an answer, and a line typed without Enter stays in the
 * terminal's line buffer until it is ended.
 */
function discardPendingInput(windowMs = 100) {
  return new Promise((done) => {
    let outcome = "clear";
    const onData = () => {
      if (outcome === "clear") outcome = "waiting";
    };
    const onInterrupt = () => {
      outcome = "cancel";
    };
    process.stdin.on("data", onData);
    process.once("SIGINT", onInterrupt);
    process.stdin.resume();
    setTimeout(() => {
      process.stdin.removeListener("data", onData);
      process.removeListener("SIGINT", onInterrupt);
      process.stdin.pause();
      done(outcome);
    }, windowMs);
  });
}

/**
 * The one acceptance rule for the plugin's install record (#233), used before
 * the install and again at read-back, so a state that fails read-back can never
 * be reported as current on the next run.
 *
 * - `tracked`: OpenClaw holds a record. The version is read from the record's
 *   own `installPath` when it names one, else it is the record's `version`. An
 *   empty `installPath` counts as absent. Directory discovery is not consulted.
 * - `unreadable`: the record names an `installPath` and no version can be read
 *   there. The record's `version` is not used as a fallback.
 * - `invalid`: a version was read (from the `installPath` package file, or the
 *   record's own `version` when it has no `installPath`) and it is not a valid
 *   version. Never reported as current, never installed over.
 * - `untracked`: no record, but directory discovery found a plugin directory.
 *   Only reported when `discover` is set (before the install); a directory
 *   found by discovery confirms nothing about an install.
 * - `none`: no record (and, with `discover`, no directory either).
 *
 * This covers what the install record and the directory discovery in
 * _shared.mjs return. A link that lives outside discovery and has no record
 * looks the same as "not installed" here.
 */
function installState(uc, { discover }) {
  const record = trackedInstallRecord(uc);
  if (!record) {
    const dir = discover ? resolveInstallDir() : undefined;
    return dir ? { state: "untracked", dir } : { state: "none" };
  }
  // One validity rule for every version this function returns: it counts only
  // if `exactTargetVersion` returns it, the same rule that gates the install
  // target. A version that is present and fails it is "invalid", never current.
  const valid = (version) => uc.exactTargetVersion(version) === version;
  if (record.installPath) {
    const version = installedVersion(record.installPath);
    if (typeof version !== "string" || !version) return { state: "unreadable", record };
    return valid(version) ? { state: "tracked", record, version } : { state: "invalid", record, version };
  }
  if (record.version && !valid(record.version)) return { state: "invalid", record, version: record.version };
  return { state: "tracked", record, version: record.version };
}

/** This package's own version (the CLI half). */
/**
 * Why a `dist/` import failed, in the user's terms.
 *
 * The bare "reinstall the package" message was wrong in the one case that
 * actually happens: this CLI installs globally, `openclaw` is a peerDependency,
 * and on a box where the peer is not resolvable from this directory a perfectly
 * complete build still throws ERR_MODULE_NOT_FOUND. Reinstalling cannot fix
 * that, so "reinstall the package" sends people in circles — it did, on a Mac,
 * 18 Aug 2026. Check the file exists first, then report the real cause.
 */
function distFailure(cmd, mod, err) {
  const path = resolve(__dirname, "..", "dist", mod);
  if (!existsSyncEarly(path)) {
    return `${cmd}: built dist/${mod} is missing — reinstall the package.`;
  }
  const missingPeer = /Cannot find package '([^']+)'/.exec(String(err?.message ?? ""));
  if (missingPeer) {
    const peer = missingPeer[1];
    return [
      `${cmd}: dist/${mod} is present but cannot load — the "${peer}" package is not`,
      `resolvable from this install (${resolve(__dirname, "..")}).`,
      `Install "${peer}" globally alongside this CLI, or run the CLI with npx from a`,
      `directory where "${peer}" resolves.`,
    ].join("\n  ");
  }
  return `${cmd}: dist/${mod} failed to load — ${err?.message ?? err}`;
}

function cliVersion() {
  return JSON.parse(readFileSync(resolve(__dirname, "..", "package.json"), "utf8")).version;
}

/**
 * Skew advice for the current install, or undefined when the two halves agree.
 * Loads the pure classifier from dist; stays silent if dist is unavailable so
 * a missing build can never turn an informational note into a hard failure.
 */
async function cliSkewNote(cli = cliVersion(), plugin = installedVersion()) {
  try {
    const uc = await import(resolve(__dirname, "..", "dist", "update-core.js"));
    return uc.formatCliSkew({
      cliVersion: cli,
      pluginVersion: plugin,
      installKind: uc.detectCliInstallKind(resolve(__dirname, "..")),
      pkg: PKG,
    });
  } catch {
    return undefined;
  }
}


/** The OpenClaw config as parsed JSON, or undefined when unreadable. */
function readOpenclawConfigSync() {
  try {
    return JSON.parse(readFileSync(openclawConfigPath(), "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The OpenClaw config for a command that cannot run without it (#106). On any
 * read or parse failure, prints the one shared diagnostic — resolved path,
 * what is wrong, next step — on stderr and exits 1. Read-only: never creates
 * or repairs the file.
 */
async function requireOpenclawConfig(command) {
  const path = openclawConfigPath();
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    console.error(`${command}: ${describeOpenclawConfigError(err, path)}`);
    process.exit(1);
  }
}

/**
 * Everything the direct-route surfaces need, loaded from dist. None of these
 * modules import the `openclaw` peer, so they load from a global install.
 * Returns undefined when no account mentions `direct` — callers then print
 * nothing new (the compatibility contract).
 */
async function loadDirect(config) {
  const pc = config?.plugins?.entries?.["multi-clawd"]?.config ?? {};
  const accounts = Array.isArray(pc.accounts) ? pc.accounts : [];
  if (!accounts.some((a) => a && a.direct !== undefined && a.direct !== false)) return undefined;
  let dr, ds, rep, run, shim, hist;
  try {
    dr = await import(resolve(__dirname, "..", "dist", "direct-route.js"));
    ds = await import(resolve(__dirname, "..", "dist", "direct-sync.js"));
    rep = await import(resolve(__dirname, "..", "dist", "direct-report.js"));
    run = await import(resolve(__dirname, "..", "dist", "openclaw-runner.js"));
    shim = await import(resolve(__dirname, "..", "dist", "shim-core.js"));
    hist = await import(resolve(__dirname, "..", "dist", "history.js"));
  } catch (err) {
    console.error(distFailure("direct", "direct-report.js", err));
    process.exit(1);
  }
  const { readFileSync: rf } = await import("node:fs");
  const stateDir = multiClawdStateDir();
  const pool = pc.pool;
  const directRoute = pc.directRoute ?? {};
  const agents = Array.isArray(directRoute.agents) && directRoute.agents.length > 0 ? directRoute.agents : ["main"];
  const configOrder = Array.isArray(config?.auth?.order?.anthropic) ? config.auth.order.anthropic : undefined;
  const readHealth = (id) => {
    try {
      return shim.parseStoredState(rf(join(stateDir, `${id}.json`), "utf8"));
    } catch {
      return undefined;
    }
  };
  let sticky;
  try {
    sticky = JSON.parse(rf(join(stateDir, "direct-order.sticky.json"), "utf8"));
  } catch {
    /* none */
  }
  const runner = run.createOpenclawRunner(directRoute.openclawCommand ?? "openclaw");
  const healthOptions = {
    utilizationThreshold: pool?.utilizationThreshold,
    weeklyUtilizationThreshold: pool?.weeklyUtilizationThreshold,
    staleAfterMs: pool?.staleAfterMs,
    rotateOnOverage: pool?.rotateOnOverage,
  };
  const gather = (agentId, opts = {}) =>
    rep.gatherDirectStatus({
      accounts,
      poolAccounts: pool?.accounts ?? [],
      agentId,
      runner,
      readHealth,
      healthOptions,
      configOrder,
      sticky,
      minDwellMs: pool?.minDwellMs,
      strategy: pool?.strategy,
      readHistory: () => { try { return hist.readHistory(join(stateDir, hist.HISTORY_FILE)); } catch { return []; } },
      spreadWindowMs: pool?.spreadWindowMs,
      nowMs: Date.now(),
      ...opts,
    });
  return { dr, ds, rep, runner, accounts, pool, directRoute, agents, configOrder, readHealth, gather, healthOptions, sticky };
}

/**
 * `direct` — status (default) or `direct sync`: store each opted-in account's
 * setup-token as an OpenClaw `anthropic` profile through OpenClaw's own CLI
 * (secrets apply for refs — no copy; paste-token on stdin for files), then
 * put every managed agent's order in pool-health order right away instead of
 * waiting for the gateway's next tick.
 */
async function direct(args = []) {
  const { readFileSync: rf, mkdtempSync, writeFileSync, rmSync, statSync } = await import("node:fs");
  const { homedir, tmpdir } = await import("node:os");
  const config = await requireOpenclawConfig("direct");
  const ctx = await loadDirect(config);
  const sub = args.find((a) => !a.startsWith("--")) ?? "status";
  console.log(`\n${BOLD}🦞 multi-clawd — direct anthropic/* route${RESET}\n`);
  if (!ctx) {
    console.log("  Not configured: no account sets `direct`, so anthropic/* turns use OpenClaw's own");
    console.log("  anthropic profiles and the pool steers CLI turns only. See the README (\"Direct route\").\n");
    return;
  }
  if (sub === "sync") {
    const dryRun = args.includes("--dry-run");
    const resync = args.includes("--resync");
    const { members, problems } = ctx.dr.collectDirectMembers(ctx.accounts, ctx.pool?.accounts ?? []);
    for (const p of problems) console.log(`  ⚠️  ${p.accountId}: skipped — ${p.reason}`);
    if (members.length === 0) {
      console.log("  nothing to sync.\n");
      process.exit(problems.length > 0 ? 1 : 0);
    }
    const agentId = ctx.agents[0];
    if (!dryRun && !args.includes("--yes")) {
      console.log(`  Will store missing anthropic profiles for agent ${agentId}${resync ? " (and re-store existing ones)" : ""}:`);
      for (const m of members) console.log(`    ${m.accountId} → ${m.profileId}  (${ctx.rep.describeDirectSource(m)})`);
      console.log(`  ${DIM}Refs are stored as SecretRefs (secrets apply — the token is never copied). Token files go`);
      console.log(`  through paste-token on stdin; OpenClaw also records those in its config (auth.profiles/auth.order).${RESET}`);
      if (!(await askYes("  Proceed?"))) return;
    }
    const expand = (p) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
    const { results, listError } = await ctx.ds.syncDirectProfiles({
      members,
      agentId,
      runner: ctx.runner,
      resync,
      dryRun,
      readTokenFile: (p) => {
        const abs = expand(p);
        const mode = statSync(abs).mode & 0o777;
        if (mode & 0o077) console.log(`  ⚠️  ${abs} is mode ${mode.toString(8)} — chmod 600 it.`);
        return rf(abs, "utf8");
      },
      writePlanFile: (plan) => {
        const dir = mkdtempSync(join(tmpdir(), "multi-clawd-plan-"));
        const path = join(dir, "plan.json");
        writeFileSync(path, JSON.stringify(plan, null, 2), { mode: 0o600 });
        return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
      },
    });
    if (listError) {
      console.error(`  ❌ could not read OpenClaw's anthropic profiles: ${listError}`);
      process.exit(1);
    }
    const icon = { present: "✅", adopted: "✅", stored: "✅", "would-store": "📝", "adopt-missing": "❌", failed: "❌" };
    for (const r of results) {
      console.log(`  ${icon[r.action] ?? "•"} ${r.accountId} → ${r.profileId}: ${r.action}${r.detail ? ` (${r.detail})` : ""}`);
    }
    const failed = results.filter((r) => r.action === "failed" || r.action === "adopt-missing");
    if (!dryRun && ctx.directRoute.manageOrder !== false) {
      for (const agent of ctx.agents) {
        const status = await ctx.gather(agent, { skipCooldowns: true });
        if (!status || status.errors.length > 0) {
          console.log(`  ⚠️  agent ${agent}: order not checked (${status?.errors.join("; ") ?? "no status"})`);
          continue;
        }
        if (!status.pendingOrder) {
          console.log(`  ✅ agent ${agent}: anthropic order already in pool-health order`);
          continue;
        }
        const r = await ctx.runner(ctx.ds.orderSetArgs(agent, status.pendingOrder), { timeoutMs: 60000 });
        console.log(
          r.code === 0
            ? `  ✅ agent ${agent}: anthropic order → ${status.pendingOrder.join(" → ")}`
            : `  ❌ agent ${agent}: order set ${ctx.ds.safeCliError(r)}`,
        );
        if (r.code !== 0) failed.push({ action: "failed" });
      }
    }
    console.log("");
    process.exit(failed.length > 0 ? 1 : 0);
  }
  // status
  const ec = await import(resolve(__dirname, "..", "dist", "explain-core.js"));
  let problems = 0;
  for (const agent of ctx.agents) {
    const status = await ctx.gather(agent);
    if (!status) continue;
    console.log(`${DIM}agent ${agent}${RESET}`);
    console.log(ec.renderDirectSection(status.explain, Date.now()).join("\n"));
    for (const v of status.verdicts) console.log(`  health ${v.accountId}: ${v.verdict}`);
    if (status.pendingOrder) {
      console.log(`  ⏳ pending order (the gateway applies it within a minute, or run \`multi-clawd direct sync\`):`);
      console.log(`     ${status.pendingOrder.join(" → ")}`);
    }
    for (const e of status.errors) {
      problems++;
      console.log(`  ⚠️  ${e}`);
    }
    problems += status.explain.problems.length + status.explain.members.filter((m) => m.stored === false).length;
    console.log("");
  }
  process.exit(problems > 0 ? 1 : 0);
}

/**
 * `chain` — one place that answers "what actually serves my turns, and does it
 * match what I meant?".
 *
 * Every routing fault this project has hit was config that no longer matched
 * intent: a per-agent chain shadowing the defaults, sessions pinned off-pool,
 * allowlist rungs naming retired providers. Each was individually invisible and
 * each defeated cross-account failover — the entire point of the product. The
 * audits already existed for doctor; this gives them a home where the fix is
 * printed next to the finding.
 */
async function chain(args = []) {
  const { readFileSync: rf, existsSync, readdirSync } = await import("node:fs");
  const raw = args.includes("--raw");

  let ca;
  try {
    ca = await import(resolve(__dirname, "..", "dist", "chain-audit.js"));
  } catch (err) {
    console.error(distFailure("chain", "chain-audit.js", err));
    process.exit(1);
  }

  const config = await requireOpenclawConfig("chain");

  const pc = config?.plugins?.entries?.["multi-clawd"]?.config ?? {};
  const poolId = pc.pool?.id?.trim() || (pc.pool ? "clawd" : undefined);
  const chainCfg = config?.agents?.defaults?.model;
  // v1.9: anthropic/* is pooled when the direct route serves two accounts.
  let directPooled = false;
  try {
    const dr = await import(resolve(__dirname, "..", "dist", "direct-route.js"));
    directPooled = dr.directRoutePools(Array.isArray(pc.accounts) ? pc.accounts : [], pc.directRoute);
  } catch {
    /* older dist: no direct route */
  }

  console.log(`\n${BOLD}🦞 multi-clawd — model routing${RESET}\n`);

  console.log(`${BOLD}DEFAULT CHAIN${RESET}  ${DIM}(agents.defaults.model)${RESET}`);
  const rungs = [chainCfg?.primary, ...(chainCfg?.fallbacks ?? [])].filter(
    (r) => typeof r === "string",
  );
  if (rungs.length === 0) console.log("  (none configured)");
  rungs.forEach((r, i) => {
    const pooled = poolId && r.startsWith(`${poolId}/`);
    const directRung = directPooled && /^anthropic\//i.test(r);
    console.log(
      `  ${i + 1}. ${r}${pooled ? `  ${DIM}→ pooled${RESET}` : directRung ? `  ${DIM}→ pooled (direct route)${RESET}` : ""}`,
    );
  });
  console.log("");

  let problems = 0;
  const section = (title, findings, renderRef) => {
    if (findings.length === 0) return;
    console.log(`${BOLD}${title}${RESET}`);
    for (const f of findings) {
      const icon = f.severity === "warn" ? "⚠️ " : "ℹ️ ";
      if (f.severity === "warn") problems++;
      console.log(`  ${icon} ${renderRef(f)}`);
      console.log(`      ${DIM}${f.reason}${RESET}`);
    }
    console.log("");
  };

  section("AGENTS WITH THEIR OWN CHAIN", ca.auditChainShadowing(config), (f) =>
    `${f.surface} → ${f.ref}`,
  );

  const configFindings = ca.auditEffectiveChain(config, poolId, { directPooled });
  section(
    "OFF-POOL REFERENCES",
    configFindings.filter((f) => f.severity === "warn"),
    (f) => `${f.surface}: ${f.ref}`,
  );
  const notes = configFindings.filter((f) => f.severity === "note");
  if (notes.length > 0) {
    console.log(
      `${DIM}  (${notes.length} allowlist entr${notes.length === 1 ? "y" : "ies"} name a non-pool Claude ref — registered, not a live tier)${RESET}\n`,
    );
  }

  // Session pins, across every agent's session store (2026.8.x SQLite database
  // or the older sessions.json — src/session-store.ts owns the where/how).
  const sessionFindings = [];
  const agentsDir = openclawAgentsDir();
  try {
    const store = await import(resolve(__dirname, "..", "dist", "session-store.js"));
    for (const agent of readdirSync(agentsDir)) {
      const location = store.locateSessionStore(join(agentsDir, agent));
      if (!location) continue;
      const read = await store.readSessionStore(location);
      if (!read.entries) {
        console.log(`${DIM}  (session store ${location.path} not audited: ${read.error} — see doctor)${RESET}`);
        continue;
      }
      sessionFindings.push(...ca.auditSessionOverrides(read.entries, Boolean(poolId), { directPooled }));
    }
  } catch {
    /* no agents dir, or dist not built — doctor reports install health */
  }
  section("SESSION PINS", sessionFindings, (f) =>
    raw ? f.surface : f.surface.replace(/^session (.*)$/, (_, k) => `session ${ca.maskSessionKey(k)}`),
  );

  if (problems === 0) {
    console.log(`✅ routing is consistent — every live Claude tier goes through the pool.\n`);
  } else {
    console.log(
      `${problems} thing${problems === 1 ? "" : "s"} to look at. ${DIM}Session ids are masked; --raw shows them in full.${RESET}\n`,
    );
  }
}

async function update() {
  let uc;
  try {
    uc = await import(resolve(__dirname, "..", "dist", "update-core.js"));
  } catch (err) {
    console.error(distFailure("update", "update-core.js", err));
    process.exit(1);
  }
  console.log(`\n${BOLD}🦞 multi-clawd update${RESET}\n`);
  if (!haveOpenclaw()) {
    console.error("  ❌ the `openclaw` CLI is not on PATH — install OpenClaw first.");
    process.exit(1);
  }
  // What is installed is decided by the install record OpenClaw holds, under
  // the same rule the read-back below uses (installState). Three states stop
  // here, before the registry is asked and before anything is changed.
  const before = installState(uc, { discover: true });
  const changedNothing = "`update` has changed nothing: no install, no gateway restart, no watchdog change.";
  if (before.state === "untracked") {
    console.error(`  ❌ a plugin directory was found at ${before.dir}, but OpenClaw returned no install record for it.`);
    console.error("    The install is unverified: a directory found on disk does not say what OpenClaw loads.");
    console.error(`    ${changedNothing}`);
    console.error("    Run `multi-clawd doctor` to check the install.");
    process.exit(1);
  }
  const source = before.record;
  if (source && source.source !== "clawhub" && source.source !== "npm") {
    const tracked = (before.state === "tracked" || before.state === "invalid") && before.version ? `v${before.version}` : "version not readable";
    console.error(`  ❌ this plugin is tracked as a \`${source.source}\` install (${tracked}).`);
    console.error("    `update` only manages ClawHub installs.");
    console.error(`    ${changedNothing}`);
    process.exit(1);
  }
  if (before.state === "unreadable") {
    console.error(`  ❌ the install record points at ${source.installPath}, and that path cannot be read (no package version found there).`);
    console.error(`    ${changedNothing}`);
    console.error("    Run `multi-clawd doctor` to check the install.");
    process.exit(1);
  }
  if (before.state === "invalid") {
    console.error(`  ❌ the install record names a version that is not a valid version: ${before.version}`);
    console.error(`    ${changedNothing}`);
    console.error("    Run `multi-clawd doctor` to check the install.");
    process.exit(1);
  }
  const installed = before.version;
  process.stdout.write(`  checking registry… `);
  const latest = latestVersion();
  console.log(latest ? `latest is v${latest}` : "unreachable");
  const banner = uc.formatUpdateBanner({ installed, latest });
  const action = uc.decideUpdateAction({ installed, latest });
  console.log(`  ${action === "up-to-date" ? "✅" : action === "unknown" ? "⚠️ " : "⬆️ "} ${banner}\n`);
  const migrating = action === "up-to-date" && source?.source === "npm";
  if (action === "up-to-date" && !migrating) return;
  if (migrating) console.log("  This plugin is tracked as an npm install. Reinstalling from ClawHub clears OpenClaw's npm source caution.\n");
  if (action === "unknown") {
    console.log("  Check your network and try again.");
    process.exit(1);
  }
  const targetVersion = migrating ? installed : latest;
  if (!uc.exactTargetVersion(targetVersion)) {
    console.error("  ❌ cannot install: no valid exact target version is available.");
    process.exit(1);
  }
  const installAnswer = await askOnUpdate(`  ${migrating ? "Reinstall from ClawHub" : action === "install" ? "Install" : "Update"} now?`);
  if (installAnswer === "cancel") {
    console.error("\n  ✋ cancelled — nothing was installed.");
    process.exit(UPDATE_CANCELLED);
  }
  if (installAnswer === "eof") console.log("\n  ⏸ no answer received (input ended) — nothing was installed.");
  if (installAnswer !== "yes") return;
  const argv = uc.clawhubInstallArgs(PKG, targetVersion);
  console.log(`\n  ${DIM}openclaw ${argv.join(" ")}${RESET}`);
  // One ClawHub attempt with stdin, stdout and stderr all on the terminal, so
  // OpenClaw's interactive install prompts (capability consent, policy-warning
  // acknowledgement) keep their TTY. There is no automatic npm fallback (#216,
  // #240): any failure stops here, before npm and before any gateway restart.
  const result = spawnSync("openclaw", argv, { stdio: "inherit" });
  if (result.status !== 0 || result.signal || result.error) {
    if (result.error) console.error(`\n  ${result.error.message}`);
    console.error("\n  ❌ ClawHub install failed — see output above. npm was not tried and the gateway was not restarted.");
    console.error("  Read the failure first. Only once you have confirmed that ClawHub cannot serve this exact version, retry by hand from npm:");
    console.error(`    ${uc.manualNpmInstallCommand(PKG, targetVersion)}`);
    console.error("  Never switch to npm after an archive-verification, integrity, security, policy or trust failure, or after an interruption.");
    process.exit(result.status && result.status > 0 ? result.status : 1);
  }
  // The install command exiting 0 does not say which version is on disk, so the
  // install record is read back before anything below names a version. From
  // here on the run names one version only: the one it asked for.
  //
  // The confirmation rests on the record OpenClaw holds after the install and
  // on nothing else. A plugin directory found by discovery proves nothing about
  // this install, so there is no discovery here: no record is not confirmed.
  // The version comes from the record's own installPath when it has one, else
  // from the record's version (installState, the same rule as before the
  // install). The record must also say `clawhub`: a record still showing
  // another source means the ClawHub install did not take, which is the only
  // check a same-version npm → ClawHub migration can fail.
  const after = installState(uc, { discover: false });
  let notConfirmed;
  if (after.state === "none") {
    notConfirmed = `requested v${targetVersion}, but the install record could not be read: OpenClaw returned no record for the plugin after the install`;
  } else if (after.state === "unreadable") {
    notConfirmed = `requested v${targetVersion}, but the install record points at ${after.record.installPath}, and that path cannot be read`;
  } else if (after.state === "invalid") {
    notConfirmed = `requested v${targetVersion}, but the install record names a version that is not a valid version: ${after.version}`;
  } else if (after.version !== targetVersion) {
    notConfirmed = `requested v${targetVersion}, but the install record ${after.version ? `shows v${after.version}` : "names no version that could be read"}`;
  } else if (after.record.source !== "clawhub") {
    notConfirmed = `the install record still shows source \`${after.record.source}\`, not \`clawhub\``;
  }
  if (notConfirmed) {
    console.error(`\n  ❌ install not confirmed — ${notConfirmed}.`);
    console.error("    The gateway was not restarted and the watchdog was left as it is.");
    console.error("    Run `multi-clawd doctor` to check the install.");
    process.exit(1);
  }
  // A restart interrupts every running turn, so it needs a terminal and an
  // explicit affirmative answer (#233). Without a terminal there is nothing to
  // answer — and the caller may itself be a turn running on this gateway — so
  // the restart is deferred, never defaulted to yes. Input piped to stdin is
  // not an answer, and on a terminal only `y` or `yes` restarts: a blank line
  // and every other answer are "no".
  let restartAccepted = false;
  let restartFailure;
  if (!process.stdin.isTTY) {
    console.log("\n  ⏸ gateway restart deferred — this run has no terminal, and a restart interrupts running turns");
    console.log("    (including an assistant or script that started this update).");
    console.log(`    v${targetVersion} is installed but not loaded. When no turns are in flight, run`);
    console.log("    `openclaw gateway restart` yourself from a terminal.");
  } else {
    // Input that reached stdin before the question is printed (keys typed while
    // the install ran) is never an answer. If any was waiting it is thrown away
    // and the question is not asked in this run.
    const early = await discardPendingInput();
    const restartAnswer = early === "cancel" ? "cancel" : early === "waiting"
      ? "early-input"
      : await askOnUpdate("\n  Restart the gateway to load it? (briefly interrupts running turns)", { explicit: true });
    if (restartAnswer === "cancel") {
      // A cancel stops the run here: no watchdog step, no doctor, no child
      // process after the question.
      console.error(`\n  ✋ cancelled — this update did not load the new version: v${targetVersion} is installed, the gateway was not restarted and the remaining checks were skipped.`);
      process.exit(UPDATE_CANCELLED);
    }
    if (restartAnswer === "yes") {
      restartAccepted = true;
      const r = spawnSync("openclaw", ["gateway", "restart"], { stdio: "inherit" });
      if (r.error) restartFailure = `could not be started: ${r.error.code ?? r.error.message}`;
      else if (r.signal) restartFailure = `ended by ${r.signal}`;
      else if (r.status !== 0) restartFailure = `exit ${r.status}`;
      if (restartFailure) console.log(`  ⚠ gateway restart failed (${restartFailure}) — continuing with the remaining checks.`);
    } else {
      // End of input is a plain "no": the run finishes on the declined path.
      if (restartAnswer === "eof") console.log("\n  ⏸ no answer received (input ended) — the gateway was not restarted.");
      if (restartAnswer === "early-input") console.log("\n  ⏸ input was already waiting before the question, so it was not taken as an answer — the gateway was not restarted.");
      console.log("  ⏳ remember: the new version loads on the next gateway restart.");
    }
  }
  // Repairing a watchdog unit reloads it, and a reloaded watchdog can restart
  // the gateway on its own: launchd runs a loaded unit at once (RunAtLoad), and
  // a watchdog run restarts the gateway when an eviction is pending and it sees
  // no turn in flight. That is only acceptable in a run where the restart
  // question just above got an explicit yes on a terminal. In every other run
  // (no terminal, declined, blank, any other answer, end of input) nothing is
  // written and no scheduler command runs: a unit that needs repair is reported
  // and left exactly as it is, and a healthy unit's launcher is not refreshed
  // either (#233). After a failed restart the repair still runs: the operator
  // said yes to an interruption on a terminal, which is the consent it needs.
  await healWatchdogUnit({ repair: restartAccepted });
  // Order (#233): watchdog step, direct sync offer, doctor from this run's own
  // files, exit code decided, and only then the CLI update offer, because
  // `npm i -g` replaces the directory doctor.mjs is spawned from.
  let syncAnswer;
  try {
    syncAnswer = await offerDirectSync();
  } catch (err) {
    console.log(`  ⚠ the direct-sync step did not finish (${firstLine(err)}) — continuing with the health check.`);
  }
  if (syncAnswer === "cancel") {
    console.error("\n  ✋ cancelled at the direct-sync question — the health check was skipped.");
    process.exit(UPDATE_CANCELLED);
  }
  console.log(`\n${BOLD}  health check${RESET}`);
  const doc = spawnSync(process.execPath, [join(__dirname, "doctor.mjs")], { stdio: "inherit" });
  // An accepted restart whose command failed is reported as unverified, not as
  // a deferral and not as "not loaded": the command may have restarted the
  // gateway before it failed. The run exits non-zero so a caller can tell.
  const reportRestartFailure = () => {
    console.error(`\n  ❌ the gateway restart failed (${restartFailure}). v${targetVersion} is installed, but it is not known`);
    console.error("    whether the new version is loaded: the gateway may be down, still running the old");
    console.error("    version, or already running the new one. Check the gateway before restarting again.");
  };
  let exitCode = 0;
  if (doc.error || doc.signal || doc.status === null) {
    // Doctor ended by a signal or could not be started: it reported nothing,
    // so this is not "doctor found problems".
    const why = doc.error ? `could not be started: ${doc.error.code ?? doc.error.message}` : `ended by ${doc.signal ?? "a signal"}`;
    console.log(`\n  ⚠ doctor did not finish (${why}) — the health check has no result.`);
    console.log("    Run `multi-clawd doctor` yourself to get one.");
    if (restartFailure) reportRestartFailure();
    exitCode = 1;
  } else if (doc.status !== 0) {
    console.log("\n  ⚠ doctor found problems — see above.");
    console.log(`    If it flagged the watchdog: repairing it through ${BOLD}npx ${PKG} setup${RESET} reloads the watchdog,`);
    console.log("    and that can restart the gateway at once. Setup's repair question takes a blank answer as yes.");
    console.log("    Wait until no turns are in flight, then run setup from a terminal and answer on purpose.");
    console.log("    Running `update` again does not repair the unit once the install is current.");
    if (restartFailure) reportRestartFailure();
    exitCode = doc.status;
  } else if (restartFailure) {
    reportRestartFailure();
    exitCode = 1;
  } else {
    console.log(restartAccepted ? `\n  ✅ done — now on v${targetVersion}` : `\n  ✅ done — v${targetVersion} installed; it loads on the next gateway restart`);
  }
  // The CLI update never changes an exit code that is already non-zero. A
  // Ctrl-C at its question is the one case that turns a zero into non-zero.
  let cliAnswer;
  try {
    cliAnswer = await offerCliSelfUpdate(uc);
  } catch (err) {
    console.log(`  ⚠ the CLI update step did not finish (${firstLine(err)}).`);
  }
  if (cliAnswer === "cancel" && exitCode === 0) exitCode = UPDATE_CANCELLED;
  if (exitCode !== 0) process.exit(exitCode);
}

/** The first line of an error, for a one-line report. */
function firstLine(err) {
  return String(err?.message ?? err).split("\n")[0].slice(0, 160);
}

/**
 * v1.9: when any account opts into the direct route, store any profile that
 * is missing and bring the order into health order as part of the update —
 * the same `direct sync` the operator can run on its own. Skipped silently
 * when nothing is configured, so updates for CLI-only users are unchanged.
 */
async function offerDirectSync() {
  const config = readOpenclawConfigSync();
  const accounts = config?.plugins?.entries?.["multi-clawd"]?.config?.accounts ?? [];
  if (!accounts.some((a) => a && a.direct !== undefined && a.direct !== false)) return;
  // Only `update` calls this, so it uses the update-path question: end of
  // input skips the sync, and a Ctrl-C is handed back to the caller.
  const answer = await askOnUpdate("\n  Sync direct-route (anthropic/*) profiles and order now?");
  if (answer === "cancel") return answer;
  if (answer !== "yes") {
    console.log(`  ${DIM}Skipped — run \`multi-clawd direct sync\` when you're ready.${RESET}`);
    return answer;
  }
  const r = spawnSync(process.execPath, [join(__dirname, "cli.mjs"), "direct", "sync", "--yes"], { stdio: "inherit" });
  if (r.status !== 0) console.log("  ⚠ direct sync reported problems — see above (`multi-clawd direct` for status).");
  return answer;
}

/**
 * `update` upgrades the PLUGIN; this finishes the job by offering to upgrade
 * the CLI too, so "update" means what a user reasonably assumes it means.
 *
 * Runs LAST in the update flow on purpose, after the doctor and after the exit
 * code is decided: `npm i -g` replaces this package's own directory, so nothing
 * may dynamically import or spawn from it afterwards. Skipped
 * silently when the halves already agree, and never forced — a global install
 * can need permissions we shouldn't assume, and npx users have nothing to
 * update at all.
 */
async function offerCliSelfUpdate(uc) {
  const cli = cliVersion();
  const plugin = installedVersion();
  if (uc.classifyCliSkew({ cliVersion: cli, pluginVersion: plugin }) !== "cli-behind") return;

  const kind = uc.detectCliInstallKind(resolve(__dirname, ".."));
  const fix = uc.cliUpdateCommand(kind, PKG);
  console.log(
    `\n  ⚠️  Your ${BOLD}multi-clawd${RESET} command is v${cli} but the plugin is now v${plugin}.`,
  );
  console.log(
    `     ${DIM}doctor and setup run from the command, so they'd report on the new plugin using old logic.${RESET}`,
  );

  if (kind !== "global") {
    console.log(`     Bring it up to date with: ${BOLD}${fix}${RESET}`);
    return;
  }
  // Only `update` calls this, so it uses the update-path question: end of
  // input and a Ctrl-C both skip the CLI update; the caller decides the exit.
  const answer = await askOnUpdate(`     Update the command now? (${fix})`);
  if (answer !== "yes") {
    console.log(`${answer === "cancel" ? "\n" : ""}     ${DIM}Skipped — run \`${fix}\` when you're ready.${RESET}`);
    return answer;
  }
  const r = spawnSync("npm", ["i", "-g", `${PKG}@latest`], { stdio: "inherit" });
  if (r.status === 0) {
    console.log(`  ✅ command updated — the new version applies from your next run.`);
  } else {
    console.log(`  ⚠ that failed (permissions?) — run it yourself: ${BOLD}${fix}${RESET}`);
  }
  return answer;
}

/**
 * Self-heal the scheduled watchdog after an update: see _watchdog-heal.mjs.
 * Never fatal.
 */
async function healWatchdogUnit({ repair }) {
  try {
    const wds = await import(resolve(__dirname, "..", "dist", "watchdog-schedule.js"));
    const { healWatchdogUnits } = await import("./_watchdog-heal.mjs");
    healWatchdogUnits(wds, { repair });
  } catch (err) {
    // Best-effort, but never silent: a unit may not have been looked at.
    console.log(`  ⚠ the watchdog step did not finish (${firstLine(err)}) — some units may not have been checked.`);
  }
}

/** `explain` — gather config + live health, render the plain-English view. */
async function explain(args = []) {
  let historySince;
  const asJson = args.length === 1 && args[0] === "--json";
  if (args.length && !asJson) {
    const allowed = args[0] === "--history" && (args.length === 1 ||
      (args.length === 3 && args[1] === "--since"));
    if (!allowed) {
      console.error(`explain: usage: ${COMMAND_HELP.explain.usage}`);
      process.exitCode = 1;
      return;
    }
    historySince = args[2] ?? "7d";
  }
  let history;
  if (historySince) {
    try {
      history = await import(resolve(__dirname, "..", "dist", "history.js"));
      history.parseHistorySince(historySince);
    } catch (err) {
      console.error(`explain: ${err.message}`);
      process.exitCode = 1;
      return;
    }
  }
  const { readFileSync: rf, existsSync } = await import("node:fs");
  let ec, health, shim;
  try {
    ec = await import(resolve(__dirname, "..", "dist", "explain-core.js"));
    health = await import(resolve(__dirname, "..", "dist", "health.js"));
    shim = await import(resolve(__dirname, "..", "dist", "shim-core.js"));
  } catch (err) {
    console.error(distFailure("explain", "explain-core.js", err));
    process.exit(1);
  }
  const config = await requireOpenclawConfig("explain");
  const pc = config?.plugins?.entries?.["multi-clawd"]?.config ?? {};
  const accounts = Array.isArray(pc.accounts) ? pc.accounts : [];
  const pool = pc.pool
    ? { ...pc.pool, id: pc.pool.id?.trim() || "clawd", accounts: pc.pool.accounts ?? [] }
    : undefined;
  const chain = config?.agents?.defaults?.model;
  const stateDir = multiClawdStateDir();
  const now = Date.now();
  const rel = (ms) => {
    const m = Math.round((ms - now) / 60000);
    return m >= 90 ? `~${Math.round(m / 60)}h` : `~${m}m`;
  };
  const healthRows = accounts.map((a) => {
    let state;
    try {
      state = shim.parseStoredState(rf(join(stateDir, `${a.id}.json`), "utf8"));
    } catch {
      /* no telemetry yet */
    }
    const h = health.classifyAccountHealth(state, {
      utilizationThreshold: pool?.utilizationThreshold,
      weeklyUtilizationThreshold: pool?.weeklyUtilizationThreshold,
      staleAfterMs: pool?.staleAfterMs,
    }, now);
    let detail = h.reason;
    if (h.verdict === "exhausted" && h.resumeAt) {
      detail = `${h.reason ?? "limit hit"} — back in ${rel(h.resumeAt)}`;
    } else if (h.verdict === "billing_refused" && h.resumeAt) {
      // #126: the cooldown is bounded, so say when it ends.
      detail = `${h.reason ?? "billing refused"} — back in ${rel(h.resumeAt)}`;
    }
    const usage = health.summarizeWindowUsage(state, {
      utilizationThreshold: pool?.utilizationThreshold,
      weeklyUtilizationThreshold: pool?.weeklyUtilizationThreshold,
      staleAfterMs: pool?.staleAfterMs,
    }, now);
    // #93: the headroom figure the pool ranks near-limit members by.
    return { id: a.id, verdict: h.verdict, detail, usage, utilization: h.utilization };
  });
  let stickyAccount;
  let stickyEntry;
  if (pool) {
    try {
      const sticky = JSON.parse(rf(join(stateDir, `pool-${pool.id}.sticky.json`), "utf8"));
      stickyEntry = sticky;
      if (sticky?.account && sticky.account !== pool.accounts[0]) stickyAccount = sticky.account;
    } catch {
      /* no sticky state */
    }
  }
  // #92: the spread strategy places by the served-launch journal; hand
  // explain the same events the launch path reads so the reason shown is the
  // reason acted on.
  let spreadHistory;
  if (pool?.strategy === "spread") {
    try {
      const hist = history ?? await import(resolve(__dirname, "..", "dist", "history.js"));
      spreadHistory = hist.readHistory(join(stateDir, hist.HISTORY_FILE));
    } catch {
      /* no journal yet: every account counts as never served */
    }
  }
  if (asJson) {
    // #94: machine-readable health with the display-only weekly pace estimate.
    console.log(JSON.stringify({
      at: new Date(now).toISOString(),
      accounts: healthRows.map((r) => ({ ...r, weeklyPace: ec.computeWeeklyPace(r.usage, now) ?? null })),
    }, null, 2));
    return;
  }
  // v1.9: the direct anthropic/* route, when any account opted in.
  let direct;
  const dctx = await loadDirect(config);
  if (dctx) {
    const status = await dctx.gather(dctx.agents[0]);
    direct = status?.explain;
    for (const e of status?.errors ?? []) console.log(`${DIM}(direct route: ${e})${RESET}`);
  }
  console.log(`\n${BOLD}🦞 multi-clawd — your setup, in plain English${RESET}\n`);
  console.log(
    ec.renderExplanation({ accounts, pool, chain, health: healthRows, stickyAccount, stickyEntry, nowMs: now, direct, history: spreadHistory }),
  );
  console.log(`\n${DIM}(health checks: multi-clawd doctor · change things: multi-clawd setup)${RESET}`);
  if (history) {
    console.log(`\n${history.renderHistory(history.readHistory(join(stateDir, history.HISTORY_FILE)),
      accounts.map((a) => a.id), historySince, now)}`);
  }
}

/**
 * `usage` — ask the provider for each account's live usage (the figures the
 * Claude CLI's own /usage shows), print them next to the pool's verdict, and
 * say which account the next pooled launch would run on. Read-only: uses the
 * login the CLI already holds and never refreshes or copies it. `--json` for
 * machines.
 */
async function usageCommand(args) {
  const { readFileSync: rf } = await import("node:fs");
  let up, health, shim, env;
  try {
    up = await import(resolve(__dirname, "..", "dist", "usage-poll.js"));
    health = await import(resolve(__dirname, "..", "dist", "health.js"));
    shim = await import(resolve(__dirname, "..", "dist", "shim-core.js"));
    env = await import(resolve(__dirname, "..", "dist", "account-env.js"));
  } catch (err) {
    console.error(distFailure("usage", "usage-poll.js", err));
    process.exit(1);
  }
  const config = await requireOpenclawConfig("usage");
  const pc = config?.plugins?.entries?.["multi-clawd"]?.config ?? {};
  const accounts = Array.isArray(pc.accounts) ? pc.accounts : [];
  const pool = pc.pool ? { ...pc.pool, id: pc.pool.id?.trim() || "clawd", accounts: pc.pool.accounts ?? [] } : undefined;
  const healthOptions = {
    utilizationThreshold: pool?.utilizationThreshold,
    weeklyUtilizationThreshold: pool?.weeklyUtilizationThreshold,
    staleAfterMs: pool?.staleAfterMs,
    rotateOnOverage: pool?.rotateOnOverage,
  };
  const warnThreshold = up.effectiveUsageWarnThreshold(pool?.usagePoll);
  const rotateAt = pool?.utilizationThreshold ?? 0.85;
  const weeklyRotateAt = pool?.weeklyUtilizationThreshold;
  const stateDir = multiClawdStateDir();
  const now = Date.now();
  const rows = [];
  const resetById = new Map();
  for (const a of accounts) {
    const row = { id: a.id, label: a.label, ...(a.disabled === true ? { disabled: true, status: "disabled by operator" } : {}) };
    if (a.oauthTokenFile || a.oauthTokenRef) {
      row.skipped = "setup-token login — not polled: the usage endpoint needs the user:profile scope, setup-tokens carry only user:inference (stream telemetry only)";
    } else if (!a.native && !a.configDir) {
      row.skipped = "no login dir";
    } else {
      let raw;
      try {
        raw = rf(join(env.accountConfigDir(a), ".credentials.json"), "utf8");
      } catch {
        raw = undefined;
      }
      const token = up.readOAuthAccessToken(raw, now);
      if ("skip" in token) row.skipped = token.skip;
      else {
        const r = await up.fetchUsage(token.token, (url, init) => fetch(url, init));
        if (r.ok) row.snapshot = r.snapshot;
        else row.failure = r.reason;
      }
    }
    let state;
    try {
      state = shim.parseStoredState(rf(join(stateDir, `${a.id}.json`), "utf8"));
    } catch {
      /* no telemetry yet */
    }
    const h = health.classifyAccountHealth(state, healthOptions, now);
    row.verdict = h.verdict;
    row.reason = h.reason;
    if (h.utilization !== undefined) row.utilization = h.utilization;
    if (pool?.strategy === "reset-aware") resetById.set(a.id, health.sevenDayReset(state, healthOptions, now));
    rows.push(row);
  }
  let next;
  if (pool) {
    const verdicts = pool.accounts.filter((id) => !accounts.find((a) => a.id === id)?.disabled).map((id) => ({ id, verdict: rows.find((r) => r.id === id)?.verdict ?? "no_data",
      utilization: rows.find((r) => r.id === id)?.utilization, sevenDayResetsAt: resetById.get(id) }));
    if (pool.strategy === "reset-aware" || pool.strategy === "spread") {
      const stickySelection = await import(resolve(__dirname, "..", "dist", "sticky.js"));
      let sticky;
      try { sticky = JSON.parse(rf(join(stateDir, `pool-${pool.id}.sticky.json`), "utf8")); } catch { /* none */ }
      let ranked = verdicts;
      if (pool.strategy === "spread") {
        // Same journal and window as the launch path (#92).
        const hist = await import(resolve(__dirname, "..", "dist", "history.js"));
        const spread = await import(resolve(__dirname, "..", "dist", "spread.js"));
        let events = [];
        try { events = hist.readHistory(join(stateDir, hist.HISTORY_FILE)); } catch { /* none */ }
        ranked = spread.withSpreadStats(verdicts, spread.spreadStatsFromHistory(events, now, spread.spreadWindowMs(pool.spreadWindowMs)));
      }
      next = ranked.length ? stickySelection.decideStickySelection({ verdicts: ranked, sticky, nowMs: now, minDwellMs: pool.minDwellMs, strategy: pool.strategy }).account : undefined;
    } else {
      next = verdicts.length ? health.choosePoolAccount(verdicts) : undefined;
    }
  }
  if (args.includes("--json")) {
    console.log(JSON.stringify({ at: new Date(now).toISOString(), rotateAt, warnThreshold, pool: pool?.id, nextLaunch: next, accounts: rows }, null, 2));
    return;
  }
  const pct = (u) => `${Math.round(u * 100)}%`;
  const until = (resetsAt) => {
    if (resetsAt === undefined) return "";
    const mins = Math.max(0, Math.round((resetsAt * 1000 - now) / 60000));
    return mins < 90 ? ` (resets in ~${mins}m)` : mins < 36 * 60 ? ` (resets in ~${Math.round(mins / 60)}h)` : ` (resets in ~${Math.round(mins / 1440)}d)`;
  };
  const mark = (u, window) => {
    const weekly = window && health.isLongQuotaWindow(window);
    const threshold = weekly ? weeklyRotateAt ?? rotateAt : rotateAt;
    return u >= 1 ? "⛔" : u >= warnThreshold ? "🔴" : u >= threshold ? "🟠" : "🟢";
  };
  console.log(`\n${BOLD}🦞 multi-clawd — live usage${RESET}  ${DIM}(rotate at ${pct(rotateAt)}${weeklyRotateAt !== undefined ? `, weekly ${pct(weeklyRotateAt)}` : ""}, warn at ${pct(warnThreshold)})${RESET}\n`);
  for (const r of rows) {
    console.log(`  ${BOLD}${r.id}${RESET}${r.label ? ` ${DIM}— ${r.label}${RESET}` : ""}   pool verdict: ${r.disabled ? "disabled by operator" : r.verdict}${r.reason ? ` ${DIM}(${r.reason})${RESET}` : ""}`);
    if (r.snapshot) {
      for (const [w, u] of Object.entries(r.snapshot.windows)) {
        console.log(`     ${mark(u.utilization, w)} ${up.usageWindowLabel(w).padEnd(12)} ${pct(u.utilization).padStart(4)}${until(u.resetsAt)}`);
      }
      for (const s of r.snapshot.scoped) {
        console.log(`     ${mark(s.utilization)} ${`${s.label} model`.padEnd(12)} ${pct(s.utilization).padStart(4)}${until(s.resetsAt)}`);
      }
    } else if (r.failure) {
      console.log(`     ⚠️  ${r.failure}`);
    } else {
      console.log(`     ${DIM}not polled: ${r.skipped}${RESET}`);
    }
    console.log("");
  }
  if (pool) {
    const allDisabled = pool.accounts.length > 0 && pool.accounts.every((id) => accounts.find((a) => a.id === id)?.disabled === true);
    console.log(next ? `  next pooled launch (${pool.id}/…) runs on ${BOLD}${next}${RESET}` : allDisabled
      ? `  ${BOLD}pool.accounts[].disabled: every pool member is disabled${RESET}`
      : `  ${BOLD}no selectable pool member${RESET}`);
  }
  console.log(`\n${DIM}(the gateway polls this every ${Math.round(up.effectiveUsagePollInterval(pool?.usagePoll) / 1000)}s and alerts via the heartbeat; see "Live usage" in the README)${RESET}`);
}

/**
 * `login <account>` — launch the RIGHT Claude login flow for a configured
 * account: correct config-dir environment, dir created if missing, verified
 * afterwards (shows which email is signed in). The human does the OAuth; this
 * never captures, stores, or prints a token value.
 */
async function login() {
  const { readFileSync: rf, existsSync, mkdirSync, chmodSync, statSync, mkdtempSync, rmSync } =
    await import("node:fs");
  const { homedir, tmpdir } = await import("node:os");
  let lp, ec, idx;
  try {
    lp = await import(resolve(__dirname, "..", "dist", "login-plan.js"));
    ec = await import(resolve(__dirname, "..", "dist", "explain-core.js"));
    // credential-state.js, NOT index.js: this is the one call login needs from
    // the plugin side, and index.js drags in the `openclaw` peer, which is not
    // resolvable from a global CLI install on every machine.
    idx = await import(resolve(__dirname, "..", "dist", "credential-state.js"));
  } catch (err) {
    console.error(distFailure("login", "login-plan.js", err));
    process.exit(1);
  }
  const config = await requireOpenclawConfig("login");
  const accounts = config?.plugins?.entries?.["multi-clawd"]?.config?.accounts ?? [];
  if (accounts.length === 0) {
    console.error("login: no multi-clawd accounts configured — run `multi-clawd setup` first.");
    process.exit(1);
  }
  const target = rest[0];
  const acc = accounts.find((a) => a.id === target);
  if (!acc) {
    if (target) {
      // #122: a supplied-but-unknown id must be named before the list, or a
      // typo looks like the argument was ignored.
      console.error(`login: no account named '${target}' in ${openclawConfigPath()}`);
      const squash = (v) => String(v).toLowerCase().replace(/[^a-z0-9]/g, "");
      const near = accounts.find((a) => squash(a.id) !== "" && squash(a.id) === squash(target));
      if (near) console.error(`  did you mean '${near.id}'?`);
    }
    console.log(`\n${BOLD}Which account?${RESET}  multi-clawd login <id>\n`);
    for (const a of accounts) {
      console.log(`  ${BOLD}${a.id}${RESET}${a.label ? `  "${a.label}"` : ""}`);
      console.log(`    → ${ec.describeAccount(a)}`);
    }
    process.exit(target ? 1 : 0);
  }
  const plan = lp.loginPlanForAccount(acc);
  const expand = (p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
  const env = { ...process.env };
  delete env.CLAUDE_CONFIG_DIR;
  let scratch;
  if (plan.scratchDir) {
    scratch = mkdtempSync(join(tmpdir(), "multi-clawd-login-"));
    env.CLAUDE_CONFIG_DIR = scratch;
  } else if (plan.configDir) {
    const dir = expand(plan.configDir);
    if (plan.ensureDir && !existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    env.CLAUDE_CONFIG_DIR = dir;
  }
  if (plan.warn) console.log(`  ⚠ ${plan.warn}`);
  console.log(`\n  Launching ${DIM}${plan.command.join(" ")}${RESET} for ${BOLD}${acc.id}${RESET}${acc.label ? ` ("${acc.label}")` : ""}.`);
  console.log(`  ${BOLD}Sign in as the account this slot is for${RESET} — not your other one!\n`);
  const r = spawnSync(plan.command[0], plan.command.slice(1), { stdio: "inherit", env });
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  if (r.status !== 0) {
    console.error(`\n  ❌ ${plan.command.join(" ")} exited with ${r.status ?? "an error"}.`);
    process.exit(1);
  }
  // Explicit re-authentication ends any recorded runtime credential failure
  // immediately (#8) — without this the freshly re-authed account stays
  // benched until the 15-minute TTL expires, which reads to the operator as
  // "logging back in did nothing".
  try {
    if (idx.clearAccountCredentialFailure?.(acc.id)) {
      console.log(`\n  ↻ cleared ${acc.id}'s recorded login failure — the pool can use it again.`);
    }
  } catch {
    /* clearing is a courtesy; never fail a login over it */
  }
  if (plan.verify === "auth-status") {
    try {
      const out = spawnSync("claude", ["auth", "status"], { encoding: "utf8", env }).stdout ?? "";
      const email = out.match(/"email"\s*:\s*"([^"]+)"/)?.[1];
      const loggedIn = /"loggedIn"\s*:\s*true/.test(out);
      if (loggedIn) console.log(`\n  ✅ ${acc.id} is signed in${email ? ` as ${BOLD}${email}${RESET}` : ""} — double-check that's the right account for this slot.`);
      else console.log("\n  ⚠ auth status does not show a login — try again or check `claude auth status` yourself.");
    } catch {
      console.log("\n  (could not verify — run `claude auth status` to confirm)");
    }
  } else if (plan.verify === "token-file" && acc.oauthTokenFile) {
    const f = expand(acc.oauthTokenFile);
    console.log(`\n  Now: ${plan.afterNote}`);
    if (await askYes("  Done — token saved?")) {
      if (existsSync(f) && statSync(f).size > 0) {
        chmodSync(f, 0o600);
        console.log(`  ✅ ${f} present (permissions set to 600). Restart the gateway to pick it up.`);
      } else {
        console.log(`  ❌ ${f} is missing or empty — the account won't authenticate until it's there.`);
      }
    }
  } else if (plan.afterNote) {
    console.log(`\n  Now: ${plan.afterNote}`);
    console.log("  Then restart the gateway; its login probe will confirm within ~15 min (or run `multi-clawd doctor`).");
  }
}

switch (cmd) {
  case "setup":
    runSibling("setup.mjs", rest);
    break;
  case "login":
    await login();
    break;
  case "account": {
    const [action, id, ...flags] = rest;
    if (!["enable", "disable"].includes(action) || !id || flags.some((f) => f !== "--dry-run")) {
      console.error("usage: multi-clawd account <enable|disable> <id> [--dry-run]");
      process.exitCode = 1;
      break;
    }
    // Same missing/unreadable/malformed diagnostic as every other config
    // reader (#106), instead of the raw fs error changeAccount would throw.
    await requireOpenclawConfig("account");
    try {
      const { changeAccount } = await import("./account-config.mjs");
      const result = changeAccount(id, action === "disable", flags.includes("--dry-run"), openclawConfigPath());
      console.log(`${result.dryRun ? "dry run: " : ""}${id}: ${action === "disable" ? "disabled" : "enabled"}${result.changed ? "" : " (already set)"}`);
      if (result.backup) console.log(`backup: ${result.backup}`);
      if (!result.dryRun && result.changed) console.log("Takes effect when the plugin next reads config (for example after gateway reload); running turns continue.");
    } catch (err) {
      console.error(`account: ${err.message}`);
      process.exitCode = 1;
    }
    break;
  }
  case "explain":
    await explain(rest);
    break;
  case "chain":
    await chain(rest);
    break;
  case "direct":
    await direct(rest);
    break;
  case "usage":
    await usageCommand(rest);
    break;
  case "doctor":
    runSibling("doctor.mjs", rest);
    break;
  case "hermes":
    runSibling("hermes.mjs", rest);
    break;
  case "update":
    await update();
    break;
  case "version":
  case "--version":
  case "-v":
  case "-V": {
    const cliVersion = JSON.parse(
      readFileSync(resolve(__dirname, "..", "package.json"), "utf8"),
    ).version;
    const pluginVersion = installedVersion();
    console.log(`cli: v${cliVersion}`);
    console.log(`installed plugin: ${pluginVersion ? `v${pluginVersion}` : "(not installed)"}`);
    // Two versions printed side by side invite exactly one question — "is that
    // a problem?" — so answer it here rather than leaving the reader to guess.
    const skewNote = await cliSkewNote(cliVersion, pluginVersion);
    if (skewNote) console.log(`\n⚠️  ${skewNote}`);
    break;
  }
  default: {
    const wantsHelp = cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h";
    if (!wantsHelp) {
      // Say what went wrong on stderr, then show the list and exit non-zero.
      console.error(`multi-clawd: unknown command '${cmd}'`);
      console.error("Run 'multi-clawd --help' for the list of commands.");
    }
    usage();
    process.exit(wantsHelp ? 0 : 1);
  }
}
