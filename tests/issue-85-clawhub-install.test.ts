import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { classifyClawhubFailure, classifyInstallSource, exactTargetVersion, parseInstallRecord, pluginInstallAttempts } from "../src/update-core";

const PKG = "@drakon-systems/multi-clawd";
const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const tempDirs: string[] = [];
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const TARGET = { pkg: PKG, version: "2.4.1" };
const RELEASE = `${PKG}@2.4.1`;
/** The only single-line diagnostics that permit the automatic npm retry. */
const AVAILABILITY = [
  "Package not found on ClawHub.",
  `Version not found on ClawHub: ${RELEASE}.`,
  "ClawHub /api/v1/packages/%40drakon-systems%2Fmulti-clawd failed (503)",
];
/** Every line break a terminal or JavaScript recognises. */
const SEPARATORS = ["\r\n", "\r", "\n", "\v", "\f", "\u0085", "\u2028", "\u2029"];
/**
 * Archive-verification message families printed by the supported OpenClaw
 * installer (2026.8.1 `installPluginFromClawHub`), with the package filled in.
 */
const ARCHIVE_VERIFICATION = [
  "ClawHub archive fallback verification failed while reading the downloaded archive.",
  'ClawHub archive fallback verification rejected "package/dist/index.js" because it exceeds the per-file size limit.',
  "ClawHub archive fallback verification exceeded the total extracted-size limit.",
  "ClawHub archive fallback verification exceeded the archive entry limit.",
  "ClawHub archive fallback verification rejected the downloaded archive because it exceeds the ZIP archive size limit.",
  `ClawHub archive contents do not match files[] metadata for "${RELEASE}": expected dist/index.js to hash to ${"a".repeat(64)}, got ${"b".repeat(64)}.`,
  `ClawHub archive contents do not match files[] metadata for "${RELEASE}": missing "dist/index.js".`,
  `ClawHub archive contents do not match files[] metadata for "${RELEASE}": unexpected file "dist/extra.js".`,
  `ClawHub archive contents do not match files[] metadata for "${RELEASE}": _meta.json version does not match the package version.`,
  `ClawHub archive integrity mismatch for "${RELEASE}": expected sha256-aaa=, got sha256-bbb=.`,
  `ClawHub ClawPack integrity mismatch for "${RELEASE}": expected ${"a".repeat(64)}, got ${"b".repeat(64)}.`,
  `ClawHub ClawPack npm integrity mismatch for "${RELEASE}": expected sha512-aaa==, got unknown.`,
  `ClawHub ClawPack npm shasum mismatch for "${RELEASE}": expected ${"a".repeat(40)}, got ${"b".repeat(40)}.`,
  `ClawHub version metadata for "${RELEASE}" has an invalid sha256hash (empty string).`,
  `ClawHub version metadata for "${RELEASE}" has an invalid files[0].sha256 (missing).`,
  "invalid expected ClawHub archive integrity: not-a-digest",
  "checksum mismatch for downloaded archive",
];

