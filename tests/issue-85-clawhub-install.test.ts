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

/**
 * The parent environment with every OPENCLAW_* variable removed
 * (OPENCLAW_HOME, OPENCLAW_STATE_DIR, OPENCLAW_CONFIG_PATH, OPENCLAW_PROFILE,
 * ...), so scripts/_shared.mjs resolves every OpenClaw path under the
 * temporary HOME and never reaches the real installation (#240 F8).
 */
function isolatedEnv(home: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("OPENCLAW_")) env[key] = value;
  return { ...env, HOME: home, ...extra };
}

/**
 * `installLeavesNoRecord` switches off the stub's recording of a successful
 * install: the install still exits 0, but `plugins inspect` keeps answering
 * as it did before the install.
 */
function fakeCli(opts: { clawhubFails: boolean; trackedSource?: string; installedVersion?: string; latestVersion?: string; failure?: string; failureStdout?: string; failureTermination?: "SIGINT" | 130; installLeavesNoRecord?: boolean }) {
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
  const openclaw = join(bin, "openclaw");
  // A successful install is recorded the way a real one is: the requested
  // version lands in the plugin's package.json, and `plugins inspect` then
  // returns a record with that version and that installPath. Before the
  // install, inspect answers with the starting state.
  const manifest = join(plugin, "package.json");
  const recorded = join(dir, "install-recorded");
  const recordInstall = opts.installLeavesNoRecord
    ? ""
    : `if (a[0] === 'plugins' && a[1] === 'install' && process.env.CLAWHUB_FAIL !== '1') { writeFileSync(${JSON.stringify(manifest)}, JSON.stringify({ version: a[2].slice(a[2].lastIndexOf('@') + 1) })); writeFileSync(${JSON.stringify(recorded)}, ''); }\n`;
  writeFileSync(openclaw, `#!${process.execPath}\nconst { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');\nconst a = process.argv.slice(2);\nappendFileSync(process.env.CALL_LOG, JSON.stringify(a) + '\\n');\nif (a[0] === 'plugins' && a[1] === 'inspect') { const before = ${opts.trackedSource ? JSON.stringify({ source: opts.trackedSource, version: opts.installedVersion ?? "2.4.1", installPath: plugin }) : "null"}; const install = existsSync(${JSON.stringify(recorded)}) ? { source: 'clawhub', version: JSON.parse(readFileSync(${JSON.stringify(manifest)}, 'utf8')).version, installPath: ${JSON.stringify(plugin)} } : before; console.log(JSON.stringify({ install })); process.exit(0); }\nif (a[0] === 'plugins' && a[1] === 'install' && a[2].startsWith('clawhub:') && process.env.CLAWHUB_FAIL === '1') { ${opts.failureStdout ? `console.log(${JSON.stringify(opts.failureStdout)}); ` : ""}console.error(${JSON.stringify(opts.failure ?? "Package not found on ClawHub.")}); ${opts.failureTermination === "SIGINT" ? "process.kill(process.pid, 'SIGINT')" : `process.exit(${opts.failureTermination ?? 1})`}; }\nif (a[0] === 'plugins' && a[1] === 'install' && a.includes('--pin') && !a[2].startsWith('npm:')) { console.error('Bare pinned specs resolve to ClawHub'); process.exit(1); }\n${recordInstall}process.exit(0);\n`);
  chmodSync(openclaw, 0o755);
  const npm = join(bin, "npm");
  writeFileSync(npm, `#!${process.execPath}\nif (${JSON.stringify(opts.latestVersion ?? "2.4.1")} === 'missing') process.exit(1); console.log(${JSON.stringify(opts.latestVersion ?? "2.4.1")});\n`);
  chmodSync(npm, 0o755);
  const result = spawnSync(process.execPath, [join(app, "scripts", "cli.mjs"), "update"], {
    encoding: "utf8",
    env: isolatedEnv(home, { PATH: `${bin}:${process.env.PATH}`, CALL_LOG: log, CLAWHUB_FAIL: opts.clawhubFails ? "1" : "0" }),
    timeout: 30000,
  });
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  return { result, installs: calls.filter((args) => args[0] === "plugins" && args[1] === "install"), calls };
}

