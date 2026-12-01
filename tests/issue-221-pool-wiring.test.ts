/**
 * #221 wiring: what a pooled launch and the operator alert actually do once an
 * account carries the subscription-access refusal. Drives `registerPoolBackend`
 * with real state files, like pool-selection.test.ts, so the assertions are on
 * the account a turn would launch on and on the alert text an operator (or an
 * agent reading the heartbeat) would act on.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// Hoisted above the import of index.ts: healthStateFile() resolves through
// homedir() at call time, so every state file lands in a throwaway directory.
const home = { dir: "" };
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.dir, default: { ...actual, homedir: () => home.dir } };
});

const { registerPoolBackend, healthStateFile, pendingOperatorAlerts } = await import("../src/index.js");
const { parseAuthFailure } = await import("../src/shim-core.js");

const ORG_DISABLED_TEXT =
  "Your organization has disabled Claude subscription access for Claude Code · " +
  "Use an Anthropic API key instead, or ask your admin to enable access";
const SESSION_EXPIRED = "Failed to authenticate: OAuth session expired and could not be refreshed";

/** The reason exactly as the shim would record it from the CLI's terminal result. */
function recordedReason(text: string): string {
  const hit = parseAuthFailure(
    JSON.stringify({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", result: text }),
  );
  if (!hit) throw new Error(`not recognised as an auth failure: ${text}`);
  return hit.reason;
}

function writeState(accountId: string, credential?: Record<string, unknown>): void {
  const file = healthStateFile(accountId);
  // Fail closed: never write a fixture anywhere but the throwaway directory.
  if (!home.dir || !file.startsWith(home.dir + sep)) {
    throw new Error(`state file resolved outside the test directory: ${file}`);
  }
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      accountId,
      updatedAt: Date.now(),
      windows: {
        five_hour: {
          status: "allowed",
          utilization: 0.1,
          resetsAt: Math.floor(Date.now() / 1000) + 3600,
          seenAt: Date.now(),
        },
      },
      credential,
    }),
  );
}

async function launchAccount(): Promise<string | undefined> {
  let backend: { id?: string; prepareExecution?: unknown } | undefined;
  const api = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    registerCliBackend: (b: { id?: string; prepareExecution?: unknown }) => {
      if (b.id === "clawd" || b.prepareExecution) backend = b;
    },
    registerProvider: () => {},
  } as never;
  registerPoolBackend(
    api,
    { id: "clawd", accounts: ["claw1", "claw2"] },
    [
      { id: "claw1", configDir: "/tmp/claw1-login" },
      { id: "claw2", configDir: "/tmp/claw2-login" },
    ],
    new Set(["claw1", "claw2"]),
  );
  if (!backend?.prepareExecution) throw new Error("pool backend did not register");
  const prepare = backend.prepareExecution as (ctx: Record<string, unknown>) => Promise<{ env: Record<string, string> }>;
  const { env } = await prepare({ modelId: "clawd/claude-opus-5", workspaceDir: "/tmp/ws" });
  return env.MULTI_CLAWD_ACCOUNT_ID;
}

beforeEach(() => {
  home.dir = mkdtempSync(join(tmpdir(), "mc-221-pool-"));
  // The state directory does not come from homedir() alone: OPENCLAW_HOME,
  // OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH take precedence when the
  // suite is run from a shell that has them set, and would point these tests
  // at a real installation. Pin all three inside the throwaway directory.
  vi.stubEnv("OPENCLAW_HOME", home.dir);
  vi.stubEnv("OPENCLAW_STATE_DIR", join(home.dir, ".openclaw"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", join(home.dir, ".openclaw", "openclaw.json"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home.dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("pooled launch and alert for a subscription-access refusal (#221)", () => {
  test("the launch goes to the healthy sibling and the alert does not send the operator to log in", async () => {
    writeState("claw1", { status: "failed", reason: recordedReason(ORG_DISABLED_TEXT), seenAt: Date.now() - 60_000 });
    writeState("claw2");
    expect(await launchAccount()).toBe("claw2");

    const alerts = pendingOperatorAlerts(Date.now()) ?? "";
    expect(alerts).toMatch(/account "claw1" is excluded/);
    expect(alerts).toContain("ask your admin to enable access");
    expect(alerts).toContain("logging in again will not fix this");
    expect(alerts).not.toContain("multi-clawd login");
    expect(alerts).not.toContain("re-authenticate");
  });

  test("past the hard exclusion it is still not chosen over the sibling, and still no login advice", async () => {
    writeState("claw1", {
      status: "failed",
      reason: recordedReason(ORG_DISABLED_TEXT),
      seenAt: Date.now() - 16 * 60 * 1000,
    });
    writeState("claw2");
    expect(await launchAccount()).toBe("claw2");

    const alerts = pendingOperatorAlerts(Date.now()) ?? "";
    expect(alerts).toMatch(/account "claw1" is unproven/);
    expect(alerts).toContain("multi-clawd doctor --probe");
    expect(alerts).not.toContain("multi-clawd login");
    expect(alerts).not.toContain("re-authenticate");
  });

  test("with every account refused this way, the hard error does not name the login command", async () => {
    const credential = { status: "failed", reason: recordedReason(ORG_DISABLED_TEXT), seenAt: Date.now() - 60_000 };
    writeState("claw1", credential);
    writeState("claw2", credential);
    const error = await launchAccount().then(
      () => undefined,
      (err: unknown) => String(err),
    );
    expect(error).toContain("every account's login is rejected by the Claude CLI — logging in again will not fix this.");
    expect(error).not.toContain("multi-clawd login");
    // The alert raised for it, read on its own line: other alerts in this
    // module's state belong to other tests.
    const raised = (pendingOperatorAlerts(Date.now()) ?? "").split("\n").filter((l) => l.includes("every account's login"));
    expect(raised).toHaveLength(1);
    expect(raised[0]).not.toContain("multi-clawd login");
  });

  test("with a dead login beside it, the hard error still names the login command", async () => {
    writeState("claw1", { status: "failed", reason: recordedReason(ORG_DISABLED_TEXT), seenAt: Date.now() - 60_000 });
    writeState("claw2", { status: "failed", reason: recordedReason(SESSION_EXPIRED), seenAt: Date.now() - 60_000 });
    const error = await launchAccount().then(
      () => undefined,
      (err: unknown) => String(err),
    );
    // Only the account a login can fix is named for it.
    expect(error).toContain("re-authenticate claw2 with `multi-clawd login <account>`");
    expect(error).not.toContain("re-authenticate with `multi-clawd login <account>`");
    expect(error).toContain("logging in again will not fix this; once access is enabled for the account");
  });

  test("with every account an ordinary dead login, the hard error is worded as it always was", async () => {
    const credential = { status: "failed", reason: recordedReason(SESSION_EXPIRED), seenAt: Date.now() - 60_000 };
    writeState("claw1", credential);
    writeState("claw2", credential);
    const error = await launchAccount().then(
      () => undefined,
      (err: unknown) => String(err),
    );
    expect(error).toContain(
      "every account's login is rejected by the Claude CLI — re-authenticate with `multi-clawd login <account>`.",
    );
  });

  test("an ordinary rejected login keeps the login advice it always had", async () => {
    writeState("claw1", { status: "failed", reason: recordedReason(SESSION_EXPIRED), seenAt: Date.now() - 60_000 });
    writeState("claw2");
    expect(await launchAccount()).toBe("claw2");

    const alerts = pendingOperatorAlerts(Date.now()) ?? "";
    expect(alerts).toMatch(/account "claw1" is excluded/);
    expect(alerts).toContain("Fix with `multi-clawd login claw1`.");
  });
});
