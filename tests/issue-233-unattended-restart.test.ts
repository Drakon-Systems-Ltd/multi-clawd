import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

// #233: an unattended `update` must never restart the gateway, and the restart
// advice the setup wizard prints must say what a restart costs.
//
// Every command here runs against a throwaway copy of the CLI. `openclaw` and
// `npm` are inert stubs that only record their argv, `doctor.mjs` and
// `setup.mjs` are inert stubs, the child's PATH holds nothing but those stubs,
// and HOME is a fresh empty directory per command. No real gateway, config,
// process, credential or session is reachable from a child. The wizard itself
// is never run: its advice is checked where it is written, in its source.

const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const PKG = "@drakon-systems/multi-clawd";
const RESTART_PROMPT = "Restart the gateway to load it?";
const tempDirs: string[] = [];
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Fixture = { cli: string; env: Record<string, string>; log: string; ttyStub: string; home: string; dir: string };

// The stubs are plain node scripts: each appends its argv to CALL_LOG and
// exits. `openclaw plugins install` also records the install the way the real
// one does (the plugin's package.json gets the requested version), so the CLI
// reads back the version it asked for. The STUB_* variables turn on one fault
// each; they are read by the stubs only, never by the CLI. `recordSource` and
// `pluginVersion` set the install record `plugins inspect` answers with, before
// and after the install.
//
// Options added for the whole-path table (#233 successor), each off by default:
// `recordBefore: "none"` makes `plugins inspect` answer with no record until an
// install has run. `installPath` replaces the record's installPath (null leaves
// the key out). `configRecord` writes a legacy install record into
// openclaw.json, pointing at the fixture plugin directory. `config` is written
// as openclaw.json. `doctorKilled` makes the doctor stub end by SIGKILL.
// `realDoctor` runs the real doctor.mjs against a synthetic config, manifest
// and registry cache. `globalCli` places the CLI copy under node_modules, which
// is how the CLI recognises a global install. `noWatchdogDist` leaves the built
// watchdog module out, so the watchdog step throws. The record's `version` is
// read from the fixture plugin's package.json when `plugins inspect` runs.
type FixtureOptions = {
  doctorExit?: number;
  recordSource?: string;
  pluginVersion?: string;
  recordBefore?: "none";
  installPath?: string | null;
  configRecord?: { source: string; version?: string };
  config?: Record<string, unknown>;
  doctorKilled?: boolean;
  realDoctor?: boolean;
  globalCli?: boolean;
  noWatchdogDist?: boolean;
};

function fixture({ doctorExit = 0, recordSource = "clawhub", pluginVersion = "2.4.0", ...extra }: FixtureOptions = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "mc-233-"));
  tempDirs.push(dir);
  const app = extra.globalCli ? join(dir, "node_modules", "multi-clawd-cli") : join(dir, "app");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const plugin = join(dir, "plugin");
  mkdirSync(join(app, "scripts"), { recursive: true });
  mkdirSync(join(app, "dist"), { recursive: true });
  for (const d of [bin, home, plugin]) mkdirSync(d);
  // The real CLI, the real heal module and the real built modules they import:
  // the watchdog repair branch runs for real, against the stubs below.
  for (const file of ["cli.mjs", "_shared.mjs", "_watchdog-heal.mjs"]) copyFileSync(join(ROOT, "scripts", file), join(app, "scripts", file));
  for (const file of extra.noWatchdogDist ? ["update-core.js"] : ["update-core.js", "watchdog-schedule.js"]) copyFileSync(join(ROOT, "dist", file), join(app, "dist", file));
  writeFileSync(join(app, "package.json"), JSON.stringify({ type: "module", version: "2.4.1" }));
  if (extra.realDoctor) {
    // The real doctor and every built module it imports. Its install,
    // registry and scheduler answers all come from the stubs and files below.
    copyFileSync(join(ROOT, "scripts", "doctor.mjs"), join(app, "scripts", "doctor.mjs"));
    cpSync(join(ROOT, "dist"), join(app, "dist"), { recursive: true });
    const manifest = JSON.parse(readFileSync(join(ROOT, "openclaw.plugin.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(plugin, "openclaw.plugin.json"), JSON.stringify({ ...manifest, version: "2.4.1" }));
    const state = join(home, ".openclaw", "state", "multi-clawd");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "registry-check.json"), JSON.stringify({ latest: "2.4.1", checkedAt: Date.now() }));
  } else if (extra.doctorKilled) {
    writeFileSync(join(app, "scripts", "doctor.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.CALL_LOG, JSON.stringify(["doctor"]) + "\\n");\nsetInterval(() => {}, 1000);\nprocess.kill(process.pid, "SIGKILL");\n`);
  } else {
    writeFileSync(join(app, "scripts", "doctor.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.CALL_LOG, JSON.stringify(["doctor"]) + "\\n");\nprocess.exit(${doctorExit});\n`);
  }
  writeFileSync(join(app, "scripts", "setup.mjs"), "process.exit(0);\n");
  const pluginManifest = join(plugin, "package.json");
  writeFileSync(pluginManifest, JSON.stringify({ version: pluginVersion }));
  const config: Record<string, unknown> | undefined = extra.config
    ?? (extra.realDoctor ? { plugins: { entries: { "multi-clawd": { enabled: true, config: {} } } } } : extra.configRecord ? {} : undefined);
  if (config) {
    if (extra.configRecord) {
      config.plugins = { ...((config.plugins as Record<string, unknown> | undefined) ?? {}), installs: { "multi-clawd": { ...extra.configRecord, installPath: plugin } } };
    }
    mkdirSync(join(home, ".openclaw"), { recursive: true });
    writeFileSync(join(home, ".openclaw", "openclaw.json"), JSON.stringify(config));
  }
  const log = join(dir, "calls.jsonl");
  writeFileSync(log, "");
  const record = JSON.stringify({ source: recordSource, ...(extra.installPath === null ? {} : { installPath: extra.installPath ?? plugin }) });
  const openclaw = join(bin, "openclaw");
  writeFileSync(openclaw, [
    `#!${process.execPath}`,
    "const { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } = require('node:fs');",
    "const a = process.argv.slice(2);",
    `const manifest = ${JSON.stringify(pluginManifest)};`,
    `const installed = ${JSON.stringify(join(dir, "install-ran"))};`,
    "appendFileSync(process.env.CALL_LOG, JSON.stringify(a) + '\\n');",
    "if (a[0] === 'plugins' && a[1] === 'install') {",
    "  writeFileSync(installed, '');",
    "  // Fault: a slow install, so a test can type while it is still running.",
    "  if (process.env.STUB_INSTALL_SLEEP_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.STUB_INSTALL_SLEEP_MS));",
    "  if (process.env.STUB_INSTALL_RECORD !== 'off') writeFileSync(manifest, JSON.stringify({ version: a[2].slice(a[2].lastIndexOf('@') + 1) }));",
    "}",
    "if (a[0] === 'plugins' && a[1] === 'inspect') {",
    "  // Fault: `plugins inspect` fails outright, so only a config record can answer.",
    "  if (process.env.STUB_INSPECT_FAIL === '1') process.exit(1);",
    "  const ran = existsSync(installed);",
    "  let version;",
    "  try { version = JSON.parse(readFileSync(manifest, 'utf8')).version; } catch {}",
    "  // Fault: once the install has run, OpenClaw holds no record for the plugin.",
    `  const none = (process.env.STUB_RECORD_LOST === '1' && ran) || (${JSON.stringify(extra.recordBefore === "none")} && !ran);`,
    `  const rec = { ...${record}, version };`,
    "  // Fault: after the install the record points at a path that cannot be read.",
    "  if (process.env.STUB_INSTALLPATH_AFTER && ran) rec.installPath = process.env.STUB_INSTALLPATH_AFTER;",
    "  console.log(JSON.stringify({ install: none ? null : rec }));",
    "  // Fault: the command disappears after the install was read back, so the restart cannot be started.",
    "  if (process.env.STUB_VANISH_AFTER_INSTALL === '1' && ran) unlinkSync(__filename);",
    "  // Fault: the command disappears before the install, so the install cannot be started.",
    "  if (process.env.STUB_VANISH_BEFORE_INSTALL === '1' && !ran) unlinkSync(__filename);",
    "}",
    "if (a[0] === 'gateway' && process.env.STUB_RESTART_SIGNAL) {",
    "  // Fault: the restart is ended by a signal. Stay alive until it lands.",
    "  setInterval(() => {}, 1000);",
    "  process.kill(process.pid, process.env.STUB_RESTART_SIGNAL);",
    "} else {",
    "  process.exit(a[0] === 'gateway' && process.env.STUB_RESTART_EXIT ? Number(process.env.STUB_RESTART_EXIT) : 0);",
    "}",
    "",
  ].join("\n"));
  chmodSync(openclaw, 0o755);
  const npm = join(bin, "npm");
  // Fault: STUB_REGISTRY_DOWN makes the registry lookup (`npm view`) fail.
  writeFileSync(npm, `#!${process.execPath}\nconst { appendFileSync } = require('node:fs');\nappendFileSync(process.env.CALL_LOG, JSON.stringify(['npm', ...process.argv.slice(2)]) + '\\n');\nif (process.env.STUB_REGISTRY_DOWN === '1' && process.argv[2] === 'view') process.exit(1);\nconsole.log('2.4.1');\n`);
  chmodSync(npm, 0o755);
  // The two scheduler commands the heal module can run. Inert: they only
  // record. STUB_TIMERS is what the timer listing prints, for the real doctor.
  for (const name of ["launchctl", "systemctl"]) {
    const stub = join(bin, name);
    writeFileSync(stub, `#!${process.execPath}\nconst { appendFileSync } = require('node:fs');\nappendFileSync(process.env.CALL_LOG, JSON.stringify([${JSON.stringify(name)}, ...process.argv.slice(2)]) + '\\n');\nif (process.env.STUB_TIMERS && process.argv.includes('list-timers')) console.log(process.env.STUB_TIMERS);\n// Fault: the scheduler command fails.\nprocess.exit(process.env.STUB_SCHEDULER_FAIL === '1' ? 1 : 0);\n`);
    chmodSync(stub, 0o755);
  }
  // The real doctor checks that a `claude` command answers. Inert.
  const claude = join(bin, "claude");
  writeFileSync(claude, `#!${process.execPath}\nconsole.log('0.0.0 (stub)');\n`);
  chmodSync(claude, 0o755);
  // Makes the child see a terminal on stdin while the test still drives it
  // through a pipe: the only way to answer a prompt without a real terminal.
  const ttyStub = join(dir, "tty-stub.mjs");
  writeFileSync(ttyStub, "Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });\n");
  return {
    cli: join(app, "scripts", "cli.mjs"),
    // A literal environment: nothing from the test runner's own environment
    // reaches a child, and PATH holds the stubs only.
    env: { PATH: bin, HOME: home, CALL_LOG: log },
    log,
    ttyStub,
    home,
    dir,
  };
}

function calls(fx: Fixture): string[][] {
  return readFileSync(fx.log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
}
const restarts = (fx: Fixture) => calls(fx).filter((a) => a[0] === "gateway");
const installs = (fx: Fixture) => calls(fx).filter((a) => a[0] === "plugins" && a[1] === "install");
const schedulerCalls = (fx: Fixture) => calls(fx).filter((a) => a[0] === "launchctl" || a[0] === "systemctl");
const doctorRuns = (fx: Fixture) => calls(fx).filter((a) => a[0] === "doctor");

function runUnattended(fx: Fixture, args: string[], input = "", faults: Record<string, string> = {}) {
  return spawnSync(process.execPath, [fx.cli, ...args], { encoding: "utf8", env: { ...fx.env, ...faults }, input, timeout: 30000 });
}

/** Runs the CLI as if on a terminal, typing each answer when its prompt appears. */
function runInteractive(fx: Fixture, args: string[], answers: Array<[prompt: string, answer: string]>, faults: Record<string, string> = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string; unanswered: number }>((done, fail) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(fx.ttyStub).href, fx.cli, ...args], { env: { ...fx.env, ...faults }, stdio: "pipe" });
    const pending = [...answers];
    let stdout = "";
    let stderr = "";
    let seen = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), 25000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      while (pending.length > 0) {
        const at = stdout.indexOf(pending[0][0], seen);
        if (at === -1) break;
        seen = at + pending[0][0].length;
        child.stdin.write(`${pending.shift()![1]}\n`);
      }
      if (pending.length === 0) child.stdin.end();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", fail);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr, unanswered: pending.length });
    });
  });
}

