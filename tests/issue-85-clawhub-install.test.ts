import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { classifyInstallSource, clawhubInstallArgs, exactTargetVersion, manualNpmInstallCommand, parseInstallRecord } from "../src/update-core";

const PKG = "@drakon-systems/multi-clawd";
const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const tempDirs: string[] = [];
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const RELEASE = `${PKG}@2.4.1`;
const CLAWHUB_INSTALL = ["plugins", "install", `clawhub:${RELEASE}`, "--force"];
/** The manual retry `update` prints after any ClawHub failure; never run automatically. */
const MANUAL_NPM = `openclaw plugins install npm:${RELEASE} --pin --force`;

describe("ClawHub install decisions", () => {
  test("update installs from versioned ClawHub with no npm-only pin flag", () => {
    expect(clawhubInstallArgs(PKG, "2.4.1")).toEqual(CLAWHUB_INSTALL);
  });

  test("the manual npm retry names the exact version", () => {
    expect(manualNpmInstallCommand(PKG, "2.4.1")).toBe(MANUAL_NPM);
  });

  test("target versions require an exact semver triplet", () => {
    expect(exactTargetVersion("3.0.0")).toBe("3.0.0");
    expect(exactTargetVersion("2.5.0-rc.1")).toBe("2.5.0-rc.1");
    for (const value of [undefined, "", "latest", "2.4", "v2.4.1", "2.4.1+build", "2.4.1-01", "2.4.1 bad"]) {
      expect(exactTargetVersion(value)).toBeUndefined();
    }
  });

  test("doctor classifies every known source and stays quiet for unknown records", () => {
    const hub = classifyInstallSource({ source: "clawhub", version: "2.4.0", clawhubChannel: "community" });
    expect(hub).toMatchObject({ level: "ok" });
    expect(hub?.text).toMatch(/2\.4\.0.*community/);
    const npm = classifyInstallSource({ source: "npm" });
    expect(npm).toMatchObject({ level: "warn" });
    expect(npm?.text).toMatch(/untrusted-source caution.*multi-clawd update/);
    for (const source of ["path", "archive", "git", "marketplace"]) {
      expect(classifyInstallSource({ source })?.level).toBe("note");
    }
    expect(classifyInstallSource({ source: "other" })).toBeUndefined();
    expect(classifyInstallSource(undefined)).toBeUndefined();
  });

  test("inspect wins, config is a legacy fallback, and garbage is tolerated", () => {
    const config = { plugins: { installs: { "multi-clawd": { source: "npm", version: "1.8.3" } } } };
    expect(parseInstallRecord('{"install":{"source":"clawhub","version":"2.4.0"}}', config)?.source).toBe("clawhub");
    expect(parseInstallRecord("garbage", config)?.source).toBe("npm");
    expect(parseInstallRecord('{"install":{"source":42}}', config)?.source).toBe("npm");
    expect(parseInstallRecord("garbage", { plugins: { installs: { "multi-clawd": "garbage" } } })).toBeUndefined();
    expect(parseInstallRecord(undefined, null)).toBeUndefined();
  });
});

const INSPECT = ["plugins", "inspect", "multi-clawd", "--json"];
/** The one thing `update` may ask npm: the published version, before any install. */
const NPM_VERSION_LOOKUP = ["view", PKG, "version"];

/**
 * The whole environment of a fixture process: nothing is inherited. HOME is
 * the disposable home and PATH is the fixture bin alone, so the only commands
 * the script under test can start are the fakes written there. A command with
 * no fake is ENOENT; it is never the host's real openclaw, npm, claude,
 * systemctl or launchctl. No OPENCLAW_*, CLAUDE_*, XDG_* or npm_config_* value
 * leaks in either, so every path scripts/_shared.mjs resolves lies under that
 * home and nothing reads a real installation or credential (#240 F8).
 */
function hermeticEnv(home: string, bin: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  return { HOME: home, PATH: bin, ...extra };
}

