import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

// #233: an unattended `update` must never restart the gateway, and the restart
// advice `setup` prints must say what a restart costs.
//
// Everything here runs against a throwaway copy of the CLI. `openclaw` and
// `npm` are inert stubs that only record their argv, `doctor.mjs` and
// `setup.mjs` are stubs, the child's PATH holds nothing but those stubs, and
// HOME is a fresh empty directory per command. No real gateway, config,
// process, credential or session is reachable from a child.

const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const PKG = "@drakon-systems/multi-clawd";
const RESTART_PROMPT = "Restart the gateway to load it?";
const tempDirs: string[] = [];
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Fixture = { cli: string; env: Record<string, string>; log: string; ttyStub: string; config: string };

function fixture(extraEnv: Record<string, string> = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "mc-233-"));
  tempDirs.push(dir);
  const app = join(dir, "app");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const plugin = join(dir, "plugin");
  mkdirSync(join(app, "scripts"), { recursive: true });
  mkdirSync(join(app, "dist"), { recursive: true });
  for (const d of [bin, home, plugin]) mkdirSync(d);
  for (const file of ["cli.mjs", "_shared.mjs"]) copyFileSync(join(ROOT, "scripts", file), join(app, "scripts", file));
  copyFileSync(join(ROOT, "dist", "update-core.js"), join(app, "dist", "update-core.js"));
  writeFileSync(join(app, "package.json"), JSON.stringify({ type: "module", version: "2.4.1" }));
  writeFileSync(join(app, "scripts", "doctor.mjs"), "process.exit(0);\n");
  // Stand-in for the wizard: prints the closing advice the real one prints,
  // and writes the config only when told to.
  writeFileSync(join(app, "scripts", "setup.mjs"), [
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "import { dirname } from 'node:path';",
    "const mode = process.env.STUB_SETUP;",
    "const dry = process.argv.includes('--dry-run');",
    "if (mode === 'fail') process.exit(3);",
    "if (mode === 'write' && !dry) {",
    "  mkdirSync(dirname(process.env.STUB_CONFIG), { recursive: true });",
    "  writeFileSync(process.env.STUB_CONFIG, JSON.stringify({ plugins: { stub: Date.now() } }));",
    "  console.log('Done. Finish with:\\n\\n  openclaw gateway restart\\n');",
    "}",
    "",
  ].join("\n"));
  writeFileSync(join(plugin, "package.json"), JSON.stringify({ version: "2.4.0" }));
  const log = join(dir, "calls.jsonl");
  writeFileSync(log, "");
  const record = JSON.stringify({ install: { source: "clawhub", version: "2.4.0", installPath: plugin } });
  const openclaw = join(bin, "openclaw");
  writeFileSync(openclaw, `#!${process.execPath}\nconst { appendFileSync } = require('node:fs');\nconst a = process.argv.slice(2);\nappendFileSync(process.env.CALL_LOG, JSON.stringify(a) + '\\n');\nif (a[0] === 'plugins' && a[1] === 'inspect') console.log(${JSON.stringify(record)});\nprocess.exit(0);\n`);
  chmodSync(openclaw, 0o755);
  const npm = join(bin, "npm");
  writeFileSync(npm, `#!${process.execPath}\nconst { appendFileSync } = require('node:fs');\nappendFileSync(process.env.CALL_LOG, JSON.stringify(['npm', ...process.argv.slice(2)]) + '\\n');\nconsole.log('2.4.1');\n`);
  chmodSync(npm, 0o755);
  // Makes the child see a terminal on stdin while the test still drives it
  // through a pipe: the only way to answer a prompt without a real terminal.
  const ttyStub = join(dir, "tty-stub.mjs");
  writeFileSync(ttyStub, "Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });\n");
  const config = join(home, ".openclaw", "openclaw.json");
  return {
    cli: join(app, "scripts", "cli.mjs"),
    env: { PATH: bin, HOME: home, CALL_LOG: log, STUB_CONFIG: config, ...extraEnv },
    log,
    ttyStub,
    config,
  };
}

function calls(fx: Fixture): string[][] {
  return readFileSync(fx.log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
}
const restarts = (fx: Fixture) => calls(fx).filter((a) => a[0] === "gateway");
const installs = (fx: Fixture) => calls(fx).filter((a) => a[0] === "plugins" && a[1] === "install");

function runUnattended(fx: Fixture, args: string[], input = "") {
  return spawnSync(process.execPath, [fx.cli, ...args], { encoding: "utf8", env: fx.env, input, timeout: 30000 });
}

/** Runs the CLI as if on a terminal, typing each answer when its prompt appears. */
function runInteractive(fx: Fixture, args: string[], answers: Array<[prompt: string, answer: string]>) {
  return new Promise<{ status: number | null; stdout: string; stderr: string; unanswered: number }>((done, fail) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(fx.ttyStub).href, fx.cli, ...args], { env: fx.env, stdio: "pipe" });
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
    expect(stdout).toMatch(/done — v2\.4\.0 installed; it loads on the next gateway restart/);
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
    expect(result.stdout).toMatch(/done — now on v2\.4\.0/);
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

  test("declining the install is unchanged: nothing installed, nothing restarted", async () => {
    const fx = fixture();
    const result = await runInteractive(fx, ["update"], [["Update now?", "n"]]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(installs(fx)).toEqual([]);
    expect(restarts(fx)).toEqual([]);
    expect(result.stdout).not.toContain(RESTART_PROMPT);
  }, 30000);
});

describe("setup's restart advice is qualified (#233)", () => {
  const QUALIFIER = /About `openclaw gateway restart` above/;

  test("the wizard still ends by telling the reader to restart the gateway", () => {
    expect(readFileSync(join(ROOT, "scripts", "setup.mjs"), "utf8")).toMatch(/Done\. Finish with:[\s\S]*\n {2}openclaw gateway restart\n/);
  });

  test("after setup writes the config, the restart advice says what it interrupts", () => {
    const fx = fixture({ STUB_SETUP: "write" });
    const result = runUnattended(fx, ["setup"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(fx.config)).toBe(true);
    const advice = result.stdout.indexOf("openclaw gateway restart");
    const qualifier = result.stdout.search(QUALIFIER);
    expect(advice).toBeGreaterThan(-1);
    expect(qualifier).toBeGreaterThan(advice);
    expect(result.stdout).toMatch(/interrupts running turns/);
    expect(result.stdout).toMatch(/no turns are in flight/);
    expect(restarts(fx)).toEqual([]);
  }, 30000);

  test("no qualifier when setup wrote nothing", () => {
    for (const [mode, args] of [["noop", ["setup"]], ["write", ["setup", "--dry-run"]]] as const) {
      const fx = fixture({ STUB_SETUP: mode });
      const result = runUnattended(fx, [...args]);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(existsSync(fx.config)).toBe(false);
      expect(result.stdout).not.toMatch(QUALIFIER);
      expect(restarts(fx)).toEqual([]);
    }
  }, 30000);

  test("a failed setup keeps its exit status and prints no restart advice", () => {
    const fx = fixture({ STUB_SETUP: "fail" });
    const result = runUnattended(fx, ["setup"]);
    expect(result.status).toBe(3);
    expect(result.stdout).not.toMatch(QUALIFIER);
  }, 30000);
});