describe("update without a terminal (#233)", () => {
  test("installs but leaves the gateway running", () => {
    const fx = fixture();
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs(fx)).toEqual([["plugins", "install", `clawhub:${PKG}@2.4.1`, "--force"]]);
    expect(restarts(fx)).toEqual([]);
  }, 30000);

  test("says the restart was deferred and how to do it safely by hand", () => {
    const fx = fixture();
    const { stdout } = runUnattended(fx, ["update"]);
    expect(stdout).toMatch(/gateway restart deferred/);
    expect(stdout).toMatch(/interrupts running turns/);
    expect(stdout).toMatch(/installed but not loaded/);
    expect(stdout).toMatch(/no turns are in flight/);
    expect(stdout).toContain("`openclaw gateway restart`");
    expect(stdout).not.toContain(RESTART_PROMPT);
  }, 30000);

  test("a piped 'y' is not consent to restart", () => {
    const fx = fixture();
    const result = runUnattended(fx, ["update"], "y\ny\ny\n");
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expect(result.stdout).toMatch(/gateway restart deferred/);
  }, 30000);

  test("the closing line does not claim the new version is running", () => {
    const fx = fixture();
    const { stdout } = runUnattended(fx, ["update"]);
    expect(stdout).toMatch(/done — v2\.4\.1 installed; it loads on the next gateway restart/);
    expect(stdout).not.toMatch(/v2\.4\.0 (is )?installed/);
    expect(stdout).not.toMatch(/now on v/);
  }, 30000);
});

describe("update --help (#233)", () => {
  test("says the restart is only offered on a terminal", () => {
    const fx = fixture();
    const result = runUnattended(fx, ["update", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/restart is only offered on a terminal/);
    expect(result.stdout).toContain("`openclaw gateway restart`");
    expect(calls(fx)).toEqual([]);
  });
});

describe("update on a terminal keeps the explicit choice (#233)", () => {
  test("'y' restarts the gateway once, after the install", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], [["Update now?", "y"], [RESTART_PROMPT, "y"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.unanswered).toBe(0);
    const order = calls(fx).filter((a) => a[0] === "gateway" || a[1] === "install").map((a) => a.slice(0, 2));
    expect(order).toEqual([["plugins", "install"], ["gateway", "restart"]]);
    expect(result.stdout).not.toMatch(/deferred/);
    expect(result.stdout).toMatch(/done — now on v2\.4\.1/);
    expect(result.stdout).not.toMatch(/now on v2\.4\.0/);
  }, 30000);

  test("'n' leaves the gateway running and says when the version loads", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], [["Update now?", "y"], [RESTART_PROMPT, "n"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.unanswered).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expect(result.stdout).toMatch(/the new version loads on the next gateway restart/);
    expect(result.stdout).not.toMatch(/deferred/);
  }, 30000);

  // Only `y` or `yes` (trimmed, any case) restarts. An answer that merely
  // starts with a y is "no". Each case runs both halves on its own fixture.
  test.each([
    ["yikes", "yes"],
    ["yeah", "YES"],
    ["yy", "  Y  "],
  ])("a typed %j does not restart the gateway; %j does", async (other, affirmative) => {
    const declined = fixture();
    const no = await runInteractive(declined, ["update"], [["Update now?", "y"], [RESTART_PROMPT, other]]);
    expect(no.status, `${no.stdout}\n${no.stderr}`).toBe(0);
    expect(no.unanswered).toBe(0);
    expect(installs(declined)).toHaveLength(1);
    expect(restarts(declined)).toEqual([]);
    expect(no.stdout).toMatch(/the new version loads on the next gateway restart/);
    expect(no.stdout).not.toMatch(/now on v/);

    const accepted = fixture();
    const yes = await runInteractive(accepted, ["update"], [["Update now?", "y"], [RESTART_PROMPT, affirmative]]);
    expect(yes.status, `${yes.stdout}\n${yes.stderr}`).toBe(0);
    expect(yes.unanswered).toBe(0);
    expect(restarts(accepted)).toEqual([["gateway", "restart"]]);
    expect(yes.stdout).toMatch(/done — now on v2\.4\.1/);
  }, 60000);

  test("declining the install is unchanged: nothing installed, nothing restarted", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], [["Update now?", "n"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs(fx)).toEqual([]);
    expect(restarts(fx)).toEqual([]);
    expect(result.stdout).not.toContain(RESTART_PROMPT);
  }, 30000);
});