describe("multi-clawd update OpenClaw calls", () => {
  /** #233: this run has no terminal, so nobody typed yes to a restart. */
  test("installs once from ClawHub and, with no terminal, defers the gateway restart", () => {
    const { result, installs, calls } = fakeCli({ clawhubFails: false });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs).toEqual([CLAWHUB_INSTALL]);
    expect(calls.some((a) => a[0] === "gateway")).toBe(false);
    expect(result.stdout).toContain("gateway restart deferred");
  });

  test("an install that exits 0 but leaves no readable record is not confirmed: exit 1 and no gateway call", () => {
    const { result, installs, calls } = fakeCli({ clawhubFails: false, installLeavesNoRecord: true });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(installs).toEqual([CLAWHUB_INSTALL]);
    expect(result.stderr).toContain("install not confirmed");
    expect(result.stderr).toContain("could not be read");
    expect(calls.some((a) => a[0] === "gateway")).toBe(false);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/v2\.4\.1 (is )?installed/);
    expect(result.stdout).not.toMatch(/done —/);
    expect(result.stdout).not.toMatch(/deferred/);
  });

  /** #216/#240: any ClawHub failure stops; npm is never tried automatically. */
  function expectStoppedWithManualRetry(run: ReturnType<typeof fakeCli>, version = "2.4.1") {
    const { result, installs, calls } = run;
    expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
    expect(installs).toEqual([clawhubInstallArgs(PKG, version)]);
    expect(calls.some((a) => a[1] === "install" && String(a[2]).startsWith("npm:"))).toBe(false);
    expect(calls.some((a) => a[0] === "gateway")).toBe(false);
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
    const run = fakeCli({ clawhubFails: true, failure: "Package not found on ClawHub.", failureStdout: `Resolving clawhub:${RELEASE}…` });
    expectStoppedWithManualRetry(run);
  });

  test.each(["SIGINT", 130] as const)("an interrupted ClawHub install (%s) stops with no npm and no gateway call", (failureTermination) => {
    expectStoppedWithManualRetry(fakeCli({ clawhubFails: true, failure: "Package not found on ClawHub.", failureTermination }));
  });

  test("an up-to-date npm install is offered migration to ClawHub", () => {
    const { result, installs } = fakeCli({ clawhubFails: false, trackedSource: "npm" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs).toEqual([CLAWHUB_INSTALL]);
  });

  test("source migration pins the installed version even when registry is older", () => {
    expectStoppedWithManualRetry(fakeCli({ clawhubFails: true, trackedSource: "npm", installedVersion: "3.0.0", latestVersion: "2.4.1" }), "3.0.0");
  });

  test("a changed registry target is pinned exactly", () => {
    expectStoppedWithManualRetry(fakeCli({ clawhubFails: true, trackedSource: "npm", installedVersion: "2.3.0", latestVersion: "2.5.0" }), "2.5.0");
  });

  test("missing or malformed target never starts an install", () => {
    for (const latestVersion of ["missing", "bad-version"]) {
      const { result, installs } = fakeCli({ clawhubFails: false, latestVersion });
      expect(result.status).not.toBe(0);
      expect(installs).toHaveLength(0);
      expect(result.stdout).not.toContain("vundefined");
    }
  });
});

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
  writeFileSync(join(stateDir, "registry-check.json"), JSON.stringify({ latest: "0.0.1", checkedAt: Date.now() }));
  if (opts.installed) {
    mkdirSync(extension, { recursive: true });
    copyFileSync(join(ROOT, "openclaw.plugin.json"), join(extension, "openclaw.plugin.json"));
  }
  const log = join(dir, "calls.jsonl");
  writeFileSync(log, "");
  const record = JSON.stringify({ source: opts.source ?? "npm", version: "2.4.0", installPath: extension });
  const openclaw = join(bin, "openclaw");
  writeFileSync(openclaw, `#!${process.execPath}\nconst { appendFileSync } = require('node:fs');\nconst a = process.argv.slice(2);\nappendFileSync(process.env.CALL_LOG, JSON.stringify(a) + '\\n');\nif (a[0] === 'plugins' && a[1] === 'inspect') { console.log(JSON.stringify({ install: ${record} })); process.exit(0); }\nprocess.exit(1);\n`);
  chmodSync(openclaw, 0o755);
  const run = () => {
    const result = spawnSync(process.execPath, [join(ROOT, "scripts", "doctor.mjs")], {
      encoding: "utf8",
      env: isolatedEnv(home, { PATH: `${bin}:${process.env.PATH}`, CALL_LOG: log }),
      timeout: 30000,
    });
    expect(result.error).toBeUndefined();
    return result.stdout + result.stderr;
  };
  const inspects = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as string[]).filter((a) => a[0] === "plugins" && a[1] === "inspect").length;
  const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  return { run, inspects, calls, configPath, extension };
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
});