/**
 * A fake command on the fixture PATH. It appends `[name, ...argv]` to CALL_LOG
 * before running `body` (which sees `fs` and the argv as `a`), so a test reads
 * every command that was started, in order. The shebang is an absolute node
 * path: the fakes need nothing from PATH themselves.
 */
function fakeCommand(bin: string, name: string, body: string): void {
  const file = join(bin, name);
  writeFileSync(file, [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "const a = process.argv.slice(2);",
    `fs.appendFileSync(process.env.CALL_LOG, JSON.stringify([${JSON.stringify(name)}, ...a]) + '\\n');`,
    body,
    "",
  ].join("\n"));
  chmodSync(file, 0o755);
}

/** Every logged call as `[command, ...argv]`, in the order the commands started. */
function readCalls(log: string): string[][] {
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

/** The argv of each call to one command. */
function argvOf(calls: string[][], command: string): string[][] {
  return calls.filter((call) => call[0] === command).map((call) => call.slice(1));
}

type FakeCliOptions = {
  clawhubFails: boolean;
  trackedSource?: string;
  installedVersion?: string;
  latestVersion?: string;
  failure?: string;
  failureStdout?: string;
  failureTermination?: "SIGINT" | 130;
  /** Lines a successful fake install writes to its own stdout and stderr. */
  successStdout?: string;
  successStderr?: string;
  /** Make `openclaw` impossible to start once the pre-install checks have run. */
  installSpawnError?: "ENOENT" | "EACCES";
};

function fakeCli(opts: FakeCliOptions) {
  const dir = mkdtempSync(join(tmpdir(), "mc-85-"));
  tempDirs.push(dir);
  const app = join(dir, "app");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const plugin = join(dir, "plugin");
  mkdirSync(join(app, "scripts"), { recursive: true });
  mkdirSync(join(app, "dist"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(home);
  mkdirSync(plugin);
  for (const file of ["cli.mjs", "_shared.mjs"]) copyFileSync(join(ROOT, "scripts", file), join(app, "scripts", file));
  copyFileSync(join(ROOT, "dist", "update-core.js"), join(app, "dist", "update-core.js"));
  writeFileSync(join(app, "package.json"), JSON.stringify({ type: "module", version: "2.4.1" }));
  writeFileSync(join(app, "scripts", "doctor.mjs"), "process.exit(0);\n");
  writeFileSync(join(plugin, "package.json"), JSON.stringify({ version: opts.installedVersion ?? "2.4.1" }));
  const log = join(dir, "calls.jsonl");
  writeFileSync(log, "");
  const failure = opts.failure ?? "Package not found on ClawHub.";
  const fake = {
    record: opts.trackedSource ? { source: opts.trackedSource, version: opts.installedVersion ?? "2.4.1", installPath: plugin } : null,
    failure,
    failureStdout: opts.failureStdout,
    failureTermination: opts.failureTermination ?? 1,
    successStdout: opts.successStdout,
    successStderr: opts.successStderr,
    installSpawnError: opts.installSpawnError,
  };
  // `plugins inspect` is the last openclaw call before the install, so that is
  // where the fake removes itself (ENOENT) or drops its execute bit (EACCES):
  // the install is then a spawn that cannot start. PATH holds only this bin, so
  // the failed lookup cannot fall through to a real openclaw.
  fakeCommand(bin, "openclaw", [
    `const o = ${JSON.stringify(fake)};`,
    "const install = a[0] === 'plugins' && a[1] === 'install';",
    "if (a[0] === 'plugins' && a[1] === 'inspect') {",
    "  console.log(JSON.stringify({ install: o.record }));",
    "  if (o.installSpawnError === 'ENOENT') fs.unlinkSync(__filename);",
    "  if (o.installSpawnError === 'EACCES') fs.chmodSync(__filename, 0o644);",
    "  process.exit(0);",
    "}",
    "if (install && a[2].startsWith('clawhub:') && process.env.CLAWHUB_FAIL === '1') {",
    "  if (o.failureStdout) console.log(o.failureStdout);",
    "  console.error(o.failure);",
    "  if (o.failureTermination === 'SIGINT') process.kill(process.pid, 'SIGINT');",
    "  process.exit(o.failureTermination === 'SIGINT' ? 1 : o.failureTermination);",
    "}",
    "if (install && a[2].startsWith('clawhub:')) {",
    "  if (o.successStdout) console.log(o.successStdout);",
    "  if (o.successStderr) console.error(o.successStderr);",
    "}",
    "if (install && a.includes('--pin') && !a[2].startsWith('npm:')) { console.error('Bare pinned specs resolve to ClawHub'); process.exit(1); }",
    "process.exit(0);",
  ].join("\n"));
  // Only the version lookup is answered; any other npm command fails, and is
  // logged like every call so a test can see it was attempted.
  fakeCommand(bin, "npm", [
    `const latest = ${JSON.stringify(opts.latestVersion ?? "2.4.1")};`,
    "if (a[0] !== 'view' || latest === 'missing') process.exit(1);",
    "console.log(latest);",
  ].join("\n"));
  const result = spawnSync(process.execPath, [join(app, "scripts", "cli.mjs"), "update"], {
    encoding: "utf8",
    env: hermeticEnv(home, bin, { CALL_LOG: log, CLAWHUB_FAIL: opts.clawhubFails ? "1" : "0" }),
    timeout: 30000,
  });
  const sequence = readCalls(log);
  const calls = argvOf(sequence, "openclaw");
  return {
    result,
    /** Every fake command started, as `[command, ...argv]`, in order. */
    sequence,
    /** The argv of each openclaw call. */
    calls,
    installs: calls.filter((args) => args[0] === "plugins" && args[1] === "install"),
    npmCalls: argvOf(sequence, "npm"),
    failure,
  };
}

describe("multi-clawd update OpenClaw calls", () => {
  /** npm is asked for the published version once, before any install, and for nothing else. */
  function expectOnlyVersionLookup({ sequence, npmCalls }: ReturnType<typeof fakeCli>) {
    expect(npmCalls).toEqual([NPM_VERSION_LOOKUP]);
    const lookup = sequence.findIndex((call) => call[0] === "npm");
    const install = sequence.findIndex((call) => call[0] === "openclaw" && call[1] === "plugins" && call[2] === "install");
    if (install !== -1) expect(lookup).toBeLessThan(install);
  }

  test("installs once from ClawHub and continues after success", () => {
    const run = fakeCli({ clawhubFails: false });
    const { result, installs, calls } = run;
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs).toEqual([CLAWHUB_INSTALL]);
    expect(calls.some((a) => a[0] === "gateway" && a[1] === "restart")).toBe(true);
    expectOnlyVersionLookup(run);
  });

  test("the pre-install checks run in order and nothing else precedes the install", () => {
    const { sequence } = fakeCli({ clawhubFails: false });
    const install = sequence.findIndex((call) => call[1] === "plugins" && call[2] === "install");
    expect(sequence.slice(0, install + 1)).toEqual([
      ["openclaw", "--version"],
      ["openclaw", ...INSPECT],
      ["npm", ...NPM_VERSION_LOOKUP],
      ["openclaw", ...CLAWHUB_INSTALL],
    ]);
  });

  test("a successful install's stdout and stderr reach the caller on the same streams", () => {
    const successStdout = `fake-child stdout: installed ${RELEASE}`;
    const successStderr = "fake-child stderr: 1 advisory";
    const { result } = fakeCli({ clawhubFails: false, successStdout, successStderr });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(successStdout);
    expect(result.stderr).toContain(successStderr);
    expect(result.stderr).not.toContain(successStdout);
    expect(result.stdout).not.toContain(successStderr);
    const announced = result.stdout.indexOf(`openclaw ${CLAWHUB_INSTALL.join(" ")}`);
    expect(announced).toBeGreaterThanOrEqual(0);
    expect(announced).toBeLessThan(result.stdout.indexOf(successStdout));
  });

  /** #216/#240: any ClawHub failure stops; npm is never tried automatically. */
  function expectStoppedWithManualRetry(run: ReturnType<typeof fakeCli>, version = "2.4.1") {
    const { result, installs, calls, sequence, failure } = run;
    expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
    expect(installs).toEqual([clawhubInstallArgs(PKG, version)]);
    expect(calls.some((a) => a[1] === "install" && String(a[2]).startsWith("npm:"))).toBe(false);
    expect(calls.some((a) => a[0] === "gateway")).toBe(false);
    expectOnlyVersionLookup(run);
    // The failed install is the last command started: no npm, gateway or doctor after it.
    expect(sequence.at(-1)).toEqual(["openclaw", ...clawhubInstallArgs(PKG, version)]);
    // The child's own failure text is on the caller's stderr, above the advice that points at it.
    expect(result.stderr).toContain(failure);
    expect(result.stderr.indexOf(failure)).toBeLessThan(result.stderr.indexOf("ClawHub install failed"));
    expect(result.stdout).not.toContain(failure);
    expect(result.stderr).toMatch(/npm was not tried/);
    expect(result.stderr).toContain(manualNpmInstallCommand(PKG, version));
  }

  test.each([
    "Package not found on ClawHub.",
    `Version not found on ClawHub: ${RELEASE}.`,
    "ClawHub /api/v1/packages/%40drakon-systems%2Fmulti-clawd failed (503)",
    `ClawHub archive integrity mismatch for "${RELEASE}": expected sha256-aaa=, got sha256-bbb=.`,
    "ClawHub archive fallback verification failed while reading the downloaded archive.",
    "blocked by moderation",
    "getaddrinfo ENOTFOUND clawhub.ai",
    "unexpected failure",
  ])("any ClawHub failure stops with one install, no npm and no gateway call: %j", (failure) => {
    expectStoppedWithManualRetry(fakeCli({ clawhubFails: true, failure }));
  });

  test("a progress line on stdout before the failure still stops (no classification)", () => {
    const failureStdout = `Resolving clawhub:${RELEASE}…`;
    const run = fakeCli({ clawhubFails: true, failure: "Package not found on ClawHub.", failureStdout });
    expectStoppedWithManualRetry(run);
    expect(run.result.stdout).toContain(failureStdout);
    expect(run.result.stderr).not.toContain(failureStdout);
  });

  test.each(["SIGINT", 130] as const)("an interrupted ClawHub install (%s) stops with no npm and no gateway call", (failureTermination) => {
    expectStoppedWithManualRetry(fakeCli({ clawhubFails: true, failure: "Package not found on ClawHub.", failureTermination }));
  });

  test.each(["ENOENT", "EACCES"] as const)("an install that cannot be spawned (%s) stops with the spawn error, no npm and no gateway call", (installSpawnError) => {
    const run = fakeCli({ clawhubFails: false, installSpawnError });
    const { result, installs, sequence } = run;
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    // The install was announced, but no child ever ran: a started fake would have logged itself.
    expect(result.stdout).toContain(`openclaw ${CLAWHUB_INSTALL.join(" ")}`);
    expect(installs).toEqual([]);
    expectOnlyVersionLookup(run);
    expect(sequence.at(-1)).toEqual(["npm", ...NPM_VERSION_LOOKUP]);
    const spawnError = `spawnSync openclaw ${installSpawnError}`;
    expect(result.stderr).toContain(spawnError);
    expect(result.stderr.indexOf(spawnError)).toBeLessThan(result.stderr.indexOf("ClawHub install failed"));
    expect(result.stderr).toMatch(/npm was not tried/);
    expect(result.stderr).toContain(MANUAL_NPM);
  });

  test("an up-to-date npm install is offered migration to ClawHub", () => {
    const run = fakeCli({ clawhubFails: false, trackedSource: "npm" });
    expect(run.result.status, `${run.result.stdout}\n${run.result.stderr}`).toBe(0);
    expect(run.installs).toEqual([CLAWHUB_INSTALL]);
    expectOnlyVersionLookup(run);
  });

  test("source migration pins the installed version even when registry is older", () => {
    expectStoppedWithManualRetry(fakeCli({ clawhubFails: true, trackedSource: "npm", installedVersion: "3.0.0", latestVersion: "2.4.1" }), "3.0.0");
  });

  test("a changed registry target is pinned exactly", () => {
    expectStoppedWithManualRetry(fakeCli({ clawhubFails: true, trackedSource: "npm", installedVersion: "2.3.0", latestVersion: "2.5.0" }), "2.5.0");
  });

  test("missing or malformed target never starts an install", () => {
    for (const latestVersion of ["missing", "bad-version"]) {
      const run = fakeCli({ clawhubFails: false, latestVersion });
      const { result, installs, sequence } = run;
      expect(result.status).not.toBe(0);
      expect(installs).toHaveLength(0);
      expect(result.stdout).not.toContain("vundefined");
      // The lookup is the last command started: nothing follows a target that cannot be used.
      expectOnlyVersionLookup(run);
      expect(sequence.at(-1)).toEqual(["npm", ...NPM_VERSION_LOOKUP]);
    }
  });
});

/**
 * Every command doctor may start in these fixtures. Each is a fake on the
 * fixture PATH; the scheduler queries fail, as on a host with no user manager.
 */
const DOCTOR_COMMANDS = [
  ["openclaw", ...INSPECT],
  ["claude", "--version"],
  ["launchctl", "list"],
  ["systemctl", "--user", "list-timers", "--all"],
];
const FAKE_CLAUDE_VERSION = "0.0.0 (fixture)";

function fakeDoctor(opts: { installed: boolean; source?: string; customPath?: boolean; omitLegacyPath?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "mc-85-doctor-"));
  tempDirs.push(dir);
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  const extension = opts.customPath ? join(dir, "custom-plugin") : join(home, ".openclaw", "extensions", "multi-clawd");
  const stateDir = join(home, ".openclaw", "state", "multi-clawd");
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const configPath = join(home, ".openclaw", "openclaw.json");
  writeFileSync(configPath, JSON.stringify({ plugins: opts.installed ? { entries: { "multi-clawd": { enabled: true, config: { accounts: [] } } }, installs: { "multi-clawd": { source: opts.source ?? "npm", version: "2.4.0", ...(opts.omitLegacyPath ? {} : { installPath: extension }) } } } : {} }));
  // A fresh registry answer, so doctor has no reason to ask npm.
  writeFileSync(join(stateDir, "registry-check.json"), JSON.stringify({ latest: "0.0.1", checkedAt: Date.now() }));
  if (opts.installed) {
    mkdirSync(extension, { recursive: true });
    copyFileSync(join(ROOT, "openclaw.plugin.json"), join(extension, "openclaw.plugin.json"));
  }
  const log = join(dir, "calls.jsonl");
  writeFileSync(log, "");
  const record = JSON.stringify({ source: opts.source ?? "npm", version: "2.4.0", installPath: extension });
  fakeCommand(bin, "openclaw", `if (a[0] === 'plugins' && a[1] === 'inspect') { console.log(JSON.stringify({ install: ${record} })); process.exit(0); }\nprocess.exit(1);`);
  fakeCommand(bin, "claude", `if (a.length === 1 && a[0] === '--version') { console.log(${JSON.stringify(FAKE_CLAUDE_VERSION)}); process.exit(0); }\nprocess.exit(1);`);
  for (const name of ["npm", "launchctl", "systemctl"]) fakeCommand(bin, name, "process.exit(1);");
  const run = () => {
    const result = spawnSync(process.execPath, [join(ROOT, "scripts", "doctor.mjs")], {
      encoding: "utf8",
      env: hermeticEnv(home, bin, { CALL_LOG: log }),
      timeout: 30000,
    });
    expect(result.error).toBeUndefined();
    return result.stdout + result.stderr;
  };
  /** Every fake command doctor started, as `[command, ...argv]`. */
  const commands = () => readCalls(log);
  const inspects = () => argvOf(commands(), "openclaw").filter((a) => a[0] === "plugins" && a[1] === "inspect").length;
  const calls = () => argvOf(commands(), "openclaw");
  return { run, inspects, calls, commands, configPath, extension };
}

describe("doctor install source", () => {
  test("an npm-tracked install is flagged once and the answer is cached", () => {
    const { run, inspects } = fakeDoctor({ installed: true, source: "npm" });
    expect(run()).toMatch(/install source: npm .*multi-clawd update/);
    expect(inspects()).toBe(1);
    expect(run()).toMatch(/install source: npm/);
    expect(inspects()).toBe(1);
  });

  test("a ClawHub-tracked install reads as healthy", () => {
    const { run } = fakeDoctor({ installed: true, source: "clawhub" });
    expect(run()).toMatch(/✅ install source: ClawHub v2\.4\.0/);
  });

  test("a custom ClawHub install path is discovered from the tracked record", () => {
    const { run } = fakeDoctor({ installed: true, source: "clawhub", customPath: true });
    const output = run();
    expect(output).toMatch(/install source: ClawHub v2\.4\.0/);
    expect(output).not.toMatch(/no installed manifest/);
  });

  test("inspect can discover a custom path missing from the legacy record", () => {
    const { run, inspects } = fakeDoctor({ installed: true, source: "clawhub", customPath: true, omitLegacyPath: true });
    const output = run();
    expect(output).toMatch(/install source: ClawHub v2\.4\.0/);
    expect(output).not.toMatch(/no installed manifest/);
    expect(inspects()).toBe(1);
  });

  test("a changed config install record invalidates the inspect cache", () => {
    const { run, inspects, configPath, extension } = fakeDoctor({ installed: true, source: "npm" });
    run();
    expect(inspects()).toBe(1);
    writeFileSync(configPath, JSON.stringify({ plugins: { entries: { "multi-clawd": { enabled: true, config: { accounts: [] } } }, installs: { "multi-clawd": { source: "clawhub", version: "2.4.1", installPath: extension } } } }));
    run();
    expect(inspects()).toBe(2);
  });

  test("the inspect cache expires after one day", () => {
    const { run, inspects, configPath } = fakeDoctor({ installed: true, source: "npm" });
    run();
    const cachePath = join(dirname(configPath), "state", "multi-clawd", "install-record.json");
    const cached = JSON.parse(readFileSync(cachePath, "utf8"));
    cached.checkedAt = Date.now() - 25 * 60 * 60 * 1000;
    writeFileSync(cachePath, JSON.stringify(cached));
    run();
    expect(inspects()).toBe(2);
  });

  test("nothing installed: OpenClaw is not asked", () => {
    const { run, calls } = fakeDoctor({ installed: false });
    run();
    expect(calls()).toHaveLength(0);
  });

  test("doctor starts only the fixture's fake commands and never asks npm", () => {
    for (const installed of [true, false]) {
      const { run, commands } = fakeDoctor({ installed, source: "npm" });
      const output = run();
      // The claude doctor found is the fixture's, not one from the host PATH.
      expect(output).toContain(`claude on PATH (${FAKE_CLAUDE_VERSION})`);
      const started = commands();
      expect(started).toContainEqual(["claude", "--version"]);
      expect(started.filter((call) => call[0] === "npm")).toEqual([]);
      for (const call of started) expect(DOCTOR_COMMANDS).toContainEqual(call);
    }
  });
});
