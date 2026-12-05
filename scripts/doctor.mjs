#!/usr/bin/env node
/**
 * multi-clawd doctor — one command that says whether this box is actually
 * ready (per the v0.3 spec). Checks, without ever printing secret values:
 *
 *   1. plugin install + manifest/config key agreement (the --force trap)
 *   2. compiled-artifact freshness (stale dist detection)
 *   3. claude CLI availability + PATH sanity
 *   4. per-account credential health (judged on expiry and proof, never on
 *      presence), credential split-store detection, and which Claude login each
 *      account actually authenticates as (and whether two share one)
 *   5. per-account rate-limit telemetry (state files, age, windows)
 *   6. pool configuration, sticky state, and the account the next turn runs on
 *   7. effective chain — Claude tiers must route through the clawd pool
 *   8. chain auth — every non-Claude rung must have a usable auth profile
 *   9. eviction watchdog presence (launchd/systemd)
 *
 * Flags:
 *   --preflight   print the exact config keys to strip before a --force
 *                 install against an older installed manifest
 *   --probe       spend one cheap turn per account (plus the pool) proving
 *                 each login answers end-to-end
 *   --probe-pool  with --probe: the pool ref only, one turn total
 *   --raw         print login emails and session keys unmasked
 *   --verbose     list allowlist rungs, per-account verdicts, every surface
 *
 * Exit code: 0 all good, 1 any ❌.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describeOpenclawConfigError, describeOpenclawPathSource, resolveOpenclawPaths } from "./_shared.mjs";

// The OS home: Claude's native login dir (~/.claude) and the scheduler unit
// dirs hang off it. OpenClaw's own tree does NOT (#116): that follows
// OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH / OPENCLAW_HOME via OC below, so a
// relocated or second instance is diagnosed, never the default one.
const HOME = homedir();
const OC = resolveOpenclawPaths();
// OpenClaw's tracked install record (#85). Asking OpenClaw costs a process
// launch (about 2 s on an idle host), so skip it for an unconfigured install.
// Cache against the manifest and legacy record, with a one-day expiry.
let inspectText;
function loadInspectText(foundDir, configRecord) {
  const cacheFile = join(OC.multiClawdStateDir, "install-record.json");
  const recordKey = JSON.stringify({ source: configRecord?.source, version: configRecord?.version, installPath: configRecord?.installPath });
  let mtimeMs;
  try {
    mtimeMs = statSync(join(foundDir, "openclaw.plugin.json")).mtimeMs;
  } catch {
    /* raced with an uninstall; ask OpenClaw */
  }
  try {
    const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (cached?.installDir === foundDir && cached?.manifestMtimeMs === mtimeMs && cached?.recordKey === recordKey &&
      typeof cached?.checkedAt === "number" && Date.now() - cached.checkedAt < 24 * 60 * 60 * 1000 && cached?.install) {
      inspectText = JSON.stringify({ install: cached.install });
      return;
    }
  } catch {
    /* no cache yet */
  }
  try {
    inspectText = execFileSync("openclaw", ["plugins", "inspect", "multi-clawd", "--json"], {
      encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // Missing or older OpenClaw: the legacy config record is checked below.
    return;
  }
  try {
    const install = JSON.parse(inspectText)?.install;
    if (install && typeof install === "object" && typeof install.source === "string") {
      mkdirSync(dirname(cacheFile), { recursive: true });
      writeFileSync(
        cacheFile,
        JSON.stringify({ installDir: foundDir, manifestMtimeMs: mtimeMs, recordKey, checkedAt: Date.now(), install }, null, 2) + "\n",
      );
    }
  } catch {
    /* cache is an optimisation, never a requirement */
  }
}

function trackedInstallPath(configRecord) {
  try {
    const inspected = JSON.parse(inspectText ?? "");
    if (typeof inspected?.install?.installPath === "string") return inspected.install.installPath;
  } catch {
    // Fall back to the legacy config record.
  }
  return typeof configRecord?.installPath === "string" ? configRecord.installPath : undefined;
}

/**
 * Where is the plugin actually installed? Path installs land in
 * ~/.openclaw/extensions/multi-clawd; registry installs (npm spec) land in
 * ~/.openclaw/npm/projects/<pkg-hash>/node_modules/@drakon-systems/multi-clawd.
 * Prefer the extensions dir when both exist (it shadows), else the newest
 * npm-project install carrying a manifest.
 */
function resolveInstallDir() {
  const found = findInstallDirOnDisk();
  let config;
  try { config = JSON.parse(readFileSync(OC.configPath, "utf8")); } catch { /* no config */ }
  const record = config?.plugins?.installs?.["multi-clawd"];
  const legacyPath = typeof record?.installPath === "string" ? record.installPath : undefined;
  const hasFound = existsSync(join(found, "openclaw.plugin.json"));
  if (!hasFound && !record && !config?.plugins?.entries?.["multi-clawd"]) return found;
  const candidate = !hasFound && legacyPath && existsSync(join(legacyPath, "openclaw.plugin.json")) ? legacyPath : found;
  loadInspectText(candidate, record);
  const tracked = trackedInstallPath(record);
  if (tracked && existsSync(join(tracked, "openclaw.plugin.json"))) return tracked;
  return candidate;
}

function findInstallDirOnDisk() {
  const extDir = join(OC.extensionsDir, "multi-clawd");
  if (existsSync(join(extDir, "openclaw.plugin.json"))) return extDir;
  const projects = OC.npmProjectsDir;
  let best = extDir;
  let bestM = -1;
  try {
    for (const p of readdirSync(projects)) {
      if (!p.startsWith("drakon-systems-multi-clawd-")) continue;
      const dir = join(projects, p, "node_modules", "@drakon-systems", "multi-clawd");
      const manifest = join(dir, "openclaw.plugin.json");
      if (!existsSync(manifest)) continue;
      const m = statSync(manifest).mtimeMs;
      if (m > bestM) {
        bestM = m;
        best = dir;
      }
    }
  } catch {
    /* no npm projects dir */
  }
  return best;
}
const EXT_DIR = resolveInstallDir();
const CONFIG_PATH = OC.configPath;
const STATE_DIR = OC.multiClawdStateDir;
const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const args = new Set(process.argv.slice(2));
// Hoisted: doctor output is pasted into issues and support threads, so every
// section that can print an identifying value (login emails in §4/§6, session
// keys in §7) masks by default and honours the same single --raw opt-in.
const VERBOSE = process.env.DOCTOR_VERBOSE === "1" || args.has("--verbose");
const RAW = process.env.DOCTOR_RAW === "1" || args.has("--raw");
let failures = 0;
const ok = (msg) => console.log(`  ✅ ${msg}`);
const warn = (msg) => console.log(`  ⚠️  ${msg}`);
const note = (msg) => console.log(`  ℹ️  ${msg}`);
const bad = (msg) => {
  failures++;
  console.log(`  ❌ ${msg}`);
};

function expandHome(p) {
  if (p === "~") return HOME;
  if (p?.startsWith("~/")) return join(HOME, p.slice(2));
  return p;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Import a compiled module, preferring the INSTALLED plugin so findings
 * describe the artifact that actually runs — but falling back to this
 * checkout when the installed copy predates an export doctor needs.
 *
 * The fallback is the point: a bare `import(EXT).catch(() => import(REPO))`
 * only catches a missing FILE. An older installed dist that loads fine but
 * lacks a newly added export produced `X is not a function` mid-report, with
 * every earlier section already printed as if all was well.
 */
async function importDist(file, required = [], prefer = "installed") {
  // `prefer: "cli"` for pure static analysis (the chain audits): that logic is
  // doctor's own, so it must run at the CLI's version. Mixing the two — a new
  // section reading the checkout while an older section read the install —
  // produced two different views of the same config in one report.
  const dirs = prefer === "cli" ? [REPO_DIR, EXT_DIR] : [EXT_DIR, REPO_DIR];
  const candidates = dirs.map((d) => join(d, "dist", file));
  let firstError;
  for (const path of candidates) {
    try {
      const mod = await import(path);
      if (required.every((name) => typeof mod[name] === "function")) return mod;
    } catch (err) {
      firstError ??= err;
    }
  }
  throw firstError ?? new Error(`no usable dist/${file} (missing: ${required.join(", ")})`);
}

function newestMtime(dir, exts) {
  let newest = 0;
  let newestFile = "";
  try {
    for (const f of readdirSync(dir)) {
      if (!exts.some((e) => f.endsWith(e))) continue;
      const m = statSync(join(dir, f)).mtimeMs;
      if (m > newest) {
        newest = m;
        newestFile = f;
      }
    }
  } catch {
    /* missing dir */
  }
  return { newest, newestFile };
}

console.log("multi-clawd doctor\n");

// #117: every other command stops with one actionable line when the OpenClaw
// config is missing, unreadable or malformed. Doctor used to swallow the error
// and evaluate each check against `{}`, printing green lines derived from a
// file that was never read. Stop here instead, before any check can run.
let config;
try {
  config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
} catch (err) {
  console.error(`doctor: ${describeOpenclawConfigError(err, CONFIG_PATH)}`);
  process.exit(1);
}

// ── 1. install + manifest/config agreement ─────────────────────────────────
console.log("install & config");
const manifest = readJson(join(EXT_DIR, "openclaw.plugin.json"));
const entry = config?.plugins?.entries?.["multi-clawd"];
const pluginConfig = entry?.config ?? {};
if (!manifest) bad(`no installed manifest at ${EXT_DIR}`);
else ok(`installed at ${EXT_DIR}`);
// Which instance this report describes (#116): the config path actually read,
// and the variable that chose it when the environment did.
note(`config ${CONFIG_PATH}${describeOpenclawPathSource(OC.configSource)}`);

// Doctor itself ships in the CLI half, so a stale CLI means these very
// findings were produced by older logic than the plugin they describe. That
// has to be the first thing reported, or every line below is suspect.
{
  // REPO_DIR first, unlike the health imports below: this is CLI-side logic and
  // doctor IS the CLI half, so it must use its own copy. Reaching for the
  // plugin's copy would ask a possibly-older artifact whether it is older.
  const uc = await import(join(REPO_DIR, "dist", "update-core.js")).catch(() =>
    import(join(EXT_DIR, "dist", "update-core.js")).catch(() => undefined),
  );
  const cliVer = readJson(join(REPO_DIR, "package.json"))?.version;
  const pluginVer = manifest?.version;
  const skewNote =
    uc && cliVer && typeof uc.formatCliSkew === "function"
      ? uc.formatCliSkew({
          cliVersion: cliVer,
          pluginVersion: pluginVer,
          installKind: uc.detectCliInstallKind(REPO_DIR),
          pkg: "@drakon-systems/multi-clawd",
        })
      : undefined;
  if (skewNote) warn(skewNote);
  else if (cliVer && pluginVer) ok(`CLI and plugin both v${cliVer}`);

  if (uc && typeof uc.parseInstallRecord === "function" && typeof uc.classifyInstallSource === "function") {
    const source = uc.classifyInstallSource(uc.parseInstallRecord(inspectText, config));
    if (source?.level === "ok") ok(source.text);
    else if (source?.level === "warn") warn(source.text);
    else if (source?.level === "note") note(source.text);
  }

  // Is the installed plugin behind what npm publishes? Nothing else asks:
  // `openclaw plugins update --all` compares against the PINNED spec and so
  // always reports a pinned plugin up to date (found 1 Aug 2026), and doctor
  // did no registry lookup at all. Cached, short-timeout, and silent when the
  // registry cannot be reached — an offline box has no finding to report.
  if (uc && pluginVer && typeof uc.formatRegistryLag === "function") {
    const cacheFile = join(STATE_DIR, "registry-check.json");
    const cached = readJson(cacheFile);
    let latest = uc.registryCacheIsFresh(cached?.checkedAt, Date.now())
      ? cached?.latest
      : undefined;
    if (!latest) {
      try {
        latest = execFileSync("npm", ["view", "@drakon-systems/multi-clawd", "version"], {
          encoding: "utf8",
          timeout: 8000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        try {
          mkdirSync(STATE_DIR, { recursive: true });
          writeFileSync(
            cacheFile,
            JSON.stringify({ latest, checkedAt: Date.now() }, null, 2) + "\n",
          );
        } catch {
          /* cache is an optimisation, never a requirement */
        }
      } catch {
        latest = undefined; // offline / registry down — stay silent
      }
    }
    const lag = uc.formatRegistryLag({ installed: pluginVer, latest });
    if (lag?.level === "warn") warn(lag.text);
    else if (lag?.level === "ok") ok(lag.text);
  }
}
if (!entry) bad("no plugins.entries[\"multi-clawd\"] in openclaw.json");
else if (entry.enabled !== true) bad("plugin entry present but not enabled");
else ok("plugin entry enabled");
const allow = config?.plugins?.allow;
if (Array.isArray(allow) && !allow.includes("multi-clawd")) {
  bad('plugins.allow exists but does not include "multi-clawd"');
} else ok("plugins.allow OK");

const unknownKeys = [];
if (manifest && pluginConfig) {
  const schemaProps = manifest.configSchema?.properties ?? {};
  for (const key of Object.keys(pluginConfig)) {
    if (!schemaProps[key]) unknownKeys.push(key);
  }
  const accountProps = schemaProps.accounts?.items?.properties ?? {};
  for (const [i, account] of (pluginConfig.accounts ?? []).entries()) {
    for (const key of Object.keys(account)) {
      if (!accountProps[key]) unknownKeys.push(`accounts[${i}].${key}`);
    }
  }
  const poolProps = schemaProps.pool?.properties ?? {};
  for (const key of Object.keys(pluginConfig.pool ?? {})) {
    if (!poolProps[key]) unknownKeys.push(`pool.${key}`);
  }
}
if (unknownKeys.length > 0) {
  bad(
    `config keys the INSTALLED manifest does not know: ${unknownKeys.join(", ")} — a --force install will refuse. Strip them, install, re-add (SETUP-AGENT.md §6).`,
  );
} else ok("config keys all known to installed manifest");
if (args.has("--preflight")) {
  console.log(
    unknownKeys.length > 0
      ? `\npreflight: strip these keys first → ${unknownKeys.join(", ")}\n`
      : "\npreflight: config is manifest-clean; --force install is safe as-is\n",
  );
}

// ── 2. dist freshness ───────────────────────────────────────────────────────
console.log("build artifacts");
// Tolerance matters: `openclaw plugins install` copies dist/ before src/ with
// fresh mtimes, so the installed copy's src is always seconds "newer". A
// genuinely stale dist (pulled src, forgot to build) lags by minutes-to-days.
const STALE_TOLERANCE_MS = 120_000;
for (const [label, dir] of [["installed", EXT_DIR], ["checkout", REPO_DIR]]) {
  const src = newestMtime(join(dir, "src"), [".ts"]);
  const dist = newestMtime(join(dir, "dist"), [".js"]);
  if (src.newest === 0) continue;
  if (dist.newest === 0) bad(`${label}: no dist/ — run npm run build`);
  else if (src.newest > dist.newest + STALE_TOLERANCE_MS)
    bad(`${label}: dist is STALE (src ${src.newestFile} newer than dist) — run npm run build`);
  else ok(`${label}: dist fresh`);
}

// ── 3. claude CLI + PATH ────────────────────────────────────────────────────
console.log("claude CLI");
try {
  const v = execFileSync("claude", ["--version"], { encoding: "utf8", timeout: 15000 }).trim();
  ok(`claude on PATH (${v.split("\n")[0]})`);
} catch {
  bad("claude CLI not found on PATH");
}

// ── 4. account credentials (values never printed) ──────────────────────────
console.log("account credentials");
// "cli": judging a credential source is doctor's own diagnostic (see the
// identity import below). The store module carries the system I/O; both must
// come from the same build so the io matches the judge.
const { assessAccountCredential } = await importDist(
  "login-health.js",
  ["assessAccountCredential"],
  "cli",
);
const { createSystemCredentialIo, findCredentialCopies, describeSplitStore } = await importDist(
  "credential-store.js",
  ["createSystemCredentialIo", "findCredentialCopies", "describeSplitStore"],
  "cli",
);
const { summarizeWindowUsage, classifyAccountHealth, overdueProbeAccount, lastAuthSuccessAt, sevenDayReset } =
  await importDist("health.js", [
    "summarizeWindowUsage",
    "classifyAccountHealth",
    "overdueProbeAccount",
    "lastAuthSuccessAt",
    "sevenDayReset",
  ]);
const { DEFAULT_UTILIZATION_THRESHOLD } = await import(join(REPO_DIR, "dist", "health.js"));
// "cli", like the chain audits: resolving WHICH login backs an account is
// doctor's own diagnostic, not a description of the running plugin's
// behaviour. Asking the installed copy meant a fix to the resolver could not
// take effect until the plugin itself was reinstalled — so the CLI reported a
// bug it had already been taught not to make.
const {
  resolveAccountIdentity,
  describeIdentity,
  findDuplicateLogins,
  maskEmail,
  nativeDefaultConfigDir,
} = await importDist(
  "account-identity.js",
  ["resolveAccountIdentity", "describeIdentity", "findDuplicateLogins", "maskEmail", "nativeDefaultConfigDir"],
  "cli",
);
const { decideStickySelection } = await importDist("sticky.js", ["decideStickySelection"]);
// #92: the spread strategy ranks by the shim's served-launch journal; doctor
// re-reads the same file with the same window so its answer is the launch's.
// `required` names must be functions: HISTORY_FILE is a string, so it is
// read off the module rather than listed, or the fallback would reject both
// candidates and an install that predates history.js would fail doctor.
const historyModule = await importDist("history.js", ["readHistory"]);
const readHistory = historyModule.readHistory;
const HISTORY_FILE = typeof historyModule.HISTORY_FILE === "string" ? historyModule.HISTORY_FILE : "history.jsonl";
const { spreadStatsFromHistory, spreadWindowMs, withSpreadStats, describeWindow } = await importDist(
  "spread.js", ["spreadStatsFromHistory", "spreadWindowMs", "withSpreadStats", "describeWindow"],
);
// Keychain reads name the account the Claude CLI uses (`-a`), never just the
// service. Token values are reduced to expiry metadata where they are read and
// are never printed.
const io = createSystemCredentialIo();
// A native account's child runs with CLAUDE_CONFIG_DIR CLEARED (the pool strips
// it before every launch), so its login lives under the real home whatever
// this shell says. Doctor run inside an agent session served by the pool
// inherits the serving account's dir; honouring it resolved "native" from that
// account and reported two distinct logins as one.
const nativeDir = nativeDefaultConfigDir(process.env, HOME);
if (nativeDir.ignored) {
  note(
    `CLAUDE_CONFIG_DIR=${nativeDir.ignored} is set in this shell — ignored: a native account runs ` +
      `with it cleared, so native is resolved from ${nativeDir.dir}`,
  );
}
const identityIo = {
  readFile: (p) => readFileSync(expandHome(p), "utf8"),
  expandHome,
  defaultConfigDir: nativeDir.dir,
  homeDir: HOME,
};
/**
 * Last time the CLI's login for this account was accepted. The shim's file
 * only: the usage poll authenticates with the credentials FILE, which on a
 * split store is not the copy the CLI reads, so it proves nothing here.
 */
function authProofAt(accountId) {
  return lastAuthSuccessAt(readJson(join(STATE_DIR, `${accountId}.json`)));
}
const accounts = pluginConfig.accounts ?? [];
const identities = [];
if (accounts.length === 0) warn("no accounts configured");
for (const account of accounts) {
  if (account.disabled === true) note(`${account.id}: disabled by operator`);
  // WHO this account is, before WHETHER its credential works. An id is a
  // label the operator chose; the login is the thing quota is spent against,
  // and the two drift apart silently (a config dir re-logged-in as the wrong
  // user looks perfectly healthy on every other line of this report).
  const identity = resolveAccountIdentity(account, identityIo);
  identities.push(identity);
  const source = account.native
    ? `native login, ${identity.source ?? identityIo.defaultConfigDir}`
    : account.configDir
      ? `config dir ${account.configDir}`
      : account.oauthTokenFile
        ? "token file"
        : account.oauthTokenRef
          ? "token ref"
          : "no declared source";
  if (identity.status === "resolved") {
    note(`${account.id} → ${describeIdentity(identity, { raw: RAW })} (${source})`);
  } else if (account.oauthTokenFile || account.oauthTokenRef) {
    // Expected, not a fault: the identity is inside the token. Proving it
    // would cost a real turn, which doctor does not spend unless --probe.
    note(`${account.id} → login not knowable at rest (${source}) — ${identity.reason}`);
  } else {
    warn(`${account.id}: cannot tell which Claude login this is — ${identity.reason}`);
  }
  // RUNTIME credential health first: the source check below only proves a
  // credential EXISTS, and #8 is exactly the case where a present credential
  // is a session the Claude CLI has already rejected. A recorded runtime
  // failure is the stronger evidence, so it is reported as such.
  // The record stands until a successful turn (or a re-login) clears it, so
  // its age changes the wording, never the verdict.
  const recorded = readJson(join(STATE_DIR, `${account.id}.json`))?.credential;
  if (recorded?.status === "failed") {
    const ageOf = (at) => {
      const min = Math.max(0, Math.round((Date.now() - at) / 60000));
      return min < 90 ? `${min}m` : `${Math.round(min / 60)}h`;
    };
    const age = ageOf(recorded.seenAt);
    // #221: an organisation denial. The stored cause decides; the wording is
    // accepted too, as in src/shim-core.ts `isOrgAccessDenial` (the pattern is
    // ORG_ACCESS_DISABLED_RE, kept here as a literal so doctor does not
    // depend on a newer dist export). Signing in again cannot fix it, and
    // while it stands the pool launches nothing.
    const accessDisabled =
      recorded.cause === "org_access_disabled" ||
      (typeof recorded.reason === "string" &&
        /organi[sz]ation has disabled .{0,40}subscription access/i.test(recorded.reason));
    bad(
      `${account.id}: the Claude CLI rejected this login ${age} ago${
        recorded.reason ? ` (${recorded.reason})` : ""
      } and no successful turn has been seen since — ` +
        (accessDisabled
          ? (typeof recorded.causeSeenAt === "number" && recorded.causeSeenAt !== recorded.seenAt
              ? `before that, ${ageOf(recorded.causeSeenAt)} ago, the CLI reported that `
              : "") +
            "its organization has disabled Claude subscription access for Claude Code; a pool it is an enabled " +
            "member of is stopped and does not route to another account on its own. Ask the organization's " +
            "admin to enable access, then prove it with `multi-clawd doctor --probe` (logging in again does not " +
            `lift this; where agents.defaults.modelPolicy.allow is set, the probe needs \`${account.id}/*\` in it)`
          : `fix with \`multi-clawd login ${account.id}\`, or prove an out-of-band fix with ` +
            `\`multi-clawd doctor --probe\``),
    );
  } else if (account.oauthTokenRef) {
    warn(`${account.id}: oauthTokenRef — validated by the gateway's async probe, not doctor`);
  } else {
    const check = assessAccountCredential(account, io, { proof: { lastSuccessAt: authProofAt(account.id) } });
    if (check.status === "ok") ok(`${account.id}: credential verified — ${check.detail ?? "ok"}`);
    else if (check.status === "unverified") {
      // Not a failure (an idle account's access token expires routinely), and
      // never "alive": a dead refresh token looks exactly like this at rest.
      warn(
        `${account.id}: credential UNVERIFIED — ${check.reason}. The next turn on it refreshes or ` +
          `fails; prove it now with \`multi-clawd doctor --probe\``,
      );
    } else if (check.status === "unknown") warn(`${account.id}: cannot verify (${check.reason ?? "no source"})`);
    else bad(`${account.id}: ${check.reason}`);
  }
  // Credential split-store: more than one copy of this login's OAuth
  // credential. Refresh tokens rotate, so once the copies diverge only the one
  // refreshed last can still refresh — and the copy a tool happens to read
  // decides whether it sees a live login or a dead one. Warn-level: the CLI's
  // own copy may be fine today; this is the early warning.
  const split = findCredentialCopies(account, io);
  if (split.status === "split") {
    const text = describeSplitStore(split, Date.now());
    warn(`credential split-store — ${text.headline}`);
    for (const line of text.copies) console.log(`       · ${line}`);
    console.log(`       remedy: ${text.remedy}`);
  } else if (split.status !== "n/a" && VERBOSE) {
    note(`${account.id}: credential split-store — ${split.status === "single" ? "one copy" : "no stored copy"}`);
  }
  if (split.incomplete) {
    note(`${account.id}: credential split-store check incomplete — the Keychain could not be listed, so same-service duplicates may be missed`);
  }
}

// Two ids, one login. This is the failure the rest of doctor cannot see: every
// section still says READY while "failover" rotates onto the quota it just
// exhausted. Scoped to pool members when a pool exists — outside a pool,
// sharing a login is a legitimate way to run two profiles of one account.
{
  const poolMembers = pluginConfig.pool?.accounts;
  const scoped = Array.isArray(poolMembers)
    ? identities.filter((i) => poolMembers.includes(i.accountId))
    : identities;
  for (const dupe of findDuplicateLogins(scoped)) {
    const who = dupe.email
      ? ` (${RAW ? dupe.email : maskEmail(dupe.email)})`
      : "";
    bad(
      `${dupe.accountIds.join(" and ")} are the SAME Claude login${who} — rotating between them ` +
        `buys no extra quota. Log one of them into a different account (\`multi-clawd login <account>\`).`,
    );
  }
  if (scoped.filter((i) => i.status === "resolved").length > 1 && findDuplicateLogins(scoped).length === 0) {
    ok("pool accounts are distinct Claude logins");
  }
}

// ── 5. telemetry state ──────────────────────────────────────────────────────
console.log("rate-limit telemetry");
for (const account of accounts) {
  const state = readJson(join(STATE_DIR, `${account.id}.json`));
  if (!state) {
    warn(`${account.id}: no health state yet (fills after its first turn)`);
    continue;
  }
  const ageMin = Math.round((Date.now() - (state.updatedAt ?? 0)) / 60000);
  // A window whose own reset has PASSED describes the previous cycle, and the
  // rotation logic already voids it ("a passed reset voids the observation",
  // health.ts). Doctor used to print it raw beside a fresh `(0m old)` stamp,
  // so a five-day-dead `seven_day@96%` read as "96% used right now" when
  // nothing was acting on it. The age stamp is the age of the OBSERVATION,
  // never the window's validity.
  //
  // `summarizeWindowUsage` is the same function `explain` uses, so all three
  // surfaces — rotation, explain, doctor — agree on what counts as live
  // rather than each carrying its own copy of the rule.
  const live = new Set(
    summarizeWindowUsage(state, { staleAfterMs: pluginConfig.pool?.staleAfterMs }, Date.now()).map(
      (u) => u.window,
    ),
  );
  const windows = Object.entries(state.windows ?? {})
    .map(([w, d]) => {
      const hasUtil = typeof d.utilization === "number";
      const util = hasUtil ? `@${Math.round(d.utilization * 100)}%` : "";
      // Only utilization-bearing account windows are summarised; a window
      // carrying a number that did NOT survive is one the pool ignores.
      const stale = hasUtil && !w.startsWith("model:") && !live.has(w);
      return `${w}:${d.status}${util}${stale ? " (expired — ignored)" : ""}`;
    })
    .join(" ");
  ok(`${account.id}: ${windows || "no windows"} (observed ${ageMin}m ago)`);
}

// ── 6. pool ─────────────────────────────────────────────────────────────────
console.log("pool");
const pool = pluginConfig.pool;
if (!pool) warn("no pool configured — direct backends only, no proactive rotation");
else {
  const configuredMembers = (pool.accounts ?? []).filter((id) => accounts.some((a) => a.id === id));
  const members = configuredMembers.filter((id) => accounts.some((a) => a.id === id && a.disabled !== true));
  const { isModernClaudeModelId } = await importDist("models.js", ["isModernClaudeModelId"], "cli");
  const hasDegradeLadder = (pool.degrade?.ladder ?? []).some(isModernClaudeModelId);
  if (members.length === 0 && configuredMembers.length > 0) bad("pool.accounts[].disabled: every pool member is disabled");
  if (members.length === 1 && configuredMembers.length > 1) {
    warn(`pool "${pool.id ?? "clawd"}" has 1 valid member(s); other configured members are disabled — pool remains available`);
  } else if (members.length === 1 && hasDegradeLadder) {
    note(`pool "${pool.id ?? "clawd"}" has 1 valid member(s) with a degrade ladder; pool remains available`);
  } else if (members.length < 2) bad(`pool "${pool.id ?? "clawd"}" has ${members.length} valid member(s); needs ≥ 2`);
  else ok(`pool "${pool.id ?? "clawd"}": ${members.join(" → ")}`);
  const generalThreshold = pool.utilizationThreshold ?? DEFAULT_UTILIZATION_THRESHOLD;
  const weeklyThreshold = pool.weeklyUtilizationThreshold ?? generalThreshold;
  note(`thresholds: general ${Math.round(generalThreshold * 100)}%, weekly ${Math.round(weeklyThreshold * 100)}%${pool.weeklyUtilizationThreshold === undefined ? " (follows general)" : ""}`);
  // Setup-token members: what they do and do not get, said once, plainly.
  const tokenMembers = members
    .map((id) => accounts.find((a) => a.id === id))
    .filter((a) => a && !a.native && (a.oauthTokenFile || a.oauthTokenRef));
  if (tokenMembers.length > 0 && pool.usagePoll?.enabled !== false) {
    note(
      `usage poll: ${tokenMembers.map((a) => a.id).join(", ")} not polled — a setup-token carries only the ` +
        `user:inference scope and the usage endpoint needs user:profile (upstream claude-code #11985). ` +
        `Rotation for ${tokenMembers.length === 1 ? "it" : "them"} runs on stream telemetry: each turn's ` +
        `rate-limit events still trigger the threshold and 5-hour-warning rules, but an idle account is ` +
        `not re-measured between turns and there is no 95% usage alert.`,
    );
  }
  const refOnly = tokenMembers.filter((a) => !a.oauthTokenFile);
  if (refOnly.length > 0) {
    note(
      `in-turn retry: ${refOnly.map((a) => a.id).join(", ")} (oauthTokenRef) cannot be a mid-turn retry ` +
        `target — the shim never receives secret values, and a reference has no file it could read. ` +
        `${refOnly.length === 1 ? "It rotates" : "They rotate"} at the next launch instead.`,
    );
  }
  const sticky = readJson(join(STATE_DIR, `pool-${pool.id ?? "clawd"}.sticky.json`));

  // WHICH ACCOUNT IS ACTUALLY BEING USED. Everything above describes the pool
  // as configured; this answers the question an operator actually asks — whose
  // subscription does the next turn spend? Re-run the real selection (the same
  // classify → sticky-dwell decision index.ts makes at launch) rather than
  // inferring it from the sticky file, because "no sticky" means home, a live
  // sticky can be about to expire, and health outranks both.
  if (members.length > 0) {
    const now = Date.now();
    const healthOptions = {
      staleAfterMs: pool.staleAfterMs,
      utilizationThreshold: pool.utilizationThreshold,
      weeklyUtilizationThreshold: pool.weeklyUtilizationThreshold,
      rotateOnOverage: pool.rotateOnOverage,
    };
    const rawVerdicts = members.map((id) => {
      const state = readJson(join(STATE_DIR, `${id}.json`));
      const health = classifyAccountHealth(state, healthOptions, now);
      return { id, verdict: health.verdict, utilization: health.utilization, orgAccessDenied: health.orgAccessDenied === true,
        sevenDayResetsAt: pool.strategy === "reset-aware" ? sevenDayReset(state, healthOptions, now) : undefined };
    });
    // #221: the launch path refuses before it selects while a member's
    // organisation has disabled subscription access. Report that, not the
    // account a selection would have landed on.
    const deniedMembers = rawVerdicts.filter((v) => v.orgAccessDenied).map((v) => v.id);
    const verdicts = pool.strategy === "spread"
      ? withSpreadStats(rawVerdicts, spreadStatsFromHistory(readHistory(join(STATE_DIR, HISTORY_FILE)), now, spreadWindowMs(pool.spreadWindowMs)))
      : rawVerdicts;
    const decision = decideStickySelection({
      verdicts,
      sticky,
      nowMs: now,
      minDwellMs: pool.minDwellMs,
      strategy: pool.strategy,
    });
    const identity = identities.find((i) => i.accountId === decision.account);
    const who =
      identity?.status === "resolved" ? ` (${describeIdentity(identity, { raw: RAW })})` : "";
    const verdict = verdicts.find((v) => v.id === decision.account)?.verdict ?? "no_data";
    const home = members[0];
    if (deniedMembers.length > 0) {
      bad(
        `pool is STOPPED — ${deniedMembers.join(", ")} ${deniedMembers.length === 1 ? "is" : "are"} refused by ` +
          `${deniedMembers.length === 1 ? "its" : "their"} organization (subscription access for Claude Code disabled); ` +
          `no pooled turn is launched and no other account is chosen until that is resolved`,
      );
    } else if (pool.strategy === "spread") {
      // No home under spread: a launch off the first member is a placement,
      // not a rotation, so it is never reported as one.
      const picked = verdicts.find((v) => v.id === decision.account);
      ok(
        `next new session on ${decision.account}${who} — spread, ${picked?.servedInWindow ?? 0} served in the last ${
          describeWindow(spreadWindowMs(pool.spreadWindowMs))}, health ${verdict}; existing sessions stay on their serving account`,
      );
    } else if (decision.account === home) {
      ok(`serving on ${decision.account}${who} — home account, health ${verdict}`);
      if (sticky) {
        note(
          `sticky to ${sticky.account} (since ${new Date(sticky.since).toISOString()}) is spent — ` +
            `the next turn returns home`,
        );
      }
    } else {
      // Rotated away from home is normal operation, not a fault: warn so it is
      // visible, never bad, or a healthy rotation would flip READY.
      warn(
        `serving on ${decision.account}${who} — ROTATED off home (${home} is ${
          verdicts[0].verdict
        })${sticky ? `, sticky since ${new Date(sticky.since).toISOString()}` : ""}`,
      );
    }
    // The launch decision is model-aware (a 429 can bench one account for one
    // model only); doctor has no model in hand, so the line above is the
    // account-wide answer. A model limit is therefore reported separately, per
    // model, from the same classifier the launch uses — "health ok" beside an
    // account that refuses every turn for one model read as a clean bill of
    // health during the very outage it should have named (#26).
    const limitedModels = new Set();
    for (const id of members) {
      const state = readJson(join(STATE_DIR, `${id}.json`));
      for (const key of Object.keys(state?.windows ?? {})) {
        if (key.startsWith("model:")) limitedModels.add(key.slice("model:".length));
      }
    }
    for (const model of [...limitedModels].sort()) {
      const perAccount = members.map((id) => {
        const health = classifyAccountHealth(
          readJson(join(STATE_DIR, `${id}.json`)),
          healthOptions,
          now,
          model,
        );
        return { id, verdict: health.verdict, observedAt: health.observedAt, resumeAt: health.resumeAt };
      });
      const limited = perAccount.filter((v) => v.verdict === "exhausted");
      if (limited.length === 0) continue;
      const detail = limited
        .map((v) => {
          const ageMin = typeof v.observedAt === "number" ? Math.round((now - v.observedAt) / 60000) : undefined;
          const seen =
            ageMin === undefined
              ? ""
              : `, seen ${ageMin < 90 ? `${ageMin}m` : `${Math.round(ageMin / 60)}h`} ago`;
          const until =
            typeof v.resumeAt === "number" ? ` until ${new Date(v.resumeAt).toISOString()}` : "";
          return `${v.id}${until}${seen}`;
        })
        .join("; ");
      if (limited.length === perAccount.length) {
        const probe = overdueProbeAccount(perAccount, now);
        bad(
          `${model}: EVERY account is limited (${detail}) — turns for this model fall through to ` +
            `the host's chain${
              probe ? `; the next launch re-tests ${probe}, whose rejection is the oldest` : ""
            }`,
        );
      } else {
        warn(`${model}: limited on ${detail} — served by the remaining account(s)`);
      }
    }
    if (VERBOSE) {
      note(`account-wide verdicts: ${verdicts.map((v) => `${v.id}:${v.verdict}`).join(" ")}`);
    }
  }
}

// ── 7. effective chain (pool-bypass sweep — CASE 1 config + CASE 2 session) ──
//
// CASE 1: a STATIC, at-rest scan of openclaw.json. Every Claude model reference
// under `agents` must route through the clawd pool; a Claude tier pinned to
// `anthropic/…`, `claude-cli/…`, or a single `claw<N>/…` account silently
// defeats cross-account failover — yet doctor used to still say READY (e.g.
// a Claude fallback pinned to `anthropic/claude-fable-5`).
//
// CASE 2: a STATIC scan of session state. A persisted per-session `/model`
// override (`~/.openclaw/agents/<agent>/sessions/sessions.json`) bypasses the
// pool exactly like a config pin but lives outside openclaw.json — invisible to
// case 1. Same off-pool predicate, same warn classes.
//
// Both emit warn(), never bad(): a box may *intentionally* pin one account or
// one session, so neither may flip the exit code / READY.
console.log("effective chain");
if (!pool) {
  // No clawd pool ⇒ nothing to bypass; skip the whole section (mirrors §6).
} else {
  const { auditEffectiveChain, auditSessionOverrides, maskSessionKey } = await importDist(
    "chain-audit.js",
    ["auditEffectiveChain", "auditSessionOverrides", "maskSessionKey"],
    "cli",
  );
  const poolId = pool.id ?? "clawd";
  // v1.9: anthropic/* rungs are pooled when the direct route serves two accounts.
  let directPooled = false;
  try {
    const dr = await importDist("direct-route.js", ["directRoutePools"], "cli");
    directPooled = dr.directRoutePools(accounts, pluginConfig.directRoute);
  } catch {
    /* dist predates the direct route */
  }
  // Session keys embed the operator's private channel id (e.g. a Telegram chat
  // id). Mask the id tail by default so doctor output is safe to paste into
  // issues/support threads; `--raw` (hoisted, shared with the login identities
  // in §4/§6) restores full keys for local exact-match debugging. Only case-2
  // session surfaces carry a key; config surfaces don't.
  const renderSurface = (surface) =>
    RAW ? surface : surface.replace(/^session (.+)$/, (_m, k) => `session ${maskSessionKey(k)}`);

  // ── case 1: config-level refs ──────────────────────────────────────────────
  const findings = auditEffectiveChain(config, poolId, { directPooled });
  const warns = findings.filter((f) => f.severity === "warn");
  const notes = findings.filter((f) => f.severity === "note");
  for (const f of warns) warn(`${f.surface}: ${f.ref} ${f.reason}`);
  // Allowlist entries are registered-but-not-live rungs: informational only,
  // and there are typically many (every non-pool Claude id someone MAY ref).
  // Collapse to one line so the section stays scannable; DOCTOR_VERBOSE lists
  // them. A dead-noisy section trains people to skip it — the opposite of the
  // point. (Live-tier bypasses above are always listed in full.)
  if (notes.length > 0) {
    if (VERBOSE) {
      for (const f of notes) {
        note(`${f.surface}: ${f.ref} (allowlist entry, not a live tier) ${f.reason}`);
      }
    } else {
      note(
        `${notes.length} allowlist rung(s) name a non-pool Claude ref (registered, not a live tier) — run with --verbose to list`,
      );
    }
  }
  if (warns.length === 0) ok(`effective chain: all live Claude tiers route through the ${poolId} pool`);

  // ── case 2: session-level /model overrides ─────────────────────────────────
  // Enumerate every agent's session store — the 2026.8.x per-agent SQLite
  // database, or the older sessions.json map (src/session-store.ts owns the
  // where and the how). A store that is expected but absent/unreadable gets a
  // LOUD skip — never a silent pass; a missed off-pool pin is worse than an
  // extra line.
  const { locateSessionStore, readSessionStore } = await importDist("session-store.js", [
    "locateSessionStore",
    "readSessionStore",
  ]);
  const AGENTS_DIR = OC.agentsDir;
  const stores = [];
  try {
    for (const agent of readdirSync(AGENTS_DIR)) {
      const location = locateSessionStore(join(AGENTS_DIR, agent));
      if (location) stores.push(location);
    }
  } catch {
    /* no agents dir at all */
  }
  if (stores.length === 0) {
    note("session overrides: no agent session stores found (clean environment)");
  } else {
    let sessionWarns = 0;
    let readable = 0;
    for (const location of stores) {
      const read = await readSessionStore(location);
      if (!read.entries) {
        warn(`session-override check SKIPPED for ${location.path} (${read.error})`);
        continue;
      }
      readable++;
      if (read.skippedRows > 0) {
        warn(`${location.path}: ${read.skippedRows} session row(s) unparseable — those sessions were not audited`);
      }
      const sessionFindings = auditSessionOverrides(read.entries, true, { directPooled });
      for (const f of sessionFindings) {
        warn(`${renderSurface(f.surface)}: ${f.ref} ${f.reason}`);
        sessionWarns++;
      }
    }
    if (readable > 0 && sessionWarns === 0) ok("session overrides: no off-pool model pins");
  }
}

// ── 8. chain auth — can each non-Claude rung actually authenticate? ─────────
//
// §7 proves the chain is ROUTED correctly. It says nothing about whether the
// rungs it routes to hold a credential. A fallback whose provider has no
// eligible auth profile is a rung that does not exist, and the gap only shows
// up at the moment the tier above it dies — the one moment it was supposed to
// help. The auth store is read through the documented CLI (`models auth list
// --json`), never by guessing at its on-disk shape, and cached because that
// call costs seconds.
console.log("chain auth");
{
  const { auditChainAuth } = await importDist("chain-auth.js", ["auditChainAuth"], "cli");
  const { collectChainRefs } = await importDist("chain-audit.js", ["collectChainRefs"], "cli");
  const AUTH_CACHE_TTL_MS = 15 * 60 * 1000;
  const agentIds = Object.keys(config?.agents?.entries ?? {});
  // Which store answers for a surface that names no agent (agents.defaults,
  // cron sections): the default agent. `main` when it exists, else the first
  // configured entry — the same fallback the CLI applies.
  const defaultAgent = agentIds.includes("main") ? "main" : agentIds[0];

  function ownerOf(surface) {
    const entry = surface.match(/^agents\.entries\.([^.]+)\./)?.[1];
    if (entry) return entry;
    const list = surface.match(/^agents\.list\[([^\]]+)\]/)?.[1];
    if (list && agentIds.includes(list)) return list;
    const named = surface.match(/^agents\.([^.]+)\./)?.[1];
    if (named && agentIds.includes(named)) return named;
    return defaultAgent;
  }

  function loadProfiles(agentId) {
    const cacheFile = join(STATE_DIR, `auth-profiles-${agentId}.json`);
    const cached = readJson(cacheFile);
    if (cached && Date.now() - (cached.checkedAt ?? 0) < AUTH_CACHE_TTL_MS) {
      return { profiles: cached.profiles ?? [], cached: true };
    }
    try {
      const out = execFileSync(
        "openclaw",
        ["models", "auth", "list", "--agent", agentId, "--json"],
        { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "ignore"] },
      );
      const profiles = JSON.parse(out)?.profiles ?? [];
      try {
        mkdirSync(STATE_DIR, { recursive: true });
        writeFileSync(
          cacheFile,
          JSON.stringify({ profiles, checkedAt: Date.now() }, null, 2) + "\n",
        );
      } catch {
        /* cache is an optimisation, never a requirement */
      }
      return { profiles, cached: false };
    } catch (err) {
      // A LOUD skip. Silently passing here would turn "doctor could not read
      // the auth store" into "the chain is fine", which is the failure class
      // this whole section exists to remove.
      return { error: String(err).split("\n")[0].slice(0, 160) };
    }
  }

  const refs = collectChainRefs(config ?? {});
  const byAgent = new Map();
  for (const ref of refs) {
    const agentId = ownerOf(ref.surface);
    if (!agentId) continue;
    const list = byAgent.get(agentId) ?? [];
    list.push(ref);
    byAgent.set(agentId, list);
  }
  if (byAgent.size === 0) {
    note("no chain refs to check");
  }
  for (const [agentId, agentRefs] of [...byAgent.entries()].sort()) {
    const loaded = loadProfiles(agentId);
    if (loaded.error) {
      warn(`chain-auth check SKIPPED for agent ${agentId} — auth store unreadable (${loaded.error})`);
      continue;
    }
    const findings = auditChainAuth({
      refs: agentRefs,
      profiles: loaded.profiles,
      order: config?.auth?.order,
      poolId: pluginConfig.pool?.id ?? "clawd",
      nowMs: Date.now(),
    });
    if (findings.length === 0) {
      ok(`${agentId}: every live non-Claude rung has a usable auth profile`);
      continue;
    }
    for (const f of findings) {
      const where = VERBOSE ? ` [${f.surfaces.join(", ")}]` : ` [${f.surfaces[0]}${f.surfaces.length > 1 ? ` +${f.surfaces.length - 1}` : ""}]`;
      const line = `${agentId}: ${f.provider}${where} — ${f.reason}`;
      if (f.severity === "bad") bad(line);
      else if (f.severity === "warn") warn(line);
      else note(line);
    }
  }
}


// ── 8b. direct route — anthropic/* served by the pool's accounts (v1.9) ────
//
// Only when an account opts in with `direct`; otherwise this prints nothing,
// so doctor output for CLI-only setups is unchanged. Everything is read
// through OpenClaw's own CLI (auth list / order get / models status); token
// files are shape-checked without ever printing their contents.
if (accounts.some((a) => a && a.direct !== undefined && a.direct !== false)) {
  console.log("direct route (anthropic/*)");
  try {
    const dr = await importDist("direct-route.js", ["collectDirectMembers"], "cli");
    const rep = await importDist("direct-report.js", ["gatherDirectStatus", "parseProbeResults", "probeArgs"], "cli");
    const run = await importDist("openclaw-runner.js", ["createOpenclawRunner"], "cli");
    const shim = await importDist("shim-core.js", ["parseStoredState"], "cli");
    const hc = await importDist("hermes-core.js", ["parseClaudeSetupToken"], "cli");
    const directRoute = pluginConfig.directRoute ?? {};
    const agents = Array.isArray(directRoute.agents) && directRoute.agents.length > 0 ? directRoute.agents : ["main"];
    const runner = run.createOpenclawRunner(directRoute.openclawCommand ?? "openclaw");
    const { members } = dr.collectDirectMembers(accounts, pool?.accounts ?? []);
    // Credential sources, checked locally: present, private, setup-token shaped.
    for (const m of members) {
      if (m.source.kind !== "file") continue;
      const path = expandHome(m.source.path);
      try {
        const mode = statSync(path).mode & 0o777;
        hc.parseClaudeSetupToken(readFileSync(path, "utf8"));
        if (mode & 0o077) warn(`${m.accountId}: direct token file ${path} is mode ${mode.toString(8)} — chmod 600 it`);
        else ok(`${m.accountId}: direct token file present, 600, setup-token shaped`);
      } catch (err) {
        bad(`${m.accountId}: direct token file ${path} unusable — ${String(err?.message ?? err).slice(0, 160)}`);
      }
    }
    // #221: the snapshot with its pending deltas, as the gateway reads it, so
    // a denial published as a delta is not missed (see `direct` in cli.mjs).
    let journal;
    try {
      journal = await importDist("health-journal.js", ["readHealthStateFile"], "cli");
    } catch {
      /* older dist: the snapshot is all there is to read */
    }
    const readHealth = (id) => {
      const file = join(STATE_DIR, `${id}.json`);
      try {
        if (journal) return journal.readHealthStateFile(file);
        return shim.parseStoredState(readFileSync(file, "utf8"));
      } catch {
        return undefined;
      }
    };
    for (const agentId of agents) {
      const status = await rep.gatherDirectStatus({
        accounts,
        poolAccounts: pool?.accounts ?? [],
        agentId,
        runner,
        readHealth,
        healthOptions: {
          utilizationThreshold: pool?.utilizationThreshold,
          weeklyUtilizationThreshold: pool?.weeklyUtilizationThreshold,
          staleAfterMs: pool?.staleAfterMs,
          rotateOnOverage: pool?.rotateOnOverage,
        },
        configOrder: Array.isArray(config?.auth?.order?.anthropic) ? config.auth.order.anthropic : undefined,
        sticky: readJson(join(STATE_DIR, "direct-order.sticky.json")),
        minDwellMs: pool?.minDwellMs,
        strategy: pool?.strategy,
        nowMs: Date.now(),
      });
      if (!status) continue;
      for (const p of status.explain.problems) bad(`${p.accountId}: asked for the direct route but cannot join it — ${p.reason}`);
      for (const e of status.errors) warn(`agent ${agentId}: direct-route check partly SKIPPED — ${e}`);
      for (const m of status.explain.members) {
        const v = status.verdicts.find((x) => x.accountId === m.accountId)?.verdict ?? "no_data";
        if (m.stored === false) {
          bad(
            m.adopted
              ? `${m.accountId}: adopted profile ${m.profileId} is NOT stored for agent ${agentId} — store it yourself (openclaw models auth paste-token --provider anthropic --profile-id ${m.profileId}) or fix direct.profileId`
              : `${m.accountId}: ${m.profileId} is NOT stored for agent ${agentId} — run \`multi-clawd direct sync\``,
          );
        }
        else if (m.stored === true) ok(`${m.accountId}: ${m.profileId} stored for agent ${agentId} (health: ${v})`);
        if (m.cooldownUntil && m.cooldownUntil > Date.now()) {
          note(`${m.profileId} is cooling down (${m.cooldownReason ?? "cooldown"}) for ~${Math.ceil((m.cooldownUntil - Date.now()) / 60000)}m — OpenClaw skips it until then`);
        }
      }
      if (directRoute.manageOrder === false) {
        note(`agent ${agentId}: order management is off (directRoute.manageOrder: false)`);
      } else if (status.heldBy?.length) {
        // #221: the order is deliberately not moved; do not promise a change.
        bad(
          `agent ${agentId}: anthropic order is held — ${status.heldBy.join(", ")} ${status.heldBy.length === 1 ? "is" : "are"} ` +
            `refused by ${status.heldBy.length === 1 ? "its" : "their"} organization (subscription access disabled); ` +
            `nothing is reordered until that is resolved`,
        );
      } else if (status.pendingOrder) {
        warn(
          `agent ${agentId}: anthropic order is not in pool-health order yet — the gateway applies ${status.pendingOrder.join(" → ")} within a minute once this version is loaded (or run \`multi-clawd direct sync\`)`,
        );
      } else if (status.errors.length === 0) {
        ok(`agent ${agentId}: anthropic order is in pool-health order (${(status.explain.order ?? []).join(" → ")})`);
      }
      const unmanaged = (status.explain.order ?? []).filter((id) => !status.explain.members.some((m) => m.profileId === id));
      if (unmanaged.length > 0) {
        note(`agent ${agentId}: ${unmanaged.join(", ")} not managed by multi-clawd — kept after the pool's accounts`);
      }
      // Live probe: one tiny call per stored managed profile.
      if (args.has("--probe") && !args.has("--probe-pool")) {
        const ids = status.explain.members.filter((m) => m.stored).map((m) => m.profileId);
        if (ids.length > 0) {
          const r = await runner(rep.probeArgs(agentId, ids), { timeoutMs: 180000 });
          const results = r.code === 0 ? rep.parseProbeResults(r.stdout) : undefined;
          if (!results) warn(`agent ${agentId}: direct-route probe returned nothing parseable (exit ${r.code})`);
          for (const id of ids) {
            const res = results?.find((x) => x.profileId === id);
            if (!res) continue;
            if (res.status === "ok") ok(`${id}: live probe answered via the direct API`);
            else bad(`${id}: live probe ${res.status}${res.error ? ` — ${res.error}` : ""}`);
          }
        }
      }
    }
  } catch (err) {
    warn(`direct-route check SKIPPED — ${String(err?.message ?? err).split("\n")[0].slice(0, 160)}`);
  }
}

// ── 9. watchdog ─────────────────────────────────────────────────────────────
console.log("eviction watchdog");
let watchdogFound = false;
// A scheduler query that FAILS (no user session bus, no systemd, container)
// says nothing about whether a watchdog exists. Only a query that succeeded
// can confirm absence. Tool stderr is never inherited: it is raw noise.
let watchdogQueried = false;
const WATCHDOG_NAME = /multi-?clawd|eviction/;
try {
  const out = execFileSync("launchctl", ["list"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  watchdogQueried = true;
  if (out.includes("multiclawd")) watchdogFound = true;
} catch {
  /* not macOS, or launchctl could not be queried */
}
try {
  const out = execFileSync("systemctl", ["--user", "list-timers", "--all"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  watchdogQueried = true;
  if (WATCHDOG_NAME.test(out)) watchdogFound = true;
} catch {
  /* not systemd, or the user manager could not be queried */
}
if (!watchdogFound && !watchdogQueried) {
  // Query unavailable: fall back to the unit files on disk, which need no
  // running manager.
  for (const d of [join(HOME, "Library", "LaunchAgents"), join(HOME, ".config", "systemd", "user")]) {
    try {
      if (readdirSync(d).some((f) => /\.(plist|service|timer)$/.test(f) && WATCHDOG_NAME.test(f))) watchdogFound = true;
    } catch {
      /* no such directory */
    }
  }
}
if (watchdogFound) {
  // "Scheduled" is not enough: the unit points at a script INSIDE an install
  // dir, and installs move (path→registry migration, uninstall/reinstall).
  // An orphaned unit fires every tick against a missing file — silently.
  // Deliberately self-contained (no dist import): the check must work even
  // when the install itself is the thing that went missing.
  let orphan;
  for (const d of [
    join(HOME, "Library", "LaunchAgents"),
    join(HOME, ".config", "systemd", "user"),
  ]) {
    let files = [];
    try {
      files = readdirSync(d);
    } catch {
      continue;
    }
    for (const f of files) {
      // Only real unit files — launchd loads *.plist, systemd *.service/*.timer;
      // backups like *.plist.bak-... are inert and must not be flagged.
      if (!/\.(plist|service|timer)$/.test(f)) continue;
      let text;
      try {
        text = readFileSync(join(d, f), "utf8");
      } catch {
        continue;
      }
      const target = text.match(/[^<>\s="']*(?:eviction-watchdog|watchdog-launcher)\.mjs/)?.[0];
      if (target && !existsSync(target)) orphan = { file: join(d, f), target };
      else if (target && /[\\/]npm[\\/]projects[\\/]/.test(target)) {
        warn(
          `watchdog unit ${join(d, f)} points INTO the npm install dir — regenerated on every update, so it WILL orphan. Run the setup wizard (or \`update\`) to move it to the stable launcher.`,
        );
      }
    }
  }
  if (orphan) {
    bad(
      `watchdog unit ${orphan.file} points at a MISSING script (${orphan.target}) — it fails silently every tick. Repoint it at ${join(EXT_DIR, "scripts", "eviction-watchdog.mjs")} or run the setup wizard to repair.`,
    );
  } else ok("watchdog scheduled");
} else if (watchdogQueried) {
  warn("no watchdog found (needed until openclaw#107596 ships — see README)");
} else {
  note("could not query the scheduler (no user session or no systemd/launchd) and found no watchdog unit file — watchdog state unknown. Run doctor from a normal login session to confirm.");
}

// ── 10. optional live probe ─────────────────────────────────────────────────
if (args.has("--probe")) {
  // EVERY account, not just the pool ref. The pool ref proves whichever
  // account selection happens to pick right now — so a dead second account
  // stayed invisible until the day rotation needed it, which is the day it
  // could least afford to be wrong. One turn per account plus one for the
  // pool; `--probe-pool` keeps the old single-turn behaviour.
  const model = pool?.defaultModel ?? "claude-fable-5";
  const targets = [];
  if (pool) targets.push({ label: `pool ${pool.id ?? "clawd"}`, ref: `${pool.id ?? "clawd"}/${model}` });
  if (!args.has("--probe-pool")) {
    for (const account of accounts) targets.push({ label: account.id, ref: `${account.id}/${model}` });
  }
  console.log(`live probe (spends ${targets.length} turn${targets.length === 1 ? "" : "s"})`);
  if (targets.length === 0) bad("nothing to probe");
  for (const target of targets) {
    try {
      const out = execFileSync(
        "openclaw",
        [
          "agent",
          "--agent",
          "main",
          // Per-target session key: one shared key would resume the previous
          // probe's session, and a resumed Claude session can answer from the
          // account that STARTED it — the probe would then prove the wrong
          // account while looking perfectly green.
          "--session-key",
          `agent:main:mc-doctor-probe:${target.ref.replace(/[^a-z0-9]+/gi, "-")}`,
          "--model",
          target.ref,
          "--json",
          "--message",
          "Reply with exactly this line and nothing else: MC_DOCTOR_OK. Do not use any tools.",
        ],
        // stderr captured, not inherited: a refusal is classified below and
        // reported as one line, instead of dumping the CLI's own error block
        // into the middle of the report.
        { encoding: "utf8", timeout: 180000, stdio: ["ignore", "pipe", "pipe"] },
      );
      if (out.includes("MC_DOCTOR_OK")) ok(`${target.label}: ${target.ref} answered end-to-end`);
      else bad(`${target.label}: ${target.ref} probe returned unexpected output`);
    } catch (err) {
      const text = String(err.stderr ?? "") + String(err.stdout ?? "") + String(err);
      // A model-policy refusal says nothing about the ACCOUNT: the gateway
      // declined the ref before any login was used. Reporting it as a probe
      // failure would accuse a perfectly healthy account (pool members are
      // normally reached through `<pool>/*`, so a direct `claw<N>/…` ref is
      // often simply not allowlisted).
      if (/modelPolicy\.allow/.test(text)) {
        warn(
          `${target.label}: not probed — \`${target.ref}\` is blocked by agents.defaults.modelPolicy.allow. ` +
            `Add \`${target.ref.split("/")[0]}/*\` to probe this account directly; its pool routing is unaffected.`,
        );
      } else {
        bad(`${target.label}: ${target.ref} probe failed: ${String(err).slice(0, 200)}`);
      }
    }
  }
}

console.log(failures === 0 ? "\ndoctor: READY 🦞" : `\ndoctor: ${failures} problem(s) found`);
process.exit(failures === 0 ? 0 : 1);