// A watchdog unit that needs repair, one per scheduler: each still points at an
// install path that no longer exists. The heal module scans both unit
// directories under HOME whatever the host platform is, so the launchd branch
// and the systemd branch both run here, against the stub commands.
type StaleUnits = { plist: string; service: string; launcher: string; gone: string; before: { plist: string; service: string } };

function staleUnits(fx: Fixture): StaleUnits {
  const gone = join(fx.dir, "old-install", "scripts", "eviction-watchdog.mjs");
  const agents = join(fx.home, "Library", "LaunchAgents");
  const systemd = join(fx.home, ".config", "systemd", "user");
  mkdirSync(agents, { recursive: true });
  mkdirSync(systemd, { recursive: true });
  const plist = join(agents, "com.multi-clawd.eviction-watchdog.plist");
  const service = join(systemd, "multi-clawd-eviction-watchdog.service");
  const before = {
    plist: `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>com.multi-clawd.eviction-watchdog</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>${process.execPath}</string>\n    <string>${gone}</string>\n  </array>\n  <key>StartInterval</key>\n  <integer>300</integer>\n  <key>RunAtLoad</key>\n  <true/>\n</dict>\n</plist>\n`,
    service: `[Unit]\nDescription=multi-clawd eviction watchdog\n\n[Service]\nType=oneshot\nExecStart=${process.execPath} ${gone}\n`,
  };
  writeFileSync(plist, before.plist);
  writeFileSync(service, before.service);
  return { plist, service, gone, before, launcher: join(fx.home, ".openclaw", "state", "multi-clawd", "watchdog-launcher.mjs") };
}

/**
 * The hand-off to `setup` states the risk: the repair reloads the watchdog,
 * which can restart the gateway at once; setup's repair question takes a blank
 * answer as yes; and `update` will not repair the unit on a later run.
 */
function expectRepairWarning(stdout: string) {
  const text = stdout.replace(/\s+/g, " ");
  expect(text).toContain("reloads the watchdog, and that can restart the gateway at once");
  expect(text).toContain("Setup's repair question takes a blank answer as yes");
  expect(text).toMatch(/Wait until no turns are in flight, then run (`multi-clawd setup`|setup) from a terminal and answer on purpose/);
  expect(text).toMatch(/`(multi-clawd )?update` again does not repair the unit once the install is current/);
}

/** Nothing was loaded, reloaded, enabled or started, and nothing on disk moved. */
function expectUnitsUntouched(fx: Fixture, units: StaleUnits, stdout: string) {
  expect(schedulerCalls(fx)).toEqual([]);
  expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist);
  expect(readFileSync(units.service, "utf8")).toBe(units.before.service);
  expect(readdirSync(dirname(units.plist))).toEqual(["com.multi-clawd.eviction-watchdog.plist"]);
  expect(readdirSync(dirname(units.service))).toEqual(["multi-clawd-eviction-watchdog.service"]);
  expect(existsSync(units.launcher)).toBe(false);
  // Proof that the real heal branch ran and saw both units, rather than the
  // import failing quietly: it names each unit it left alone.
  expect(stdout).toContain("watchdog unit com.multi-clawd.eviction-watchdog.plist needs repair — left unchanged");
  expect(stdout).toContain("watchdog unit multi-clawd-eviction-watchdog.service needs repair — left unchanged");
  expect(stdout).toContain("`multi-clawd setup` from a terminal");
  expectRepairWarning(stdout);
}

describe("update repairs a watchdog unit only after a typed yes to the restart (#233)", () => {
  test("without a terminal: no scheduler command, no restart, units left as they are", () => {
    const fx = fixture();
    const units = staleUnits(fx);
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expectUnitsUntouched(fx, units, result.stdout);
    expect(doctorRuns(fx)).toHaveLength(1);
  }, 30000);

  test("without a terminal, a piped 'y' changes none of that", () => {
    const fx = fixture();
    const units = staleUnits(fx);
    const result = runUnattended(fx, ["update"], "y\ny\ny\n");
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(restarts(fx)).toEqual([]);
    expectUnitsUntouched(fx, units, result.stdout);
  }, 30000);

  test("on a terminal, 'n' to the restart: no scheduler command, no restart", async () => {
    const fx = fixture();
    const units = staleUnits(fx);
    const result = await runInteractive(fx, ["update"], [["Update now?", "y"], [RESTART_PROMPT, "n"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.unanswered).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expectUnitsUntouched(fx, units, result.stdout);
  }, 30000);

  test("on a terminal, a blank answer to the restart is 'no'", async () => {
    const fx = fixture();
    const units = staleUnits(fx);
    const result = await runInteractive(fx, ["update"], [["Update now?", "y"], [RESTART_PROMPT, ""]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.unanswered).toBe(0);
    expect(result.stdout).toContain(`${RESTART_PROMPT} (briefly interrupts running turns) [y/N]`);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expectUnitsUntouched(fx, units, result.stdout);
    expect(result.stdout).toMatch(/the new version loads on the next gateway restart/);
    expect(result.stdout).toMatch(/done — v2\.4\.1 installed; it loads on the next gateway restart/);
  }, 30000);

  test("on a terminal, a typed 'y': restart first, then both units are repaired and reloaded", async () => {
    const fx = fixture();
    const units = staleUnits(fx);
    const result = await runInteractive(fx, ["update"], [["Update now?", "y"], [RESTART_PROMPT, "y"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.unanswered).toBe(0);
    const order = calls(fx).filter((a) => a[0] === "gateway" || a[0] === "launchctl" || a[0] === "systemctl");
    expect(order).toEqual([
      ["gateway", "restart"],
      ["launchctl", "unload", units.plist],
      ["launchctl", "load", units.plist],
      ["systemctl", "--user", "daemon-reload"],
    ]);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist.split(units.gone).join(units.launcher));
    expect(readFileSync(units.service, "utf8")).toBe(units.before.service.split(units.gone).join(units.launcher));
    expect(existsSync(units.launcher)).toBe(true);
    expect(result.stdout).not.toMatch(/needs repair/);
    expect(result.stdout).toMatch(/done — now on v2\.4\.1/);
  }, 30000);
});

/**
 * A failed restart command is reported as unverified: the version is
 * installed, whether it is loaded is not known, and the operator is told to
 * check the gateway before restarting again. It is never called "not loaded".
 */
function expectRestartUnverified(result: { stdout: string; stderr: string }) {
  const text = result.stderr.replace(/\s+/g, " ");
  expect(text).toContain("v2.4.1 is installed");
  expect(text).toMatch(/it is not known whether the new version is loaded/);
  expect(text).toMatch(/Check the gateway before restarting again/);
  expect(result.stderr).not.toMatch(/installed but not loaded/);
  expect(result.stdout).not.toMatch(/installed but not loaded/);
}

describe("update: an accepted restart that fails is a failure (#233)", () => {
  const accept: Array<[string, string]> = [["Update now?", "y"], [RESTART_PROMPT, "y"]];

  test("non-zero exit from the restart: exit 1 after the doctor, with its own message", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], accept, { STUB_RESTART_EXIT: "7" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(restarts(fx)).toEqual([["gateway", "restart"]]);
    expect(doctorRuns(fx)).toHaveLength(1);
    expect(result.stderr).toContain("the gateway restart failed (exit 7)");
    expectRestartUnverified(result);
    expect(result.stdout).not.toMatch(/done —/);
    expect(result.stdout).not.toMatch(/now on v/);
  }, 30000);

  test("restart ended by a signal: exit 1", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], accept, { STUB_RESTART_SIGNAL: "SIGTERM" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("the gateway restart failed (ended by SIGTERM)");
    expect(result.stdout).not.toMatch(/done —/);
    expectRestartUnverified(result);
  }, 30000);

  test("restart command cannot be started: exit 1", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], accept, { STUB_VANISH_AFTER_INSTALL: "1" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(restarts(fx)).toEqual([]);
    expect(result.stderr).toContain("the gateway restart failed (could not be started: ENOENT)");
    expect(result.stdout).not.toMatch(/done —/);
    expectRestartUnverified(result);
  }, 30000);

  test("failed restart and failed doctor: the doctor's exit code, and both are reported", async () => {
    const fx = fixture({ doctorExit: 3 });
    const result = await runInteractive(fx, ["update"], accept, { STUB_RESTART_EXIT: "7" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3);
    expect(result.stdout).toMatch(/doctor found problems/);
    expect(result.stderr).toContain("the gateway restart failed (exit 7)");
    expect(result.stdout).not.toMatch(/done —/);
    expectRestartUnverified(result);
  }, 30000);

  test("a failed doctor alone still exits with the doctor's code, restart deferred", () => {
    const fx = fixture({ doctorExit: 3 });
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3);
    expect(restarts(fx)).toEqual([]);
    expect(result.stdout).toMatch(/doctor found problems/);
    expect(result.stderr).not.toMatch(/restart failed/);
    expect(result.stdout).not.toMatch(/done —/);
  }, 30000);

  test("a failed doctor's hand-off to setup states what the watchdog repair risks", () => {
    const fx = fixture({ doctorExit: 3 });
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3);
    expect(result.stdout).toMatch(/doctor found problems/);
    expect(result.stdout).toContain(`npx ${PKG} setup`);
    expectRepairWarning(result.stdout);
  }, 30000);

  test("a declined restart is not a failure: exit 0", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], [["Update now?", "y"], [RESTART_PROMPT, "n"]], { STUB_RESTART_EXIT: "7" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(restarts(fx)).toEqual([]);
    expect(result.stderr).not.toMatch(/restart failed/);
  }, 30000);
});

