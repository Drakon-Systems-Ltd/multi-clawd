/**
 * #221 wiring: what a pooled launch and the operator alert actually do once an
 * account carries the subscription-access refusal. The pool STOPS: it does
 * not choose a sibling, on the launch after the refusal or on any later one,
 * and it tells the operator. Drives `registerPoolBackend`
 * with real state files, like pool-selection.test.ts, so the assertions are on
 * the account a turn would launch on and on the alert text an operator (or an
 * agent reading the heartbeat) would act on.
 */
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const { registerPoolBackend, healthStateFile, pendingOperatorAlerts, clearAccountCredentialFailure } = await import(
  "../src/index.js"
);
const { mergeHealthStates, parseAuthFailure, parseStoredState, recordCredentialFailure } = await import(
  "../src/shim-core.js"
);

const ORG_DISABLED_TEXT =
  "Your organization has disabled Claude subscription access for Claude Code · " +
  "Use an Anthropic API key instead, or ask your admin to enable access";
const SESSION_EXPIRED = "Failed to authenticate: OAuth session expired and could not be refreshed";

/**
 * The credential record exactly as the shim would write it from the CLI's
 * terminal result: parsed, recorded, serialised and read back, so the fixture
 * is what a later process finds on disk and not a hand-built object.
 */
function recorded(text: string, seenAt: number): Record<string, unknown> {
  const hit = parseAuthFailure(
    JSON.stringify({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", result: text }),
  );
  if (!hit) throw new Error(`not recognised as an auth failure: ${text}`);
  const state = recordCredentialFailure({ accountId: "fixture", windows: {} }, hit.reason, seenAt, hit.cause);
  return parseStoredState(JSON.stringify(state))!.credential as unknown as Record<string, unknown>;
}

function readCredential(accountId: string): Record<string, unknown> | undefined {
  return (JSON.parse(readFileSync(healthStateFile(accountId), "utf8")) as { credential?: Record<string, unknown> }).credential;
}

/** The files in the throwaway state directory, to prove a refused launch moved no sticky entry and journalled nothing. */
function stateFiles(): string[] {
  const dir = join(healthStateFile("x"), "..");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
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

type Account = { id: string; configDir: string; disabled?: boolean };
const TWO: Account[] = [
  { id: "claw1", configDir: "/tmp/claw1-login" },
  { id: "claw2", configDir: "/tmp/claw2-login" },
];

/** The environment the most recent successful launch was prepared with. */
let lastLaunchEnv: Record<string, string> = {};

async function launchAccount(accounts: Account[] = TWO): Promise<string | undefined> {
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
    { id: "clawd", accounts: accounts.map((a) => a.id) },
    accounts as never,
    new Set(accounts.map((a) => a.id)),
  );
  if (!backend?.prepareExecution) throw new Error("pool backend did not register");
  const prepare = backend.prepareExecution as (ctx: Record<string, unknown>) => Promise<{ env: Record<string, string> }>;
  const { env } = await prepare({ modelId: "clawd/claude-opus-5", workspaceDir: "/tmp/ws" });
  lastLaunchEnv = env;
  return env.MULTI_CLAWD_ACCOUNT_ID;
}

/** The launch outcome as one value: the account it would run on, or the error it stopped with. */
async function launchOutcome(accounts: Account[] = TWO): Promise<{ account?: string; error?: string }> {
  return launchAccount(accounts).then(
    (account) => ({ account }),
    (err: unknown) => ({ error: String(err) }),
  );
}

function heldAlerts(): string[] {
  return (pendingOperatorAlerts(Date.now()) ?? "").split("\n").filter((l) => l.includes("pool clawd: stopped"));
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

describe("a pool with an organisation-denied member stops and notifies (#221)", () => {
  test("the launch after the refusal does not go to the healthy sibling: it stops, and says why", async () => {
    writeState("claw1", recorded(ORG_DISABLED_TEXT, Date.now() - 60_000));
    writeState("claw2");
    const claw2Before = readFileSync(healthStateFile("claw2"), "utf8");

    const outcome = await launchOutcome();
    expect(outcome.account).toBeUndefined();
    expect(outcome.error).toContain("pool clawd: stopped");
    expect(outcome.error).toContain('account "claw1"');
    expect(outcome.error).toContain("organization has disabled Claude subscription access for Claude Code");
    expect(outcome.error).toContain("The pool will not route to another account on its own while this stands.");
    expect(outcome.error).toContain("ask the organization's admin to enable access, then prove it with `multi-clawd doctor --probe`");
    expect(outcome.error).toContain("logging in again does not lift this");
    expect(outcome.error).not.toContain("multi-clawd login");
    expect(outcome.error).not.toContain("re-authenticate");

    // Nothing was written by the refused launch: no sticky entry, no rotation
    // journal, and the sibling's record is byte for byte what it was.
    expect(stateFiles().filter((f) => /sticky|history/.test(f))).toEqual([]);
    expect(readFileSync(healthStateFile("claw2"), "utf8")).toBe(claw2Before);

    const alerts = heldAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("ERROR");
    expect(alerts[0]).toContain('account "claw1"');
    expect(alerts[0]).toContain("multi-clawd doctor --probe");
    expect(alerts[0]).not.toContain("multi-clawd login");
    // Not announced as an ordinary benched login either: there is no
    // "excluded, the rest carries on" line for it.
    expect(pendingOperatorAlerts(Date.now()) ?? "").not.toMatch(/account "claw1" is (excluded|unproven)/);
  });

  test("it stops whichever member is denied, home or not", async () => {
    writeState("claw1");
    writeState("claw2", recorded(ORG_DISABLED_TEXT, Date.now() - 60_000));
    const outcome = await launchOutcome();
    expect(outcome.account).toBeUndefined();
    expect(outcome.error).toContain("pool clawd: stopped");
    expect(outcome.error).toContain('account "claw2"');
  });

  test("every later launch stops too: the denial does not soften with age", async () => {
    for (const age of [14 * 60_000, 16 * 60_000, 7 * 3600_000, 30 * 24 * 3600_000]) {
      writeState("claw1", recorded(ORG_DISABLED_TEXT, Date.now() - age));
      writeState("claw2");
      for (let launch = 0; launch < 3; launch++) {
        const outcome = await launchOutcome();
        expect(outcome.account, `age ${age}, launch ${launch}`).toBeUndefined();
        expect(outcome.error).toContain("pool clawd: stopped");
      }
      // Never the re-test wording of an ordinary rejected login past its TTL.
      expect(pendingOperatorAlerts(Date.now()) ?? "").not.toContain("unproven");
    }
  });

  test("a refusal whose wording sits past the stored excerpt still stops the pool", async () => {
    const long = `${"Request refused by policy gateway. ".repeat(8)}${ORG_DISABLED_TEXT}`;
    const credential = recorded(long, Date.now() - 20 * 60_000);
    // The excerpt lost the wording; the stored cause is what carries it.
    expect(String(credential.reason)).not.toMatch(/has disabled/);
    expect(credential.cause).toBe("org_access_disabled");
    writeState("claw1", credential);
    writeState("claw2");
    const outcome = await launchOutcome();
    expect(outcome.account).toBeUndefined();
    expect(outcome.error).toContain("pool clawd: stopped");
  });

  test("a record carrying only the wording, without the stored cause, stops the pool as well", async () => {
    writeState("claw1", { status: "failed", reason: ORG_DISABLED_TEXT, seenAt: Date.now() - 3 * 3600_000 });
    writeState("claw2");
    expect((await launchOutcome()).error).toContain("pool clawd: stopped");
  });

  test("a later ordinary failure on the same account does not replace the denial, whichever way it is folded", async () => {
    const t0 = Date.now() - 2 * 3600_000;
    const onDisk = { accountId: "claw1", windows: {}, credential: recorded(ORG_DISABLED_TEXT, t0) } as never;
    // Recording stamps only what was just seen; the merge against the
    // persisted record is what keeps the denial (the login probe's re-stamp).
    const restamped = recordCredentialFailure(onDisk, "login probe found no credential", t0 + 60_000);
    expect(restamped.credential?.cause).toBeUndefined();
    expect(mergeHealthStates(onDisk, restamped).credential).toMatchObject({
      status: "failed",
      cause: "org_access_disabled",
      causeSeenAt: t0,
      seenAt: t0 + 60_000,
    });
    // A process that never saw the denial (another shim), folded either way
    // round: as the newer live write, and as the snapshot an older delta
    // carrying the denial arrives over.
    const fresh = recordCredentialFailure({ accountId: "claw1", windows: {} }, SESSION_EXPIRED, t0 + 120_000);
    const expected = { status: "failed", cause: "org_access_disabled", causeSeenAt: t0, seenAt: t0 + 120_000 };
    const merged = mergeHealthStates(onDisk, fresh);
    expect(merged.credential).toMatchObject(expected);
    expect(mergeHealthStates(fresh, onDisk).credential).toMatchObject(expected);

    writeState("claw1", merged.credential as never);
    writeState("claw2");
    const outcome = await launchOutcome();
    expect(outcome.error).toContain("pool clawd: stopped");
    // The alert tells the denial from the failure that came after it.
    expect(outcome.error).toContain("Its login was also rejected");
    expect(outcome.error).toContain("multi-clawd doctor --probe");
  });

  test("a denial that a success ended does not come back from another process's memory", () => {
    const t0 = Date.now() - 3600_000;
    const stale = { accountId: "claw1", windows: {}, credential: recorded(ORG_DISABLED_TEXT, t0) } as never;
    const cleared = mergeHealthStates(stale, {
      accountId: "claw1",
      windows: {},
      credential: { status: "ok", seenAt: t0 + 60_000 },
    } as never);
    expect(cleared.credential).toEqual({ status: "ok", seenAt: t0 + 60_000 });
    expect(mergeHealthStates(cleared, stale).credential).toEqual(cleared.credential);
    // A later ordinary failure remembers the success it replaced, so it
    // stays ordinary even when the stale copy is merged in afterwards…
    const later = mergeHealthStates(
      cleared,
      recordCredentialFailure({ accountId: "claw1", windows: {} }, SESSION_EXPIRED, t0 + 120_000),
    );
    expect(later.credential).toMatchObject({ status: "failed", seenAt: t0 + 120_000, lastOkAt: t0 + 60_000 });
    expect(later.credential?.cause).toBeUndefined();
    expect(mergeHealthStates(later, stale).credential?.cause).toBeUndefined();
    // …while a denial observed after that success holds again.
    const again = mergeHealthStates(later, {
      accountId: "claw1",
      windows: {},
      credential: recorded(ORG_DISABLED_TEXT, t0 + 180_000),
    } as never);
    expect(again.credential).toMatchObject({ status: "failed", cause: "org_access_disabled", seenAt: t0 + 180_000 });
  });

  test("the outcome does not depend on the order the records are folded in", () => {
    const t0 = Date.now() - 3600_000;
    const state = (credential: unknown) => ({ accountId: "claw1", windows: {}, credential }) as never;
    const denial = state(recorded(ORG_DISABLED_TEXT, t0));
    const ok = state({ status: "ok", seenAt: t0 + 60_000 });
    const failure = recordCredentialFailure({ accountId: "claw1", windows: {} }, SESSION_EXPIRED, t0 + 120_000) as never;
    const fold = (records: never[]) => records.reduce((disk, live) => mergeHealthStates(disk, live) as never);
    const orders = (r: never[]) => [
      [r[0], r[1], r[2]], [r[0], r[2], r[1]], [r[1], r[0], r[2]], [r[1], r[2], r[0]], [r[2], r[0], r[1]], [r[2], r[1], r[0]],
    ];
    // Denied, then a success, then an ordinary failure: the denial is over.
    for (const order of orders([denial, ok, failure])) {
      const credential = (fold(order) as { credential: Record<string, unknown> }).credential;
      expect(credential).toEqual({ status: "failed", reason: SESSION_EXPIRED, seenAt: t0 + 120_000, lastOkAt: t0 + 60_000 });
    }
    // A success, then denied, then an ordinary failure: the denial stands.
    const lateDenial = state(recorded(ORG_DISABLED_TEXT, t0 + 90_000));
    for (const order of orders([ok, lateDenial, failure])) {
      const credential = (fold(order) as { credential: Record<string, unknown> }).credential;
      expect(credential).toEqual({
        status: "failed",
        reason: SESSION_EXPIRED,
        cause: "org_access_disabled",
        causeSeenAt: t0 + 90_000,
        seenAt: t0 + 120_000,
        lastOkAt: t0 + 60_000,
      });
    }
  });

  test("a success stamped the same instant as a denial does not end it, whichever is on disk", () => {
    const t0 = Date.now() - 3600_000;
    const state = (credential: unknown) => ({ accountId: "claw1", windows: {}, credential }) as never;
    const denial = state(recorded(ORG_DISABLED_TEXT, t0));
    const ok = state({ status: "ok", seenAt: t0 });
    for (const merged of [mergeHealthStates(denial, ok), mergeHealthStates(ok, denial)]) {
      expect(merged.credential).toMatchObject({ status: "failed", cause: "org_access_disabled", seenAt: t0 });
      // …and a later ordinary failure keeps it.
      const later = mergeHealthStates(
        merged,
        recordCredentialFailure({ accountId: "claw1", windows: {} }, SESSION_EXPIRED, t0 + 60_000),
      );
      expect(later.credential).toMatchObject({ status: "failed", cause: "org_access_disabled", causeSeenAt: t0 });
    }
    // An ordinary failure and a success at the same instant: live wins, as before.
    const dead = recordCredentialFailure({ accountId: "claw1", windows: {} }, SESSION_EXPIRED, t0) as never;
    expect(mergeHealthStates(dead, ok).credential?.status).toBe("ok");
    expect(mergeHealthStates(ok, dead).credential?.status).toBe("failed");
  });

  test("`multi-clawd login` does not lift it; an ordinary dead login is still cleared by it", async () => {
    writeState("claw1", recorded(ORG_DISABLED_TEXT, Date.now() - 60_000));
    writeState("claw2");
    expect(clearAccountCredentialFailure("claw1")).toBe(false);
    expect(readCredential("claw1")).toMatchObject({ status: "failed", cause: "org_access_disabled" });
    expect((await launchOutcome()).error).toContain("pool clawd: stopped");

    writeState("claw2", recorded(SESSION_EXPIRED, Date.now() - 60_000));
    expect(clearAccountCredentialFailure("claw2")).toBe(true);
    expect(readCredential("claw2")?.status).toBe("ok");
  });

  test("the alert is raised from the recorded state alone, before any further launch, and ends with the denial", async () => {
    // Register the pool with both members healthy, as a running gateway has.
    writeState("claw1");
    writeState("claw2");
    expect(await launchAccount()).toBe("claw1");
    expect(heldAlerts()).toEqual([]);

    // The shim records the refusal during a turn; no pooled launch follows.
    writeState("claw1", recorded(ORG_DISABLED_TEXT, Date.now() - 1000));
    const alerts = heldAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('account "claw1"');

    // A successful turn on the account (the operator's `doctor --probe`)
    // writes an "ok" record. The alert ends and the pool serves again, from
    // home, with nothing left over from the hold.
    writeState("claw1", { status: "ok", seenAt: Date.now() });
    expect(heldAlerts()).toEqual([]);
    expect(await launchAccount()).toBe("claw1");
    expect(heldAlerts()).toEqual([]);
  });

  test("an earlier alert about the same account does not sit beside the hold and contradict it", async () => {
    writeState("claw1", recorded(SESSION_EXPIRED, Date.now() - 16 * 60_000));
    writeState("claw2");
    expect(await launchAccount()).toBe("claw2");
    expect(pendingOperatorAlerts(Date.now()) ?? "").toContain("Fix with `multi-clawd login claw1`.");

    writeState("claw1", recorded(ORG_DISABLED_TEXT, Date.now() - 1000));
    expect((await launchOutcome()).error).toContain("pool clawd: stopped");
    const alerts = pendingOperatorAlerts(Date.now()) ?? "";
    expect(alerts).toContain("pool clawd: stopped");
    expect(alerts).not.toContain("multi-clawd login claw1");
    expect(alerts).not.toMatch(/account "claw1" is (excluded|unproven)/);
  });

  test("an account the operator took out of the pool does not hold it", async () => {
    writeState("claw1", recorded(ORG_DISABLED_TEXT, Date.now() - 60_000));
    writeState("claw2");
    const accounts: Account[] = [{ ...TWO[0], disabled: true }, TWO[1]];
    expect(await launchAccount(accounts)).toBe("claw2");
    expect(heldAlerts()).toEqual([]);
  });

  test("with every account denied the pool stops the same way and never names the login command", async () => {
    writeState("claw1", recorded(ORG_DISABLED_TEXT, Date.now() - 60_000));
    writeState("claw2", recorded(ORG_DISABLED_TEXT, Date.now() - 60_000));
    const outcome = await launchOutcome();
    expect(outcome.error).toContain("pool clawd: stopped");
    expect(outcome.error).toContain('account "claw1"');
    expect(outcome.error).toContain('account "claw2"');
    expect(outcome.error).not.toContain("multi-clawd login");
    expect(heldAlerts()).toHaveLength(1);
  });

  test("a denied account beside a dead login: the pool stops for the denial", async () => {
    writeState("claw1", recorded(ORG_DISABLED_TEXT, Date.now() - 60_000));
    writeState("claw2", recorded(SESSION_EXPIRED, Date.now() - 60_000));
    const outcome = await launchOutcome();
    expect(outcome.error).toContain("pool clawd: stopped");
    expect(outcome.error).toContain('account "claw1"');
    expect(outcome.error).not.toContain("every account's login is rejected");
  });
});

describe("pools without a denied member behave as they did (#221)", () => {
  test("a healthy pool launches on its home account and raises nothing", async () => {
    writeState("claw1");
    writeState("claw2");
    expect(await launchAccount()).toBe("claw1");
    expect(pendingOperatorAlerts(Date.now()) ?? "").not.toContain("stopped");
    // The shim is told where every enabled member keeps its state, the
    // launched one included, so a hold that begins mid-turn is visible to it.
    expect(JSON.parse(lastLaunchEnv.MULTI_CLAWD_POOL_STATE_FILES)).toEqual([
      healthStateFile("claw1"),
      healthStateFile("claw2"),
    ]);
  });

  test("an ordinary rejected login is benched, the sibling serves, and the login advice is unchanged", async () => {
    const credential = recorded(SESSION_EXPIRED, Date.now() - 60_000);
    expect(credential.cause).toBeUndefined();
    writeState("claw1", credential);
    writeState("claw2");
    expect(await launchAccount()).toBe("claw2");

    const alerts = pendingOperatorAlerts(Date.now()) ?? "";
    expect(alerts).toMatch(/account "claw1" is excluded/);
    expect(alerts).toContain("Fix with `multi-clawd login claw1`.");
    expect(alerts).not.toContain("stopped");
  });

  test("past its hard exclusion an ordinary rejected login is still only unproven, and the sibling serves", async () => {
    writeState("claw1", recorded(SESSION_EXPIRED, Date.now() - 16 * 60_000));
    writeState("claw2");
    expect(await launchAccount()).toBe("claw2");
    const alerts = pendingOperatorAlerts(Date.now()) ?? "";
    expect(alerts).toMatch(/account "claw1" is unproven/);
    expect(alerts).toContain("Fix with `multi-clawd login claw1`.");
  });

  test("with every account an ordinary dead login, the hard error is worded as it always was", async () => {
    writeState("claw1", recorded(SESSION_EXPIRED, Date.now() - 60_000));
    writeState("claw2", recorded(SESSION_EXPIRED, Date.now() - 60_000));
    const outcome = await launchOutcome();
    expect(outcome.error).toContain(
      "every account's login is rejected by the Claude CLI — re-authenticate with `multi-clawd login <account>`.",
    );
    expect(outcome.error).not.toContain("stopped");
  });
});
