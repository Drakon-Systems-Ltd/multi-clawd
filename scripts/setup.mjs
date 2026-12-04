#!/usr/bin/env node
/**
 * multi-clawd interactive setup wizard.
 *
 *   npm run setup            (from a source checkout)
 *   node scripts/setup.mjs   (from an installed copy)
 *   ... --dry-run            (show what would change, write nothing)
 *
 * Walks a user through the standard multi-account shape and merges the result
 * into ~/.openclaw/openclaw.json non-destructively (backup first, accounts
 * merged by id, an existing pool is never overwritten, re-runs are no-ops):
 *
 *   - main account (claw1): your existing `claude` login in the DEFAULT
 *     config dir (~/.claude) — nothing to set up, it is used as-is.
 *   - second account (claw2): its own ISOLATED config dir (e.g. ~/.claw2),
 *     a fully separate Claude "app", so the two logins can never touch each
 *     other. Its token comes from a secret manager ref (preferred), a token
 *     file, or the dir's own stored login.
 *   - pool (clawd): one backend id fronting both accounts with near-limit
 *     rotation — route chains at clawd/<model>.
 *
 * The wizard never sees or stores a token value. All scaffolding logic is
 * pure and unit-tested in src/setup-core.ts; this file owns prompts and IO.
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import readline from "node:readline/promises";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DRY_RUN = process.argv.includes("--dry-run");
// The instance this wizard edits is chosen by the environment (#116):
// OPENCLAW_CONFIG_PATH, else <OPENCLAW_STATE_DIR>/openclaw.json, else the
// default. The banner names the resolved path and what chose it.
const { describeOpenclawPathSource, openclawInstanceEnv, resolveOpenclawPaths, WATCHDOG_LAUNCHER } =
  await import(resolve(__dirname, "_shared.mjs"));
const OC = resolveOpenclawPaths();
const CONFIG_PATH = OC.configPath;

let core, wds;
try {
  core = await import(resolve(__dirname, "..", "dist", "setup-core.js"));
  wds = await import(resolve(__dirname, "..", "dist", "watchdog-schedule.js"));
} catch {
  console.error("setup: built dist/ modules are missing — run `npm run build` first (source checkout) or reinstall the plugin.");
  process.exit(1);
}
const { buildMainAccount, buildSecondAccount, buildPool, validateSecondConfigDir, planFromExisting, mergeSetupIntoConfig, existingAccountDefaults, looksLikeSecretRef, buildDirectSetting, canReuseCliTokenForDirect } = core;

// Line-queued prompts: interactive AND pipe-safe. With piped stdin, readline
// emits every buffered line immediately — a plain question() would capture one
// and drop the rest, hanging later prompts. Queue them all; EOF yields "" so
// remaining prompts fall back to their defaults.
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const pendingLines = [];
const waiters = [];
let stdinClosed = false;
rl.on("line", (l) => {
  const w = waiters.shift();
  if (w) w(l);
  else pendingLines.push(l);
});
rl.on("close", () => {
  stdinClosed = true;
  for (const w of waiters.splice(0)) w("");
});
const readAnswer = (prompt) => {
  process.stdout.write(prompt);
  if (pendingLines.length > 0) {
    const l = pendingLines.shift();
    process.stdout.write(`${l}\n`);
    return Promise.resolve(l);
  }
  if (stdinClosed) {
    process.stdout.write("\n");
    return Promise.resolve("");
  }
  return new Promise((r) => waiters.push(r));
};
const ask = async (q, dflt) => {
  const a = (await readAnswer(dflt !== undefined ? `${q} [${dflt}] ` : `${q} `)).trim();
  return a || dflt || "";
};
const yes = async (q, dflt = true) => {
  const a = (await readAnswer(`${q} ${dflt ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
  if (!a) return dflt;
  return a.startsWith("y");
};

console.log(`
multi-clawd setup — two Claude accounts, one failover pool
==========================================================
How it works:
  • Your MAIN account is the \`claude\` login already on this machine
    (default config dir ~/.claude). The wizard leaves it exactly as-is.
  • A SECOND account lives in its own isolated config dir (a separate
    Claude "app") — the two logins can never overwrite each other.
  • A POOL (one backend id, e.g. "clawd") fronts both: each launch runs on
    the first account that is not nearly maxed out.
This wizard edits ${CONFIG_PATH}${describeOpenclawPathSource(OC.configSource)} (backup taken first).
It never sees, stores, or prints a token value.${DRY_RUN ? "\n  (dry-run: nothing will be written)" : ""}
`);

// ── preflight ────────────────────────────────────────────────────────────────
try {
  execFileSync("claude", ["--version"], { stdio: "pipe" });
} catch {
  console.error("preflight: the `claude` CLI is not on PATH. Install Claude Code first: npm install -g @anthropic-ai/claude-code");
  process.exit(1);
}
let existingRaw = "{}";
if (existsSync(CONFIG_PATH)) existingRaw = readFileSync(CONFIG_PATH, "utf8");
let existing;
try {
  existing = JSON.parse(existingRaw);
} catch {
  console.error(`preflight: ${CONFIG_PATH} exists but is not valid JSON — fix it before running setup.`);
  process.exit(1);
}
const state = planFromExisting(existing);
if (state.accountIds.length > 0) {
  console.log(`Found existing multi-clawd accounts: ${state.accountIds.join(", ")} — re-running is safe (merge by id, no duplicates).\n`);
}

// ── main account ─────────────────────────────────────────────────────────────
const accounts = [];
if (await yes("Add your MAIN account (the machine's existing `claude` login) to the pool?")) {
  const id = await ask("  id for the main account:", "claw1");
  accounts.push(buildMainAccount({ id, label: await ask("  label:", "Main Claude") }));
}

// ── second account ───────────────────────────────────────────────────────────
if (await yes("Set up a SECOND Claude account (its own isolated config dir)?")) {
  const id = await ask("  id for the second account:", "claw2");
  // Existing-aware: this account may already be fully configured. Pressing
  // Enter through prompts must NEVER overwrite a working account, so the
  // default here is to keep it exactly as it is.
  const prior = existingAccountDefaults(existing, id);
  if (prior?.hasCredentials) {
    console.log(
      `  "${id}" is already configured${prior.label ? ` (${prior.label}` : " ("}${prior.configDir ? `, dir ${prior.configDir})` : ")"}.`,
    );
    if (await yes("  Keep its existing credentials and config unchanged?", true)) {
      accounts.push({ id });
      console.log("  ✅ keeping as-is");
    } else {
      await secondAccountFlow(id, prior);
    }
  } else {
    await secondAccountFlow(id, prior);
  }
}

async function secondAccountFlow(id, prior) {
  let configDir;
  for (;;) {
    configDir = await ask("  isolated config dir:", prior?.configDir ?? `~/.${id}`);
    const err = validateSecondConfigDir(configDir);
    if (!err) break;
    console.log(`  ✗ ${err}`);
  }
  console.log(`
  Now log the SECOND account in (you — it needs your browser and your
  credentials). Easiest AFTER this wizard finishes:

      multi-clawd login ${id}      # launches the right flow, right dir, verified

  or manually, right now, in your own terminal:

      CLAUDE_CONFIG_DIR=${configDir} claude setup-token

  Sign in as the SECOND account (not your main one!) and note where you put
  the printed setup-token. Options for where the plugin reads it from:`);
  console.log(`
    1) secret manager ref (RECOMMENDED — no plaintext on disk)
       e.g. 1Password: store the token as an item field, then give the
       reference like op://Vault/Item/field
    2) token file
       e.g. save it to ${configDir}/oauth-token and chmod 600 it
    3) none — rely on the login stored inside ${configDir} itself
`);
  const choice = await ask("  token source (1/2/3):", "1");
  let tokenSource;
  if (choice === "1") {
    const provider = await ask("  gateway secret provider name:", "onepassword");
    let refId;
    for (;;) {
      refId = await ask("  secret reference (e.g. op://Vault/Item/field):");
      if (!refId) {
        if (stdinClosed) {
          console.error("setup: a secret reference is required for token source 1 — aborting (nothing written).");
          process.exit(1);
        }
        console.log("  ✗ the reference is required (it is NOT the token itself — just the pointer to it; answer 3 above for no token)");
        continue;
      }
      if (!looksLikeSecretRef(refId)) {
        console.log(`  ⚠ "${refId}" doesn't look like a secret reference (expected something URI-like, e.g. op://Vault/Item/field)`);
        if (!(await yes("  Use it anyway?", false))) continue;
      }
      break;
    }
    tokenSource = { kind: "ref", ref: { source: "exec", provider, id: refId } };
  } else if (choice === "2") {
    tokenSource = { kind: "file", path: await ask("  token file path:", `${configDir}/oauth-token`) };
  } else {
    tokenSource = { kind: "dir-login" };
  }
  accounts.push(buildSecondAccount({ id, label: await ask("  label:", prior?.label ?? "Second Claude"), configDir, tokenSource }));
}

if (accounts.length === 0 && state.accountIds.length === 0) {
  console.log("Nothing to set up — no accounts chosen. Bye.");
  process.exit(0);
}

// ── direct route (v1.9, optional) ────────────────────────────────────────────
// The gateway's own anthropic/* models call the Anthropic API directly with an
// OpenClaw auth profile. Opting accounts in lets the pool steer those turns too
// (by keeping the auth-profile order in pool-health order). Default NO: an
// account without `direct` behaves exactly as before.
let directConfigured = false;
if (typeof buildDirectSetting === "function" &&
    (await yes("\nAlso serve anthropic/* models (OpenClaw's direct Anthropic route) from these accounts?", false))) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const existingAccounts = existing?.plugins?.entries?.["multi-clawd"]?.config?.accounts ?? [];
  for (const id of [...new Set([...accounts.map((a) => a.id), ...state.accountIds])]) {
    const current = { ...(existingAccounts.find((a) => a?.id === id) ?? {}), ...(byId.get(id) ?? {}) };
    if (current.direct !== undefined) {
      console.log(`  ${id}: already has a direct-route setting — kept.`);
      continue;
    }
    if (!(await yes(`  Add "${id}" to the direct route?`, true))) continue;
    let setting;
    if (canReuseCliTokenForDirect(current) && (await yes(`    reuse ${id}'s existing setup-token for it?`, true))) {
      setting = buildDirectSetting(current, { kind: "reuse" });
    } else {
      const how = current.configDir
        ? `CLAUDE_CONFIG_DIR=${current.configDir} claude setup-token`
        : "claude setup-token";
      console.log(`
    ${id} needs a setup-token of its own for the direct route — its Claude login
    is a rotating grant that multi-clawd never copies. In your own terminal, run:

        ${how}

    signed in as ${id}'s account (NOT your other one), and store the printed token:
      1) in your secret manager (RECOMMENDED — OpenClaw stores only the reference)
      2) in a token file (chmod 600)
      3) it is ALREADY stored in OpenClaw as an anthropic profile (give its id)
      4) skip ${id} for now`);
      const choice = await ask("    choice (1/2/3/4):", "1");
      try {
        if (choice === "1") {
          const provider = await ask("    gateway secret provider name:", "onepassword");
          const refId = await ask("    secret reference (e.g. op://Vault/Item/field):");
          if (refId) setting = buildDirectSetting(current, { kind: "ref", ref: { source: "exec", provider, id: refId } });
        } else if (choice === "2") {
          setting = buildDirectSetting(current, { kind: "file", path: await ask("    token file path:", `~/.${id}-direct-token`) });
        } else if (choice === "3") {
          const profileId = await ask("    existing profile id (see `openclaw models auth list --provider anthropic`):");
          if (profileId.startsWith("anthropic:")) setting = { profileId };
          else console.log("    ✗ profile ids for this route start with anthropic: — skipped");
        }
      } catch (err) {
        console.log(`    ✗ ${err.message} — skipped`);
      }
    }
    if (!setting) {
      console.log(`    ${id}: not added.`);
      continue;
    }
    const planned = byId.get(id);
    if (planned) planned.direct = setting;
    else accounts.push({ id, direct: setting });
    directConfigured = true;
    console.log(`    ✅ ${id} will serve anthropic/* as profile ${setting.profileId ?? `anthropic:${id}`}`);
  }
}

// ── pool ─────────────────────────────────────────────────────────────────────
const poolMemberIds = [...new Set([...accounts.map((a) => a.id), ...state.accountIds])];
let pool;
const modelRungs = [];
if (state.hasPool) {
  console.log("A pool already exists — leaving it untouched.");
} else if (poolMemberIds.length >= 1 && (await yes(`Create the failover pool over [${poolMemberIds.join(", ")}]?`))) {
  pool = buildPool(poolMemberIds, { id: await ask("  pool id:", "clawd") });
  modelRungs.push(`${pool.id}/claude-fable-5`);
}

// ── merge + write ────────────────────────────────────────────────────────────
const { config, changes } = mergeSetupIntoConfig(existing, { accounts, pool, modelRungs });
console.log("\nPlanned changes:");
if (changes.length === 0) console.log("  (none — config already matches)");
for (const c of changes) console.log(`  • ${c}`);

let wroteConfig = false;
if (DRY_RUN) {
  if (changes.length > 0) console.log("\ndry-run: config not written.");
} else if (changes.length > 0) {
  if (!(await yes(`\nWrite these to ${CONFIG_PATH}? (backup taken first)`))) {
    console.log("Aborted — nothing written.");
    rl.close();
    process.exit(0);
  }
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  if (existsSync(CONFIG_PATH)) {
    const backup = `${CONFIG_PATH}.bak-setup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    copyFileSync(CONFIG_PATH, backup);
    console.log(`backup: ${backup}`);
  }
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");
  console.log(`wrote ${CONFIG_PATH}`);
  wroteConfig = true;
}

// ── eviction watchdog: create, or repair an orphaned unit ────────────────────
// The unit points at a script INSIDE an install dir, and installs move
// (path→registry migration, uninstall/reinstall) — an orphaned unit fires
// every 5 min against a missing file, silently. The wizard owns this now.
await watchdogStep();

async function watchdogStep() {
  const platform = process.platform;
  console.log("\nEviction watchdog (openclaw#107408 mitigation — see README):");
  if (platform !== "darwin" && platform !== "linux") {
    console.log("  (auto-scheduling not supported on this platform — see README for manual setup)");
    return;
  }
  // Units point at the STABLE LAUNCHER, never at an install path: the npm
  // install dir is regenerated on every update (orphaning any unit that
  // points into it), and under npx our own __dirname is an ephemeral cache.
  // The launcher lives in the instance's state dir and finds the install at
  // runtime; for a non-default instance the unit pins the OPENCLAW_* variables
  // so the scheduled run serves that instance, not the default one (#116).
  const scriptPath = WATCHDOG_LAUNCHER;
  const instanceEnv = openclawInstanceEnv();
  const refreshLauncher = () => {
    mkdirSync(dirname(WATCHDOG_LAUNCHER), { recursive: true });
    writeFileSync(WATCHDOG_LAUNCHER, wds.renderWatchdogLauncher());
  };
  const scanDir =
    platform === "darwin"
      ? join(homedir(), "Library", "LaunchAgents")
      : join(homedir(), ".config", "systemd", "user");
  let found;
  try {
    for (const f of readdirSync(scanDir)) {
      // Only real unit files — backups like *.plist.bak-... are inert; never
      // detect (or "repair") one of those instead of the live unit.
      if (!/\.(plist|service|timer)$/.test(f)) continue;
      const p = join(scanDir, f);
      let text;
      try {
        text = readFileSync(p, "utf8");
      } catch {
        continue;
      }
      const target = wds.extractWatchdogTarget(text);
      if (target) {
        found = { file: p, target, text };
        break;
      }
    }
  } catch {
    /* scan dir missing — treated as absent */
  }
  const state = wds.classifyWatchdogUnit(found?.target, existsSync);
  if (state !== "absent") {
    // An existing unit serves THIS instance only when it runs this instance's
    // launcher with this instance's OPENCLAW_* variables pinned (#116). The
    // launcher reads those variables, not its own location, so a unit that
    // runs the right file unpinned (or pinned for another instance) scans the
    // wrong instance and no-ops. There is one unit per user; it follows the
    // instance that last ran setup.
    let plan;
    try {
      plan = wds.planWatchdogUnit({
        platform,
        unitText: found.text,
        target: found.target,
        launcher: scriptPath,
        env: instanceEnv,
        nodePath: process.execPath,
        exists: existsSync,
      });
    } catch (err) {
      // A path or pinned value that cannot be written into a unit file (a line
      // break): say so and leave the existing unit alone.
      console.log(`  ⚠ ${found.file} left unchanged — ${err?.message ?? err}`);
      return;
    }
    const pinKeys = Object.keys(instanceEnv).sort();
    const pinNote = pinKeys.length ? ` (pins ${pinKeys.join(", ")})` : "";
    if (plan.action === "keep") {
      if (!DRY_RUN) refreshLauncher();
      console.log(`  ✅ already scheduled and healthy → ${found.target}${pinNote}`);
      return;
    }
    const why = {
      orphaned: `points at a MISSING script: ${found.target}\n    (an old install dir — the watchdog has been failing silently)`,
      fragile: `points INTO the npm install dir:\n    ${found.target}\n    That directory is regenerated on every update — the unit will orphan.`,
      "other-launcher": `points at ${found.target}\n    which is not this instance's launcher.`,
      "instance-env": pinKeys.length
        ? `does not pin this instance's ${pinKeys.join(", ")} — the scheduled run would act on a different OpenClaw instance.`
        : `pins OPENCLAW_* variables for another instance — the scheduled run would not act on the default instance.`,
    };
    console.log(`  ⚠ ${found.file}\n    ${plan.reasons.map((r) => why[r]).join("\n    ")}`);
    const verb = plan.action === "rewrite"
      ? `rewrite it for this instance → ${scriptPath}${pinNote}`
      : `repoint it at the stable launcher → ${scriptPath}`;
    if (DRY_RUN) {
      console.log(`  dry-run: would ${verb}`);
      return;
    }
    const question = plan.action === "rewrite"
      ? "  Rewrite it for this instance (launcher + OPENCLAW_* pin; the old unit is kept as a .bak)?"
      : "  Repoint it at the stable launcher (survives every update)?";
    if (!(await yes(question))) return;
    refreshLauncher();
    if (plan.action === "rewrite") {
      const backup = `${found.file}.bak-setup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      copyFileSync(found.file, backup);
      console.log(`  backup: ${backup}`);
    }
    writeFileSync(found.file, plan.content);
    reloadWatchdogUnit(platform, found.file);
    console.log(`  ✅ now → ${scriptPath}${pinNote}`);
    return;
  }
  if (DRY_RUN) {
    console.log(`  dry-run: not scheduled — would offer to schedule it → ${scriptPath}`);
    return;
  }
  if (!(await yes("  Not scheduled. Schedule it now (runs every 5 min)?"))) return;
  refreshLauncher();
  let unitFiles;
  try {
    unitFiles = wds.renderWatchdogUnit({ platform, nodePath: process.execPath, scriptPath, env: instanceEnv });
  } catch (err) {
    console.log(`  ⚠ not scheduled — ${err?.message ?? err}`);
    return;
  }
  for (const uf of unitFiles) {
    const abs = join(homedir(), uf.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, uf.content);
    console.log(`  wrote ${abs}`);
  }
  if (platform === "darwin") {
    reloadWatchdogUnit(platform, join(homedir(), unitFiles[0].path));
  } else {
    try {
      execFileSync("systemctl", ["--user", "daemon-reload"]);
      execFileSync("systemctl", ["--user", "enable", "--now", `${wds.WATCHDOG_SYSTEMD_NAME}.timer`]);
      console.log("  ✅ timer enabled");
    } catch {
      console.log(
        `  ⚠ units written but enabling failed — run: systemctl --user enable --now ${wds.WATCHDOG_SYSTEMD_NAME}.timer`,
      );
    }
  }
}

function reloadWatchdogUnit(platform, file) {
  if (platform === "darwin") {
    try {
      execFileSync("launchctl", ["unload", file], { stdio: "ignore" });
    } catch {
      /* was not loaded */
    }
    try {
      // launchctl can print "Load failed" to stderr and still exit 0, so we
      // inspect BOTH streams rather than trusting the exit code. spawnSync
      // (not a `/bin/sh -c` string) keeps this off the shell entirely: no
      // quoting to get wrong, and nothing for a path to break out of.
      const r = spawnSync("launchctl", ["load", file], { encoding: "utf8" });
      if (r.error) throw r.error;
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      if (r.status !== 0 || /load failed|bootstrap failed/i.test(out)) {
        throw new Error(out.trim() || `launchctl exited ${r.status}`);
      }
      console.log("  ✅ launchd agent (re)loaded");
    } catch {
      console.log(`  ⚠ plist written but load failed — run: launchctl load ${file}`);
    }
  } else {
    try {
      execFileSync("systemctl", ["--user", "daemon-reload"]);
      console.log("  ✅ systemd reloaded");
    } catch {
      console.log("  ⚠ run: systemctl --user daemon-reload");
    }
  }
}

if (DRY_RUN || !wroteConfig) {
  console.log(DRY_RUN ? "\ndry-run: nothing written." : "");
  rl.close();
  process.exit(0);
}

// ── next steps ───────────────────────────────────────────────────────────────
if (directConfigured) {
  console.log(`
Direct route: store the profiles in OpenClaw and set the order now with

  multi-clawd direct sync

(refs are stored as SecretRefs — the token is never copied; the gateway then
keeps the anthropic order in pool-health order on its own).`);
}
console.log(`
Done. Finish with:

  multi-clawd login <account-id>   # if any account still needs its Claude sign-in
  openclaw gateway restart
  node ${join(__dirname, "doctor.mjs")}     # expect READY

⚠ The gateway restart above briefly interrupts running turns, including an
assistant or script that ran this setup. Run it yourself from a terminal when
no turns are in flight; the new config loads at that restart.

If the plugin was installed BEFORE these config keys existed, the gateway may
refuse the config against the old manifest — run the doctor's preflight for
the strip → force-install → re-add plan:

  node ${join(__dirname, "doctor.mjs")} --preflight
`);
rl.close();