describe("update names one version only (#233)", () => {
  test("install record does not show the requested version: exit 1, no 'installed' claim, nothing else runs", () => {
    const fx = fixture();
    const units = staleUnits(fx);
    const result = runUnattended(fx, ["update"], "", { STUB_INSTALL_RECORD: "off" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(installs(fx)).toHaveLength(1);
    expect(result.stderr).toContain("install not confirmed — requested v2.4.1, but the install record shows v2.4.0");
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/v2\.4\.[01] (is )?installed/);
    expect(result.stdout).not.toMatch(/done —/);
    expect(result.stdout).not.toMatch(/deferred/);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist);
    expect(readFileSync(units.service, "utf8")).toBe(units.before.service);
  }, 30000);

  test("the same on a terminal: the restart question is never asked", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], [["Update now?", "y"]], { STUB_INSTALL_RECORD: "off" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stdout).not.toContain(RESTART_PROMPT);
    expect(restarts(fx)).toEqual([]);
    expect(result.stderr).toContain("install not confirmed");
  }, 30000);
});

describe("update confirms the install from the post-install record only (#233)", () => {
  /** Exit 1 before the restart question, the watchdog step and the doctor, with no "installed" claim. */
  function expectNotConfirmed(fx: Fixture, units: StaleUnits, result: { status: number | null; stdout: string; stderr: string }) {
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(installs(fx)).toEqual([["plugins", "install", `clawhub:${PKG}@2.4.1`, "--force"]]);
    expect(result.stderr).toContain("install not confirmed");
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/v2\.4\.[01] (is )?installed/);
    expect(result.stdout).not.toMatch(/done —/);
    expect(result.stdout).not.toMatch(/deferred/);
    expect(result.stdout).not.toContain(RESTART_PROMPT);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist);
    expect(readFileSync(units.service, "utf8")).toBe(units.before.service);
  }

  test("no record after the install: a plugin directory at the requested version, found by discovery, confirms nothing", () => {
    const fx = fixture();
    const units = staleUnits(fx);
    // Where directory discovery looks: <HOME>/.openclaw/extensions/multi-clawd.
    const discoverable = join(fx.home, ".openclaw", "extensions", "multi-clawd");
    mkdirSync(discoverable, { recursive: true });
    writeFileSync(join(discoverable, "openclaw.plugin.json"), "{}");
    writeFileSync(join(discoverable, "package.json"), JSON.stringify({ version: "2.4.1" }));
    const result = runUnattended(fx, ["update"], "", { STUB_RECORD_LOST: "1" });
    expectNotConfirmed(fx, units, result);
    expect(result.stderr).toContain("OpenClaw returned no record for the plugin after the install");
  }, 30000);

  test("same-version migration: a record that still says npm after the install is not confirmed", () => {
    const fx = fixture({ recordSource: "npm", pluginVersion: "2.4.1" });
    const units = staleUnits(fx);
    const result = runUnattended(fx, ["update"]);
    expect(result.stdout).toContain("tracked as an npm install");
    expectNotConfirmed(fx, units, result);
    expect(result.stderr).toContain("the install record still shows source `npm`, not `clawhub`");
  }, 30000);
});

describe("setup's restart advice says what a restart costs (#233)", () => {
  // The wizard's closing message, as written in its source: the one template
  // literal that tells the reader to restart the gateway.
  const source = readFileSync(join(ROOT, "scripts", "setup.mjs"), "utf8");
  const start = source.indexOf("Done. Finish with:");
  const closing = source.slice(start, source.indexOf("`);", start));
  const ADVICE = "\n  openclaw gateway restart\n";

  test("the wizard's closing message still tells the reader to restart the gateway", () => {
    expect(start).toBeGreaterThan(-1);
    expect(closing).toContain(ADVICE);
  });

  test("that is the only place the wizard advises a restart", () => {
    const count = (text: string) => text.split("openclaw gateway restart").length - 1;
    expect(count(closing)).toBe(1);
    expect(count(source)).toBe(1);
  });

  test("the same message follows the advice with what a restart interrupts", () => {
    const warning = closing.search(/gateway restart above briefly interrupts running turns/);
    expect(warning).toBeGreaterThan(closing.indexOf(ADVICE));
    const text = closing.slice(warning);
    expect(text).toMatch(/assistant or script that ran this setup/);
    expect(text).toMatch(/yourself from a terminal/);
    expect(text).toMatch(/no turns are in flight/);
  });
});

// ── #233 successor: the whole update path ───────────────────────────────────
//
// Everything below was added with the whole-path table in the pull request.
// Nothing above this line was edited for it, except the two obsolete wording
// assertions in "non-zero exit from the restart" and the additions next to
// them.

type Step = [prompt: string, action: { say: string } | "eof" | "sigint"];

/**
 * Like runInteractive, with two more things a prompt can meet: "eof" closes
 * the child's input when the prompt appears, and "sigint" sends the child
 * SIGINT then (what a Ctrl-C does when the terminal is not in raw mode).
 */
function runScripted(fx: Fixture, args: string[], steps: Step[], faults: Record<string, string> = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string; unanswered: number }>((done, fail) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(fx.ttyStub).href, fx.cli, ...args], { env: { ...fx.env, ...faults }, stdio: "pipe" });
    const pending = [...steps];
    const interrupts = steps.some(([, action]) => action === "sigint");
    let stdout = "";
    let stderr = "";
    let seen = 0;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      child.stdin.end();
    };
    child.stdin.on("error", () => { /* the child already exited */ });
    const timer = setTimeout(() => child.kill("SIGKILL"), 25000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      while (pending.length > 0) {
        const [prompt, action] = pending[0];
        const at = stdout.indexOf(prompt, seen);
        if (at === -1) break;
        seen = at + prompt.length;
        pending.shift();
        if (action === "eof") end();
        else if (action === "sigint") child.kill("SIGINT");
        else if (!ended) child.stdin.write(`${action.say}\n`);
      }
      if (pending.length === 0 && !interrupts) end();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", fail);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr, unanswered: pending.length });
    });
  });
}

/** A plugin directory where directory discovery looks: <HOME>/.openclaw/extensions/multi-clawd. */
function discoverablePlugin(fx: Fixture, version: string): string {
  const dir = join(fx.home, ".openclaw", "extensions", "multi-clawd");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "openclaw.plugin.json"), "{}");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
  return dir;
}

/** A refusal names no install command and does not suggest replacing or forcing. */
function expectNoInstallCommand(stderr: string) {
  expect(stderr).not.toMatch(/plugins install/);
  expect(stderr).not.toMatch(/--force/);
}

const noRegistryLookups = (fx: Fixture) => calls(fx).filter((a) => a[0] === "npm");