describe("ClawHub install decisions", () => {
  test("versioned ClawHub is first and has no npm-only pin flag", () => {
    expect(pluginInstallAttempts(PKG, "2.4.1")).toEqual([
      ["plugins", "install", `clawhub:${PKG}@2.4.1`, "--force"],
      ["plugins", "install", `npm:${PKG}@2.4.1`, "--pin", "--force"],
    ]);
  });

  test("only a single diagnostic that ClawHub cannot serve the requested version can use npm", () => {
    for (const message of AVAILABILITY) {
      expect(classifyClawhubFailure({ status: 1 }, message, TARGET), message).toBe("fallback");
    }
    for (const message of ["Error: Package not found on ClawHub.", "  Package not found on ClawHub.  \n\n", "ClawHub /api/v1/packages/x/versions/2.4.1 failed (500)", "ClawHub /api/v1/download failed (504)"]) {
      expect(classifyClawhubFailure({ status: 1 }, message, TARGET), message).toBe("fallback");
    }
  });

  test("everything else stops", () => {
    for (const message of ["", "\n  \n", "blocked by moderation", "clawhub_download_blocked", "clawhub_security_unavailable", "trust check failed: ETIMEDOUT", "install policy denied", "invalid signature", "Install cancelled.", "aborted", "unexpected failure",
      // Rule D (#216): bare codes, other targets and other HTTP statuses do not establish the requested version is unavailable.
      "package_not_found", "version_not_found", "Version not found on ClawHub: @drakon-systems/multi-clawd@2.4.0.", "Version not found on ClawHub: @drakon-systems/multi-clawd@unknown.",
      "Version not found on ClawHub: @drakon-systems/other@2.4.1.", "Version not found on ClawHub: @drakon-systems/multi-clawd@2.4.1. Retry later", "Package not found on ClawHub. Did you mean multi-claw?",
      "ClawHub /api/v1/download failed (404): Not Found", "ClawHub /api/v1/packages failed (429): slow down", "ClawHub /api/v1/packages failed (503), retrying", "Registry /api failed (503): down",
      "ClawHub /api/v1/packages failed (503): upstream ECONNRESET", "ClawHub /api/v1/packages failed (502): security scan unavailable",
      // #240 F4: only the bare 5xx line is availability; any body after the status is terminal.
      "ClawHub /api/v1/download failed (503): unsupported engine node 18", "ClawHub /api/v1/download failed (503): permission denied",
      "ClawHub /api/v1/download failed (504): Gateway Timeout", "ClawHub /api/v1/download failed (503):", "ClawHub /api/v1/download failed (503) -",
      // Unsupported platform, engine or spec is not unavailability.
      "Installing clawhub:pkg@2.4.1: unsupported platform linux-riscv64", "clawhub:pkg@2.4.1 failed: unsupported engine node 18",
      "unsupported spec clawhub:pkg", "unknown option clawhub:", "ClawHub is temporarily unavailable",
      // Rule E: refused, reset and timed-out connections are manual retries.
      "connect ECONNREFUSED 203.0.113.1:443", "read ECONNRESET", "connect ETIMEDOUT 203.0.113.1:443",
      "fetch failed | connect ECONNREFUSED 127.0.0.1:443 | ECONNREFUSED",
      // DNS failures, including the supported CLI's own ` | ` renderer, are manual retries (#216).
      "getaddrinfo ENOTFOUND clawhub.ai", "getaddrinfo EAI_AGAIN clawhub.ai:443", "fetch failed | getaddrinfo ENOTFOUND clawhub.ai", "fetch failed | getaddrinfo EAI_AGAIN clawhub.ai | EAI_AGAIN",
      "TypeError: fetch failed", "fetch failed", "getaddrinfo ENOTFOUND registry.example.com", "getaddrinfo ENOTFOUND clawhub.ai.evil.example",
      // An arbitrary archive-reader error (OpenClaw passes those through verbatim).
      "invalid distance too far back"]) {
      expect(classifyClawhubFailure({ status: 1 }, message, TARGET), JSON.stringify(message)).toBe("stop");
    }
  });

  test.each(SEPARATORS)("a second line of any kind makes the failure ambiguous (%j)", (separator) => {
    for (const available of AVAILABILITY) {
      for (const other of ["Checking package", "EACCES: permission denied, mkdir '/x'", "ENOSPC: no space left on device", "Warning: config reloaded", available]) {
        for (const lines of [[other, available], [available, other]]) {
          expect(classifyClawhubFailure({ status: 1 }, lines.join(separator), TARGET), JSON.stringify(lines)).toBe("stop");
        }
      }
    }
  });

  test.each(ARCHIVE_VERIFICATION)("supported archive-verification diagnostic is terminal in any position: %s", (archive) => {
    const result = { status: 1 };
    expect(classifyClawhubFailure(result, archive, TARGET)).toBe("stop");
    expect(classifyClawhubFailure(result, `Error: ${archive}`, TARGET)).toBe("stop");
    for (const available of AVAILABILITY) {
      for (const separator of SEPARATORS) {
        expect(classifyClawhubFailure(result, [archive, available].join(separator), TARGET)).toBe("stop");
        expect(classifyClawhubFailure(result, [available, archive].join(separator), TARGET)).toBe("stop");
      }
      // One line: a 5xx body that quotes the archive failure is still terminal.
      expect(classifyClawhubFailure(result, `ClawHub /api/v1/download failed (503): ${archive}`, TARGET)).toBe("stop");
    }
  });

  test("an invalid requested target never permits npm", () => {
    for (const target of [{ pkg: PKG, version: "latest" }, { pkg: PKG, version: "" }, { pkg: "", version: "2.4.1" }]) {
      expect(classifyClawhubFailure({ status: 1 }, "Package not found on ClawHub.", target), JSON.stringify(target)).toBe("stop");
    }
  });

  test("interruption and spawn errors stop even after an availability diagnostic", () => {
    const output = "Package not found on ClawHub.";
    for (const result of [
      { status: null, signal: "SIGINT" },
      { status: 130 },
      { status: 143 },
      { status: null },
      { status: 1, error: new Error("spawn failed") },
    ]) {
      expect(classifyClawhubFailure(result, output, TARGET), JSON.stringify(result)).toBe("stop");
    }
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

function fakeCli(opts: { clawhubFails: boolean; trackedSource?: string; installedVersion?: string; latestVersion?: string; failure?: string; failureStdout?: string; failureTermination?: "SIGINT" | 130; npmFails?: boolean }) {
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
  writeFileSync(openclaw, `#!${process.execPath}\nconst { appendFileSync } = require('node:fs');\nconst a = process.argv.slice(2);\nappendFileSync(process.env.CALL_LOG, JSON.stringify(a) + '\\n');\nif (a[0] === 'plugins' && a[1] === 'inspect') { console.log(JSON.stringify({ install: ${opts.trackedSource ? JSON.stringify({ source: opts.trackedSource, version: opts.installedVersion ?? "2.4.1", installPath: plugin }) : "null"} })); process.exit(0); }\nif (a[0] === 'plugins' && a[1] === 'install' && a[2].startsWith('clawhub:') && process.env.CLAWHUB_FAIL === '1') { ${opts.failureStdout ? `console.log(${JSON.stringify(opts.failureStdout)}); ` : ""}console.error(${JSON.stringify(opts.failure ?? "Package not found on ClawHub.")}); ${opts.failureTermination === "SIGINT" ? "process.kill(process.pid, 'SIGINT')" : `process.exit(${opts.failureTermination ?? 1})`}; }\nif (a[0] === 'plugins' && a[1] === 'install' && a[2].startsWith('npm:') && process.env.NPM_FAIL === '1') { console.error('npm error 404 Not Found'); process.exit(1); }\nif (a[0] === 'plugins' && a[1] === 'install' && a.includes('--pin') && !a[2].startsWith('npm:')) { console.error('Bare pinned specs resolve to ClawHub'); process.exit(1); }\nprocess.exit(0);\n`);
  chmodSync(openclaw, 0o755);
  const npm = join(bin, "npm");
  writeFileSync(npm, `#!${process.execPath}\nif (${JSON.stringify(opts.latestVersion ?? "2.4.1")} === 'missing') process.exit(1); console.log(${JSON.stringify(opts.latestVersion ?? "2.4.1")});\n`);
  chmodSync(npm, 0o755);
  const result = spawnSync(process.execPath, [join(app, "scripts", "cli.mjs"), "update"], {
    encoding: "utf8",
    env: isolatedEnv(home, { PATH: `${bin}:${process.env.PATH}`, CALL_LOG: log, CLAWHUB_FAIL: opts.clawhubFails ? "1" : "0", NPM_FAIL: opts.npmFails ? "1" : "0" }),
    timeout: 30000,
  });
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  return { result, installs: calls.filter((args) => args[0] === "plugins" && args[1] === "install"), calls };
}

describe("multi-clawd update OpenClaw calls", () => {
  test("tries ClawHub first and stops after success", () => {
    const { result, installs } = fakeCli({ clawhubFails: false });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs).toEqual([pluginInstallAttempts(PKG, "2.4.1")[0]]);
  });

  test("uses npm only after ClawHub fails and explains the caution", () => {
    const { result, installs } = fakeCli({ clawhubFails: true });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs).toEqual([
      ["plugins", "install", "clawhub:@drakon-systems/multi-clawd@2.4.1", "--force"],
      ["plugins", "install", "npm:@drakon-systems/multi-clawd@2.4.1", "--pin", "--force"],
    ]);
    expect(result.stdout).toMatch(/falling back to npm.*source caution/);
  });

  function expectStoppedBeforeNpm(run: ReturnType<typeof fakeCli>) {
    const { result, installs, calls } = run;
    expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
    expect(installs).toEqual([pluginInstallAttempts(PKG, "2.4.1")[0]]);
    expect(calls.some((a) => a[0] === "gateway" && a[1] === "restart")).toBe(false);
    expect(calls.some((a) => a[1] === "install" && String(a[2]).startsWith("npm:"))).toBe(false);
    expect(result.stderr).toMatch(/npm was not tried/);
  }

  test.each([
    "Installing clawhub:@drakon-systems/multi-clawd@2.4.1: unsupported platform linux-riscv64",
    "clawhub:@drakon-systems/multi-clawd@2.4.1 failed: unsupported engine node 18",
    "ClawHub /api/v1/packages failed (503), retrying\nEACCES: permission denied, mkdir '/x'",
    "Package not found on ClawHub.\nENOSPC: no space left on device",
    "Checking package\nPackage not found on ClawHub.",
    "Package not found on ClawHub.\nPackage not found on ClawHub.",
    "Version not found on ClawHub: @drakon-systems/multi-clawd@2.4.0.",
    "version_not_found",
    "ClawHub /api/v1/download failed (404): Not Found",
    "ClawHub /api/v1/packages failed (503): upstream ECONNRESET",
    "ClawHub /api/v1/download failed (503): unsupported engine node 18",
    "ClawHub /api/v1/download failed (503): permission denied",
    "connect ECONNREFUSED 203.0.113.1:443",
    "fetch failed | getaddrinfo ENOTFOUND clawhub.ai",
    "getaddrinfo ENOTFOUND clawhub.ai",
    "fetch failed\ngetaddrinfo ENOTFOUND clawhub.ai",
    "TypeError: fetch failed",
    "getaddrinfo ENOTFOUND registry.example.com",
  ])("ambiguous ClawHub failure stops before npm and gateway restart: %j", (failure) => {
    expectStoppedBeforeNpm(fakeCli({ clawhubFails: true, failure }));
  });

  // Each case runs its own fake OpenClaw in a fresh temporary HOME (#216).
  test.each(ARCHIVE_VERIFICATION.flatMap((archive) => [
    [archive],
    [`${archive}\nPackage not found on ClawHub.`],
    [`Package not found on ClawHub.\n${archive}`],
    [`Version not found on ClawHub: ${RELEASE}.\r\n${archive}`],
  ]))("archive verification failure stops before npm and gateway restart: %j", (failure) => {
    expectStoppedBeforeNpm(fakeCli({ clawhubFails: true, failure }));
  });

  test.each([
    "Version not found on ClawHub: @drakon-systems/multi-clawd@2.4.1.",
    "ClawHub /api/v1/packages failed (503)",
  ])("a single unavailability diagnostic for the requested version falls back once: %s", (failure) => {
    const { result, installs, calls } = fakeCli({ clawhubFails: true, failure });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs).toEqual(pluginInstallAttempts(PKG, "2.4.1"));
    expect(calls.some((a) => a[0] === "gateway" && a[1] === "restart")).toBe(true);
  });

  // #240 F3: the decision covers stdout too, not only stderr.
  test.each([
    ["Archive integrity mismatch", "Package not found on ClawHub."],
    ["Downloading clawhub:@drakon-systems/multi-clawd@2.4.1", "Package not found on ClawHub."],
    ["Package not found on ClawHub.", "Package not found on ClawHub."],
  ])("a terminal or extra line on stdout stops before npm and gateway restart: %j / %j", (failureStdout, failure) => {
    const run = fakeCli({ clawhubFails: true, failure, failureStdout });
    expectStoppedBeforeNpm(run);
    expect(run.result.stdout).toContain(failureStdout);
  });

  // #240 F7: the one permitted npm retry failing ends the update; nothing restarts.
  test("a failed npm retry exits nonzero without restarting the gateway", () => {
    const { result, installs, calls } = fakeCli({ clawhubFails: true, npmFails: true });
    expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
    expect(installs).toEqual(pluginInstallAttempts(PKG, "2.4.1"));
    expect(calls.some((a) => a[0] === "gateway")).toBe(false);
    expect(result.stderr).toMatch(/install failed/);
  });

  test.each(["SIGINT", 130] as const)("an availability diagnostic followed by %s stops before npm and gateway restart", (failureTermination) => {
    const { result, installs, calls } = fakeCli({ clawhubFails: true, failure: "Package not found on ClawHub.", failureTermination });
    expect(result.status).not.toBe(0);
    expect(installs).toEqual([pluginInstallAttempts(PKG, "2.4.1")[0]]);
    expect(calls.some((a) => a[0] === "gateway" && a[1] === "restart")).toBe(false);
    expect(result.stderr).toMatch(/npm was not tried/);
  });

  test("an up-to-date npm install is offered migration to ClawHub", () => {
    const { result, installs } = fakeCli({ clawhubFails: false, trackedSource: "npm" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs).toEqual([pluginInstallAttempts(PKG, "2.4.1")[0]]);
  });

  test("moderation rejection stops before npm and gateway restart", () => {
    const { result, installs, calls } = fakeCli({ clawhubFails: true, failure: "blocked by moderation" });
    expect(result.status).not.toBe(0);
    expect(installs).toHaveLength(1);
    expect(calls.some((a) => a[0] === "gateway" && a[1] === "restart")).toBe(false);
    expect(result.stderr).toMatch(/npm was not tried/);
  });

  test("source migration pins the installed version even when registry is older", () => {
    const { installs } = fakeCli({ clawhubFails: true, trackedSource: "npm", installedVersion: "3.0.0", latestVersion: "2.4.1" });
    expect(installs).toEqual(pluginInstallAttempts(PKG, "3.0.0"));
  });

  test("a changed registry target is pinned on both attempts", () => {
    const { installs } = fakeCli({ clawhubFails: true, trackedSource: "npm", installedVersion: "2.3.0", latestVersion: "2.5.0" });
    expect(installs).toEqual(pluginInstallAttempts(PKG, "2.5.0"));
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
