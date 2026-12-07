import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
function fixture({ doctorExit = 0, recordSource = "clawhub", pluginVersion = "2.4.0" }: { doctorExit?: number; recordSource?: string; pluginVersion?: string } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "mc-233-"));
  tempDirs.push(dir);
  const app = join(dir, "app");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const plugin = join(dir, "plugin");
  mkdirSync(join(app, "scripts"), { recursive: true });
  mkdirSync(join(app, "dist"), { recursive: true });
  for (const d of [bin, home, plugin]) mkdirSync(d);
  // The real CLI, the real heal module and the real built modules they import:
  // the watchdog repair branch runs for real, against the stubs below.
  for (const file of ["cli.mjs", "_shared.mjs", "_watchdog-heal.mjs"]) copyFileSync(join(ROOT, "scripts", file), join(app, "scripts", file));
  for (const file of ["update-core.js", "watchdog-schedule.js"]) copyFileSync(join(ROOT, "dist", file), join(app, "dist", file));
  writeFileSync(join(app, "package.json"), JSON.stringify({ type: "module", version: "2.4.1" }));
  writeFileSync(join(app, "scripts", "doctor.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.CALL_LOG, JSON.stringify(["doctor"]) + "\\n");\nprocess.exit(${doctorExit});\n`);
  writeFileSync(join(app, "scripts", "setup.mjs"), "process.exit(0);\n");
  const pluginManifest = join(plugin, "package.json");
  writeFileSync(pluginManifest, JSON.stringify({ version: pluginVersion }));
  const log = join(dir, "calls.jsonl");
  writeFileSync(log, "");
  const record = JSON.stringify({ install: { source: recordSource, version: pluginVersion, installPath: plugin } });
  const openclaw = join(bin, "openclaw");
  writeFileSync(openclaw, [
    `#!${process.execPath}`,
    "const { appendFileSync, existsSync, unlinkSync, writeFileSync } = require('node:fs');",
    "const a = process.argv.slice(2);",
    `const manifest = ${JSON.stringify(pluginManifest)};`,
    `const installed = ${JSON.stringify(join(dir, "install-ran"))};`,
    "appendFileSync(process.env.CALL_LOG, JSON.stringify(a) + '\\n');",
    "if (a[0] === 'plugins' && a[1] === 'install') {",
    "  writeFileSync(installed, '');",
    "  if (process.env.STUB_INSTALL_RECORD !== 'off') writeFileSync(manifest, JSON.stringify({ version: a[2].slice(a[2].lastIndexOf('@') + 1) }));",
    "}",
    "if (a[0] === 'plugins' && a[1] === 'inspect') {",
    "  // Fault: once the install has run, OpenClaw holds no record for the plugin.",
    `  console.log(process.env.STUB_RECORD_LOST === '1' && existsSync(installed) ? JSON.stringify({ install: null }) : ${JSON.stringify(record)});`,
    "  // Fault: the command disappears after the install was read back, so the restart cannot be started.",
    "  if (process.env.STUB_VANISH_AFTER_INSTALL === '1' && existsSync(installed)) unlinkSync(__filename);",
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
  writeFileSync(npm, `#!${process.execPath}\nconst { appendFileSync } = require('node:fs');\nappendFileSync(process.env.CALL_LOG, JSON.stringify(['npm', ...process.argv.slice(2)]) + '\\n');\nconsole.log('2.4.1');\n`);
  chmodSync(npm, 0o755);
  // The two scheduler commands the heal module can run. Inert: they only record.
  for (const name of ["launchctl", "systemctl"]) {
    const stub = join(bin, name);
    writeFileSync(stub, `#!${process.execPath}\nconst { appendFileSync } = require('node:fs');\nappendFileSync(process.env.CALL_LOG, JSON.stringify([${JSON.stringify(name)}, ...process.argv.slice(2)]) + '\\n');\nprocess.exit(0);\n`);
    chmodSync(stub, 0o755);
  }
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

describe("update: an accepted restart that fails is a failure (#233)", () => {
  const accept: Array<[string, string]> = [["Update now?", "y"], [RESTART_PROMPT, "y"]];

  test("non-zero exit from the restart: exit 1 after the doctor, with its own message", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], accept, { STUB_RESTART_EXIT: "7" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(restarts(fx)).toEqual([["gateway", "restart"]]);
    expect(doctorRuns(fx)).toHaveLength(1);
    expect(result.stderr).toContain("v2.4.1 is installed but not loaded — the gateway restart failed (exit 7)");
    expect(result.stderr).toMatch(/may be down or still running the old version/);
    expect(result.stdout).not.toMatch(/done —/);
    expect(result.stdout).not.toMatch(/now on v/);
  }, 30000);

  test("restart ended by a signal: exit 1", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], accept, { STUB_RESTART_SIGNAL: "SIGTERM" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("the gateway restart failed (ended by SIGTERM)");
    expect(result.stdout).not.toMatch(/done —/);
  }, 30000);

  test("restart command cannot be started: exit 1", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], accept, { STUB_VANISH_AFTER_INSTALL: "1" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(restarts(fx)).toEqual([]);
    expect(result.stderr).toContain("the gateway restart failed (could not be started: ENOENT)");
    expect(result.stdout).not.toMatch(/done —/);
  }, 30000);

  test("failed restart and failed doctor: the doctor's exit code, and both are reported", async () => {
    const fx = fixture({ doctorExit: 3 });
    const result = await runInteractive(fx, ["update"], accept, { STUB_RESTART_EXIT: "7" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(3);
    expect(result.stdout).toMatch(/doctor found problems/);
    expect(result.stderr).toContain("the gateway restart failed (exit 7)");
    expect(result.stdout).not.toMatch(/done —/);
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