describe("update accepts an install only from its record, before the install too (#233)", () => {
  /** Exit 1 with nothing changed: no "up to date", no install question, no install, no restart, no watchdog step, no doctor. */
  function expectUnverified(fx: Fixture, result: { status: number | null; stdout: string; stderr: string }, dir: string) {
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain(`a plugin directory was found at ${dir}, but OpenClaw returned no install record for it`);
    expect(result.stderr).toContain("The install is unverified");
    expect(result.stderr).toContain("`multi-clawd doctor`");
    // A refusal prints no install command of any kind.
    expectNoInstallCommand(result.stderr);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/up to date/);
    expect(result.stdout).not.toMatch(/now\?/);
    expect(installs(fx)).toEqual([]);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
    expect(noRegistryLookups(fx)).toEqual([]);
  }

  test("a tracked ClawHub install at the latest version: up to date, exit 0, nothing else runs", () => {
    const fx = fixture({ pluginVersion: "2.4.1" });
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/up to date \(v2\.4\.1\)/);
    expect(installs(fx)).toEqual([]);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 30000);

  test("no record, a plugin directory found by discovery: unverified, exit 1, on two runs in the same home", () => {
    const fx = fixture({ recordBefore: "none" });
    const dir = discoverablePlugin(fx, "2.4.1");
    expectUnverified(fx, runUnattended(fx, ["update"]), dir);
    expectUnverified(fx, runUnattended(fx, ["update"]), dir);
  }, 60000);

  test("the same on a terminal: no install question is asked", async () => {
    const fx = fixture({ recordBefore: "none" });
    const dir = discoverablePlugin(fx, "2.4.0");
    expectUnverified(fx, await runScripted(fx, ["update"], []), dir);
  }, 30000);

  test("a record lost by the install: not confirmed, and the next run does not report the directory as current", () => {
    const fx = fixture();
    const dir = discoverablePlugin(fx, "2.4.1");
    const first = runUnattended(fx, ["update"], "", { STUB_RECORD_LOST: "1" });
    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(1);
    expect(first.stderr).toContain("install not confirmed");
    const second = runUnattended(fx, ["update"], "", { STUB_RECORD_LOST: "1" });
    expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(1);
    expect(second.stderr).toContain(`a plugin directory was found at ${dir}`);
    expect(second.stderr).toContain("The install is unverified");
    expect(`${second.stdout}${second.stderr}`).not.toMatch(/up to date/);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 60000);

  test("a linked install inside discovery with no record is treated the same", () => {
    const fx = fixture({ recordBefore: "none" });
    const real = join(fx.dir, "linked-checkout");
    mkdirSync(real);
    writeFileSync(join(real, "openclaw.plugin.json"), "{}");
    writeFileSync(join(real, "package.json"), JSON.stringify({ version: "2.4.1" }));
    const link = join(fx.home, ".openclaw", "extensions", "multi-clawd");
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(real, link);
    expectUnverified(fx, runUnattended(fx, ["update"]), link);
  }, 30000);

  test("no record and nothing found: not installed, and the install is offered", () => {
    const fx = fixture({ recordBefore: "none" });
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/not installed — latest is v2\.4\.1/);
    expect(installs(fx)).toEqual([["plugins", "install", `clawhub:${PKG}@2.4.1`, "--force"]]);
    expect(result.stdout).toMatch(/gateway restart deferred/);
  }, 30000);

  test.each([
    ["no installPath", null],
    ["an empty installPath", ""],
  ])("a record with %s: the version comes from the record, discovery is not consulted", (_label, installPath) => {
    const fx = fixture({ pluginVersion: "2.4.1", installPath });
    // An older directory that discovery would find. It must not be read.
    discoverablePlugin(fx, "2.3.0");
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/up to date \(v2\.4\.1\)/);
    expect(result.stdout).not.toMatch(/2\.3\.0/);
    expect(installs(fx)).toEqual([]);
  }, 30000);

  test("a record whose installPath cannot be read: exit 1, no fallback to the record's version", () => {
    const missing = "/nonexistent/mc-233-fixture/plugin";
    const fx = fixture({ pluginVersion: "2.4.1", installPath: missing });
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain(`the install record points at ${missing}, and that path cannot be read`);
    expect(result.stderr).toContain("`multi-clawd doctor`");
    expectNoInstallCommand(result.stderr);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/up to date/);
    expect(installs(fx)).toEqual([]);
    expect(restarts(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 30000);

  test.each([
    ["the record's own version, with no installPath", { installPath: null as string | null }],
    ["the installPath package file", {}],
  ])("a version that is not a valid version in %s: exit 1 on two runs, never up to date, nothing asked or run", (_label, options) => {
    const fx = fixture({ ...options, pluginVersion: "999.invalid" });
    for (const run of [1, 2]) {
      const result = runUnattended(fx, ["update"]);
      expect(result.status, `run ${run}\n${result.stdout}\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain("names a version that is not a valid version: 999.invalid");
      expect(result.stderr).toContain("`update` has changed nothing");
      expectNoInstallCommand(result.stderr);
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/up to date/);
      expect(result.stdout).not.toMatch(/now\?/);
    }
    expect(installs(fx)).toEqual([]);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
    expect(noRegistryLookups(fx)).toEqual([]);
  }, 60000);

  test.each([
    ["path", "2.4.1"],
    ["git", "2.4.0"],
    ["link", "2.4.1"],
  ])("a record with source %j (v%s) is not managed: exit 1 on two runs, nothing changed", (source, version) => {
    const fx = fixture({ recordSource: source, pluginVersion: version });
    for (const run of [1, 2]) {
      const result = runUnattended(fx, ["update"]);
      expect(result.status, `run ${run}\n${result.stdout}\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain(`this plugin is tracked as a \`${source}\` install (v${version})`);
      expect(result.stderr).toContain("`update` only manages ClawHub installs");
      expect(result.stderr).toContain("`update` has changed nothing");
      expectNoInstallCommand(result.stderr);
      expect(result.stderr).not.toContain("multi-clawd doctor");
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/up to date/);
      expect(result.stdout).not.toMatch(/now\?/);
    }
    expect(installs(fx)).toEqual([]);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
    expect(noRegistryLookups(fx)).toEqual([]);
  }, 60000);

  test("`plugins inspect` fails and the config record answers: a current install is up to date", () => {
    const fx = fixture({ pluginVersion: "2.4.1", configRecord: { source: "clawhub", version: "2.4.1" } });
    const result = runUnattended(fx, ["update"], "", { STUB_INSPECT_FAIL: "1" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/up to date \(v2\.4\.1\)/);
    expect(installs(fx)).toEqual([]);
  }, 30000);

  test("`plugins inspect` fails after a good install: the config record confirms it", () => {
    const fx = fixture({ configRecord: { source: "clawhub", version: "2.4.0" } });
    const result = runUnattended(fx, ["update"], "", { STUB_INSPECT_FAIL: "1" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(result.stdout).toMatch(/gateway restart deferred/);
    expect(result.stdout).toMatch(/done — v2\.4\.1 installed/);
  }, 30000);

  test("`plugins inspect` fails and no config record exists: the install is not confirmed", () => {
    const fx = fixture();
    const result = runUnattended(fx, ["update"], "", { STUB_INSPECT_FAIL: "1" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(installs(fx)).toHaveLength(1);
    expect(result.stderr).toContain("install not confirmed");
    expect(result.stderr).toContain("OpenClaw returned no record for the plugin after the install");
    expect(restarts(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 30000);

  test("registry unreachable with a tracked install: exit 1, nothing installed", () => {
    const fx = fixture();
    const result = runUnattended(fx, ["update"], "", { STUB_REGISTRY_DOWN: "1" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stdout).toMatch(/could not reach the registry/);
    expect(result.stdout).toMatch(/Check your network/);
    expect(installs(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 30000);

  test("registry unreachable with nothing installed: exit 1, no install without an exact version", () => {
    const fx = fixture({ recordBefore: "none" });
    const result = runUnattended(fx, ["update"], "", { STUB_REGISTRY_DOWN: "1" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toMatch(/no valid exact target version/);
    expect(installs(fx)).toEqual([]);
  }, 30000);
});

describe("a second update run after an install that was not confirmed (#233)", () => {
  test("wrong version after the install: the next run offers the update again", () => {
    const fx = fixture();
    for (const run of [1, 2]) {
      const result = runUnattended(fx, ["update"], "", { STUB_INSTALL_RECORD: "off" });
      expect(result.status, `run ${run}\n${result.stdout}\n${result.stderr}`).toBe(1);
      expect(result.stdout).toContain("update available: v2.4.0 → v2.4.1");
      expect(result.stderr).toContain("install not confirmed — requested v2.4.1, but the install record shows v2.4.0");
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/up to date/);
      expect(installs(fx)).toHaveLength(run);
    }
    expect(restarts(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 60000);

  test("a record that still says npm: the next run takes the migration branch again", () => {
    const fx = fixture({ recordSource: "npm", pluginVersion: "2.4.1" });
    for (const run of [1, 2]) {
      const result = runUnattended(fx, ["update"]);
      expect(result.status, `run ${run}\n${result.stdout}\n${result.stderr}`).toBe(1);
      expect(result.stdout).toContain("tracked as an npm install");
      expect(result.stderr).toContain("the install record still shows source `npm`, not `clawhub`");
      expect(installs(fx)).toHaveLength(run);
    }
    expect(restarts(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 60000);

  test("read-back with no installPath: the record's own version confirms the install", () => {
    const fx = fixture({ installPath: null });
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(result.stdout).toMatch(/done — v2\.4\.1 installed/);
  }, 30000);

  test("read-back with an installPath that cannot be read: not confirmed, nothing else runs", () => {
    const fx = fixture();
    const missing = join(fx.dir, "gone-after-install");
    const result = runUnattended(fx, ["update"], "", { STUB_INSTALLPATH_AFTER: missing });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain(`install not confirmed — requested v2.4.1, but the install record points at ${missing}, and that path cannot be read`);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 30000);

  // Not pinned: a unit that cannot be planned. planWatchdogUnit throws only for a
  // path or pinned value that cannot be written into a unit, and no stub here
  // reaches that; the "watchdog step that throws" test covers the catch around it.
  test("a scheduler command that fails after a typed yes: the run goes on, units are rewritten, exit 0", async () => {
    const fx = fixture();
    const units = staleUnits(fx);
    const result = await runInteractive(fx, ["update"], [["Update now?", "y"], [RESTART_PROMPT, "y"]], { STUB_SCHEDULER_FAIL: "1" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(restarts(fx)).toHaveLength(1);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist.split(units.gone).join(units.launcher));
    expect(doctorRuns(fx)).toHaveLength(1);
  }, 30000);

  test("read-back with no installPath and the old version in the record: not confirmed", () => {
    const fx = fixture({ installPath: null });
    const result = runUnattended(fx, ["update"], "", { STUB_INSTALL_RECORD: "off" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("install not confirmed — requested v2.4.1, but the install record shows v2.4.0");
    expect(restarts(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 30000);
});

describe("the install question: blank, end of input, Ctrl-C, and an install that cannot start (#233)", () => {
  test("a blank answer on a terminal still installs", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], [["Update now?", ""], [RESTART_PROMPT, "n"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.unanswered).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
  }, 30000);

  test("end of input is not a yes and not a blank answer: nothing installed, exit 0", async () => {
    const fx = fixture();
    const result = await runScripted(fx, ["update"], [["Update now?", "eof"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.unanswered).toBe(0);
    expect(result.stdout).toContain("no answer received (input ended) — nothing was installed");
    expect(installs(fx)).toEqual([]);
    expect(restarts(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 30000);

  test("Ctrl-C is a cancel: nothing installed, exit 130", async () => {
    const fx = fixture();
    const result = await runScripted(fx, ["update"], [["Update now?", "sigint"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(130);
    expect(result.stderr).toContain("cancelled — nothing was installed");
    expect(installs(fx)).toEqual([]);
    expect(restarts(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 30000);

  test("the install command cannot be started: exit 1, npm not tried, nothing else runs", () => {
    const fx = fixture();
    const result = runUnattended(fx, ["update"], "", { STUB_VANISH_BEFORE_INSTALL: "1" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("ClawHub install failed");
    expect(result.stderr).toMatch(/npm was not tried/);
    expect(installs(fx)).toEqual([]);
    expect(restarts(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
  }, 30000);
});

describe("the restart question: end of input is a plain no, Ctrl-C is a cancel (#233)", () => {
  test("end of input: no restart, units left as they are, and the run finishes with the doctor", async () => {
    const fx = fixture();
    const units = staleUnits(fx);
    const result = await runScripted(fx, ["update"], [["Update now?", { say: "y" }], [RESTART_PROMPT, "eof"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.unanswered).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expect(result.stdout).toContain("no answer received (input ended) — the gateway was not restarted");
    expect(result.stdout).toMatch(/the new version loads on the next gateway restart/);
    expectUnitsUntouched(fx, units, result.stdout);
    expect(doctorRuns(fx)).toHaveLength(1);
    expect(result.stdout).toMatch(/done — v2\.4\.1 installed; it loads on the next gateway restart/);
    expect(result.stdout).not.toMatch(/now on v/);
  }, 30000);

  test("Ctrl-C: exit 130, one line, and nothing runs after the question", async () => {
    const fx = fixture();
    const units = staleUnits(fx);
    const result = await runScripted(fx, ["update"], [["Update now?", { say: "y" }], [RESTART_PROMPT, "sigint"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(130);
    expect(result.stderr).toMatch(/cancelled — this update did not load the new version/);
    expect(result.stderr).toMatch(/the remaining checks were skipped/);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist);
    expect(readFileSync(units.service, "utf8")).toBe(units.before.service);
    expect(existsSync(units.launcher)).toBe(false);
    expect(result.stdout).not.toMatch(/needs repair/);
    expect(result.stdout).not.toMatch(/done —/);
    // The last command the run started is the read-back of the install record.
    expect(calls(fx).at(-1)).toEqual(["plugins", "inspect", "multi-clawd", "--json"]);
  }, 30000);
});

// A real pseudo-terminal, through the python3 the hosted runner already has:
// the child's stdin and stdout are a terminal, readline runs in raw mode, and
// the keys are the bytes a keyboard sends (0x04 for Ctrl-D, 0x03 for Ctrl-C).
// The pipe harness above cannot show this: a pipe byte is not a terminal key.
const PYTHON = (() => {
  const probe = spawnSync("python3", ["-c", "import pty, sys; print(sys.executable)"], { encoding: "utf8" });
  return probe.status === 0 && probe.stdout.trim() ? probe.stdout.trim() : undefined;
})();
const PTY_DRIVER = [
  "import json, os, pty, select, sys",
  "steps = json.loads(sys.argv[1])",
  "pid, fd = pty.fork()",
  "if pid == 0:",
  "    os.execv(sys.argv[2], sys.argv[2:])",
  "buf = b''",
  "seen = 0",
  "while True:",
  "    try:",
  "        ready, _, _ = select.select([fd], [], [], 20)",
  "        if not ready:",
  "            os.kill(pid, 9)",
  "            break",
  "        data = os.read(fd, 4096)",
  "    except OSError:",
  "        break",
  "    if not data:",
  "        break",
  "    buf += data",
  "    while steps:",
  "        want = steps[0][0].encode()",
  "        at = buf.find(want, seen)",
  "        if at < 0:",
  "            break",
  "        seen = at + len(want)",
  "        os.write(fd, bytes.fromhex(steps[0][1]))",
  "        steps.pop(0)",
  "_, status = os.waitpid(pid, 0)",
  "code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -os.WTERMSIG(status)",
  "sys.stdout.write(json.dumps({'code': code, 'unanswered': len(steps), 'output': buf.decode('utf-8', 'replace')}))",
  "",
].join("\n");

function runPty(fx: Fixture, args: string[], steps: Array<[prompt: string, keysHex: string]>, faults: Record<string, string> = {}) {
  const run = spawnSync(PYTHON!, ["-I", "-c", PTY_DRIVER, JSON.stringify(steps), process.execPath, fx.cli, ...args], { encoding: "utf8", env: { ...fx.env, ...faults }, timeout: 60000 });
  expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  return JSON.parse(run.stdout) as { code: number; unanswered: number; output: string };
}

// Skipped only on a developer machine with no python3. On a hosted runner (CI
// is set) a missing python3 fails the test: a skip must never read as a pass.
describe.skipIf(!PYTHON && !process.env.CI)("the restart question on a real pseudo-terminal (#233)", () => {
  const Y_ENTER = "790d";

  test("Ctrl-D (end of input): no restart, and the run finishes with the doctor", () => {
    expect(PYTHON, "python3 with the pty module is required on a hosted runner").toBeTruthy();
    const fx = fixture();
    const units = staleUnits(fx);
    const result = runPty(fx, ["update"], [["Update now?", Y_ENTER], [RESTART_PROMPT, "04"]]);
    expect(result.code, result.output).toBe(0);
    expect(result.unanswered).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist);
    expect(readFileSync(units.service, "utf8")).toBe(units.before.service);
    expect(result.output).toContain("no answer received (input ended)");
    expect(result.output).toMatch(/needs repair — left unchanged/);
    expect(doctorRuns(fx)).toHaveLength(1);
    expect(result.output).toMatch(/done — v2\.4\.1 installed; it loads on the next gateway restart/);
  }, 90000);

  test("keys typed while the install runs are never a yes: no restart, units untouched, declined exit", () => {
    expect(PYTHON, "python3 with the pty module is required on a hosted runner").toBeTruthy();
    const fx = fixture();
    const units = staleUnits(fx);
    // `y` and Enter are sent as soon as the install command is printed, while the stub install still sleeps.
    const result = runPty(fx, ["update"], [["Update now?", Y_ENTER], ["plugins install", Y_ENTER]], { STUB_INSTALL_SLEEP_MS: "1500" });
    expect(result.unanswered).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expectUnitsUntouched(fx, units, result.output);
    expect(result.output).toContain("input was already waiting before the question, so it was not taken as an answer");
    expect(result.output).not.toContain(RESTART_PROMPT);
    expect(doctorRuns(fx)).toHaveLength(1);
    expect(result.code, result.output).toBe(0);
  }, 90000);

  test("nothing typed early, then y after the question: restarts once", () => {
    expect(PYTHON, "python3 with the pty module is required on a hosted runner").toBeTruthy();
    const fx = fixture();
    const result = runPty(fx, ["update"], [["Update now?", Y_ENTER], [RESTART_PROMPT, Y_ENTER]], { STUB_INSTALL_SLEEP_MS: "300" });
    expect(result.unanswered).toBe(0);
    expect(restarts(fx)).toHaveLength(1);
    expect(result.output).not.toContain("input was already waiting");
  }, 90000);

  test("Ctrl-C: exit 130, no restart, no watchdog step, no doctor", () => {
    expect(PYTHON, "python3 with the pty module is required on a hosted runner").toBeTruthy();
    const fx = fixture();
    const units = staleUnits(fx);
    const result = runPty(fx, ["update"], [["Update now?", Y_ENTER], [RESTART_PROMPT, "03"]]);
    expect(result.code, result.output).toBe(130);
    expect(result.unanswered).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(doctorRuns(fx)).toEqual([]);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist);
    expect(readFileSync(units.service, "utf8")).toBe(units.before.service);
    expect(result.output).toMatch(/cancelled — this update did not load the new version/);
    expect(result.output).not.toMatch(/needs repair/);
    expect(result.output).not.toMatch(/done —/);
  }, 90000);
});

// A healthy unit: it already runs this instance's stable launcher, so the plan
// is "keep". Before this change `update` rewrote the launcher in place on every
// run, with or without consent.
type HealthyUnits = { plist: string; service: string; launcher: string; sentinel: string; mtimeMs: number; before: { plist: string; service: string } };

function healthyUnits(fx: Fixture): HealthyUnits {
  const launcher = join(fx.home, ".openclaw", "state", "multi-clawd", "watchdog-launcher.mjs");
  mkdirSync(dirname(launcher), { recursive: true });
  const sentinel = "// sentinel launcher: must stay byte-identical\n";
  writeFileSync(launcher, sentinel);
  const old = new Date("2020-01-01T00:00:00Z");
  utimesSync(launcher, old, old);
  const agents = join(fx.home, "Library", "LaunchAgents");
  const systemd = join(fx.home, ".config", "systemd", "user");
  mkdirSync(agents, { recursive: true });
  mkdirSync(systemd, { recursive: true });
  const plist = join(agents, "com.multi-clawd.eviction-watchdog.plist");
  const service = join(systemd, "multi-clawd-eviction-watchdog.service");
  const before = {
    plist: `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>com.multi-clawd.eviction-watchdog</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>${process.execPath}</string>\n    <string>${launcher}</string>\n  </array>\n  <key>StartInterval</key>\n  <integer>300</integer>\n</dict>\n</plist>\n`,
    service: `[Unit]\nDescription=multi-clawd eviction watchdog\n\n[Service]\nType=oneshot\nExecStart=${process.execPath} ${launcher}\n`,
  };
  writeFileSync(plist, before.plist);
  writeFileSync(service, before.service);
  return { plist, service, launcher, sentinel, mtimeMs: statSync(launcher).mtimeMs, before };
}

describe("update writes nothing to the watchdog without a typed yes, a healthy unit included (#233)", () => {
  test.each<[string, Step[] | null]>([
    ["no terminal", null],
    ["a declined restart", [["Update now?", { say: "y" }], [RESTART_PROMPT, { say: "n" }]]],
    ["a blank answer", [["Update now?", { say: "y" }], [RESTART_PROMPT, { say: "" }]]],
    ["another answer", [["Update now?", { say: "y" }], [RESTART_PROMPT, { say: "yikes" }]]],
    ["end of input", [["Update now?", { say: "y" }], [RESTART_PROMPT, "eof"]]],
  ])("%s: the launcher's bytes and modification time, and the unit files, are unchanged", async (_label, steps) => {
    const fx = fixture();
    const units = healthyUnits(fx);
    const result = steps ? await runScripted(fx, ["update"], steps) : runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs(fx)).toHaveLength(1);
    expect(restarts(fx)).toEqual([]);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(readFileSync(units.launcher, "utf8")).toBe(units.sentinel);
    expect(statSync(units.launcher).mtimeMs).toBe(units.mtimeMs);
    expect(readdirSync(dirname(units.launcher))).toEqual(["watchdog-launcher.mjs"]);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist);
    expect(readFileSync(units.service, "utf8")).toBe(units.before.service);
    expect(readdirSync(dirname(units.plist))).toEqual(["com.multi-clawd.eviction-watchdog.plist"]);
    expect(readdirSync(dirname(units.service))).toEqual(["multi-clawd-eviction-watchdog.service"]);
    // A healthy unit needs no repair, so there is no hand-off line either.
    expect(result.stdout).not.toMatch(/needs repair/);
    expect(doctorRuns(fx)).toHaveLength(1);
  }, 30000);

  test("a typed 'y' keeps the existing behaviour: the launcher is refreshed, the healthy unit is not reloaded", async () => {
    const fx = fixture();
    const units = healthyUnits(fx);
    const result = await runScripted(fx, ["update"], [["Update now?", { say: "y" }], [RESTART_PROMPT, { say: "y" }]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(restarts(fx)).toEqual([["gateway", "restart"]]);
    expect(readFileSync(units.launcher, "utf8")).not.toBe(units.sentinel);
    expect(readFileSync(units.launcher, "utf8")).toContain("multi-clawd watchdog launcher");
    expect(schedulerCalls(fx)).toEqual([]);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist);
    expect(readFileSync(units.service, "utf8")).toBe(units.before.service);
  }, 30000);

  test("after a failed restart command the repair still runs: the operator said yes to an interruption", async () => {
    const fx = fixture();
    const units = staleUnits(fx);
    const result = await runScripted(fx, ["update"], [["Update now?", { say: "y" }], [RESTART_PROMPT, { say: "y" }]], { STUB_RESTART_EXIT: "7" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(calls(fx).filter((a) => a[0] === "gateway" || a[0] === "launchctl" || a[0] === "systemctl")).toEqual([
      ["gateway", "restart"],
      ["launchctl", "unload", units.plist],
      ["launchctl", "load", units.plist],
      ["systemctl", "--user", "daemon-reload"],
    ]);
    expect(existsSync(units.launcher)).toBe(true);
    expectRestartUnverified(result);
  }, 30000);

  test("no watchdog unit at all: no watchdog line, and the run finishes", () => {
    const fx = fixture();
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).not.toMatch(/watchdog unit/);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(doctorRuns(fx)).toHaveLength(1);
  }, 30000);

  test("a watchdog step that throws prints one line and the run goes on to the doctor", () => {
    const fx = fixture({ noWatchdogDist: true });
    const units = staleUnits(fx);
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/the watchdog step did not finish \(.+\) — some units may not have been checked/);
    expect(schedulerCalls(fx)).toEqual([]);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist);
    expect(readFileSync(units.service, "utf8")).toBe(units.before.service);
    expect(doctorRuns(fx)).toHaveLength(1);
  }, 30000);
});

describe("update's last steps: direct sync, doctor, exit code, then the CLI update (#233)", () => {
  const DIRECT_CONFIG = { plugins: { entries: { "multi-clawd": { enabled: true, config: { accounts: [{ id: "claw1", direct: true }] } } } } };
  const SYNC_PROMPT = "Sync direct-route (anthropic/*) profiles and order now?";
  const CLI_PROMPT = "Update the command now?";
  /** The doctor run and the CLI's own `npm i -g`, in the order they happened. */
  const tail = (fx: Fixture) => calls(fx).flatMap((a) => (a[0] === "doctor" ? ["doctor"] : a[0] === "npm" && a[1] === "i" ? ["npm i -g"] : []));

  /** A CLI that counts as a global install and is older than the plugin directory discovery finds. */
  function staleGlobalCli(options: FixtureOptions = {}) {
    const fx = fixture({ ...options, globalCli: true });
    discoverablePlugin(fx, "2.5.0");
    return fx;
  }

  test("the CLI update runs after the doctor, never before it", () => {
    const fx = staleGlobalCli();
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(tail(fx)).toEqual(["doctor", "npm i -g"]);
    expect(result.stdout.indexOf("done — v2.4.1 installed")).toBeGreaterThan(-1);
    expect(result.stdout.indexOf("command updated")).toBeGreaterThan(result.stdout.indexOf("done — v2.4.1 installed"));
  }, 30000);

  test("a failed doctor still gets the CLI update offer, and the doctor's exit code stands", () => {
    const fx = staleGlobalCli({ doctorExit: 3 });
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3);
    expect(result.stdout).toMatch(/doctor found problems/);
    expect(tail(fx)).toEqual(["doctor", "npm i -g"]);
  }, 30000);

  test("end of input at the CLI update question: skipped, the decided exit code stands", async () => {
    const fx = staleGlobalCli();
    const result = await runScripted(fx, ["update"], [["Update now?", { say: "y" }], [RESTART_PROMPT, { say: "n" }], [CLI_PROMPT, "eof"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.unanswered).toBe(0);
    expect(tail(fx)).toEqual(["doctor"]);
    expect(result.stdout).toMatch(/Skipped — run `npm i -g/);
  }, 30000);

  test("Ctrl-C at the CLI update question: skipped, and a zero exit code becomes 130", async () => {
    const fx = staleGlobalCli();
    const result = await runScripted(fx, ["update"], [["Update now?", { say: "y" }], [RESTART_PROMPT, { say: "n" }], [CLI_PROMPT, "sigint"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(130);
    expect(tail(fx)).toEqual(["doctor"]);
    expect(result.stdout).toMatch(/done — v2\.4\.1 installed/);
  }, 30000);

  test("Ctrl-C at the CLI update question after a failed doctor: the doctor's exit code stands", async () => {
    const fx = staleGlobalCli({ doctorExit: 3 });
    const result = await runScripted(fx, ["update"], [["Update now?", { say: "y" }], [RESTART_PROMPT, { say: "n" }], [CLI_PROMPT, "sigint"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3);
    expect(tail(fx)).toEqual(["doctor"]);
  }, 30000);

  test("once input has ended, the direct-sync question is not asked and the run goes on to the doctor", async () => {
    const fx = fixture({ config: DIRECT_CONFIG });
    const result = await runScripted(fx, ["update"], [["Update now?", { say: "y" }], [RESTART_PROMPT, "eof"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).not.toContain(SYNC_PROMPT);
    expect(result.stdout).toMatch(/Skipped — run `multi-clawd direct sync`/);
    expect(result.stdout).not.toMatch(/direct sync reported problems/);
    expect(doctorRuns(fx)).toHaveLength(1);
  }, 30000);

  test("end of input at the direct-sync question: skipped, and the run goes on to the doctor", async () => {
    const fx = fixture({ config: DIRECT_CONFIG });
    const result = await runScripted(fx, ["update"], [["Update now?", { say: "y" }], [RESTART_PROMPT, { say: "n" }], [SYNC_PROMPT, "eof"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.unanswered).toBe(0);
    expect(result.stdout).toMatch(/Skipped — run `multi-clawd direct sync`/);
    expect(result.stdout).not.toMatch(/direct sync reported problems/);
    expect(doctorRuns(fx)).toHaveLength(1);
  }, 30000);

  test("Ctrl-C at the direct-sync question: exit 130 and no doctor", async () => {
    const fx = fixture({ config: DIRECT_CONFIG });
    const result = await runScripted(fx, ["update"], [["Update now?", { say: "y" }], [RESTART_PROMPT, { say: "n" }], [SYNC_PROMPT, "sigint"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(130);
    expect(result.stderr).toContain("cancelled at the direct-sync question — the health check was skipped");
    expect(doctorRuns(fx)).toEqual([]);
    expect(result.stdout).not.toMatch(/done —/);
  }, 30000);

  test("an exception in the direct-sync step prints one line and the run goes on to the doctor", () => {
    const fx = fixture({ config: { plugins: { entries: { "multi-clawd": { enabled: true, config: { accounts: "not-a-list" } } } } } });
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/the direct-sync step did not finish \(.+\) — continuing with the health check/);
    expect(doctorRuns(fx)).toHaveLength(1);
    expect(result.stdout).toMatch(/done — v2\.4\.1 installed/);
  }, 30000);

  test("a doctor that ends by a signal is 'did not finish', exit 1, not 'found problems'", () => {
    const fx = fixture({ doctorKilled: true });
    const result = runUnattended(fx, ["update"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(doctorRuns(fx)).toHaveLength(1);
    expect(result.stdout).toMatch(/doctor did not finish \(ended by SIGKILL\)/);
    expect(result.stdout).not.toMatch(/doctor found problems/);
    expect(result.stdout).not.toMatch(/done —/);
  }, 30000);
});

describe("the real doctor's watchdog text carries the same four points as update's hand-off (#233)", () => {
  // The real doctor.mjs, run by `update` in an isolated home: synthetic config
  // and manifest, a fresh registry cache, PATH holding the stubs only. The two
  // scheduler listings are the only scheduler commands it may run.
  const LISTINGS = [["launchctl", "list"], ["systemctl", "--user", "list-timers", "--all"]];
  const TIMERS = { STUB_TIMERS: "multi-clawd-eviction-watchdog.timer" };
  const doctorLine = (stdout: string, marker: string) => {
    const line = stdout.split("\n").find((l) => l.includes(marker));
    expect(line, stdout).toBeDefined();
    return line!;
  };

  test("orphaned unit: the doctor fails it, states the repair risk, and update exits 1", () => {
    const fx = fixture({ realDoctor: true });
    const units = staleUnits(fx);
    const result = runUnattended(fx, ["update"], "", TIMERS);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    const line = doctorLine(result.stdout, "points at a MISSING script");
    expect(line).toContain("❌");
    expectRepairWarning(line);
    expect(line).not.toMatch(/Repoint it at/);
    expect(result.stdout).toMatch(/doctor: 1 problem\(s\) found/);
    expect(result.stdout).toMatch(/doctor found problems/);
    expect(schedulerCalls(fx)).toEqual(LISTINGS);
    expect(restarts(fx)).toEqual([]);
    expect(readFileSync(units.plist, "utf8")).toBe(units.before.plist);
    expect(readFileSync(units.service, "utf8")).toBe(units.before.service);
  }, 60000);

  test("fragile unit (points into the npm install dir): the doctor warns with the repair risk, exit 0", () => {
    const fx = fixture({ realDoctor: true });
    const target = join(fx.home, ".openclaw", "npm", "projects", "drakon-systems-multi-clawd-old", "node_modules", "@drakon-systems", "multi-clawd", "scripts", "eviction-watchdog.mjs");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "// an install-dir watchdog script\n");
    const systemd = join(fx.home, ".config", "systemd", "user");
    mkdirSync(systemd, { recursive: true });
    const service = join(systemd, "multi-clawd-eviction-watchdog.service");
    const before = `[Unit]\nDescription=multi-clawd eviction watchdog\n\n[Service]\nType=oneshot\nExecStart=${process.execPath} ${target}\n`;
    writeFileSync(service, before);
    const result = runUnattended(fx, ["update"], "", TIMERS);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const line = doctorLine(result.stdout, "points INTO the npm install dir");
    expect(line).toContain("⚠️");
    expectRepairWarning(line);
    expect(line).not.toMatch(/\(or `update`\)/);
    expect(result.stdout).toMatch(/doctor: READY/);
    expect(result.stdout).toContain("watchdog unit multi-clawd-eviction-watchdog.service needs repair — left unchanged");
    expect(result.stdout).toMatch(/done — v2\.4\.1 installed; it loads on the next gateway restart/);
    expect(schedulerCalls(fx)).toEqual(LISTINGS);
    expect(readFileSync(service, "utf8")).toBe(before);
  }, 60000);
});

describe("the README describes update's restart and watchdog repair as they are (#233)", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8").replace(/\s+/g, " ");

  test("it no longer says update restarts as a matter of course or repairs the unit automatically", () => {
    expect(readme).not.toContain("right flags, restart, doctor");
    expect(readme).not.toContain("automatically by `update`'s self-heal");
  });

  test("it says the restart is asked for on a terminal, and when update repairs a unit", () => {
    expect(readme).toContain("the restart is asked for on a terminal and deferred without one");
    expect(readme).toContain("by `update` only in a run where you typed `y` or `yes` to its gateway-restart question on a terminal");
    expect(readme).toContain("Repairing it through `setup` reloads the watchdog, and that can restart the gateway at once");
  });
});
