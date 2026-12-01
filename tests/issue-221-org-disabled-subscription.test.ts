import { beforeAll, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isSubscriptionAccessDisabledReason,
  parseAuthFailure,
  parseBillingRefusal,
  parseModelLimitError,
  parseTransientApiError,
  recordCredentialFailure,
  type AccountHealthState,
} from "../src/shim-core";
import {
  CREDENTIAL_FAILED_TTL_MS,
  classifyAccountHealth,
  credentialFailureFor,
  credentialFixHint,
  pickPoolAccountForLaunch,
  type PoolVerdict,
} from "../src/health";
import { chooseRetryAccount, RETRY_ROSTER_ENV } from "../src/retry-plan";
import { readHistory } from "../src/history";
import { renderExplanation } from "../src/explain-core";
import { SESSION_DIRS_ENV } from "../src/session-handover";
import { cleanShimEnv } from "./shim-env";

/**
 * #221 — an account whose organisation has switched off Claude subscription
 * access for Claude Code cannot serve any model, and nothing the pool does
 * will change that. The refusal used to be forwarded as an ordinary error
 * with nothing recorded, so selection chose the same account again on every
 * launch.
 *
 * Evidence basis (no live call was made and no credential was read): the
 * strings of the public Claude CLI build 2.1.333. That build reports the
 * typed kind `oauth_org_not_allowed` with one of several texts, chosen by the
 * kind of login:
 *   - "Your organization has disabled Claude subscription access for Claude
 *     Code · Use an Anthropic API key instead, or ask your admin to enable
 *     access"  (the case this file covers);
 *   - "Claude Code can't use your Claude subscription, usually because a
 *     payment is past due · …"  (Pro and Max plans);
 *   - a Console sign-in that is not a Console account.
 * The kind alone therefore does not say which of them happened, and the
 * terminal `result` record carries no kind at all. Only the organisation's
 * wording is matched; the other two stay on the path they were on.
 *
 * The record shapes are the ones this repo already documents for that writer
 * (#68, #126). They are reconstructed, not captured from a live refusal.
 */

const ROOT = join(__dirname, "..");
const SHIM = join(ROOT, "dist", "shim.js");
const CLI = join(__dirname, "fixtures", "org-disabled-claude.mjs");
const MODEL = "claude-fable-5-1";
const STREAM_ARGS = ["-p", "--output-format", "stream-json", "--model", MODEL];
const SESSION = "5b0e6c1c-2b1f-4e0a-9d57-3a1c5e7f9b21";
const SLUG = "-tmp-ws";
const NOW = 1_784_600_000_000;

const ORG_DISABLED_TEXT =
  "Your organization has disabled Claude subscription access for Claude Code · " +
  "Use an Anthropic API key instead, or ask your admin to enable access";
/** The same refusal with the advice cut off: nothing else in it names auth. */
const ORG_DISABLED_SHORT = "Your organization has disabled Claude subscription access for Claude Code";
const PAST_DUE_TEXT =
  "Claude Code can't use your Claude subscription, usually because a payment is past due · " +
  "Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), " +
  "or use an Anthropic API key instead";

function synthetic(extra: Record<string, unknown>, text: string): string {
  return JSON.stringify({
    type: "assistant",
    message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] },
    is_api_error_message: true,
    session_id: "s1",
    ...extra,
  });
}

/**
 * The terminal record, in the envelope the CLI really uses for a refused
 * login: tests/fixtures/cli-not-logged-in.jsonl (captured from the CLI) shows
 * `subtype: "success"` with `is_error: true` and `terminal_reason: "api_error"`.
 */
function errorResult(extra: Record<string, unknown>, text: string): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: true,
    terminal_reason: "api_error",
    result: text,
    session_id: "s1",
    ...extra,
  });
}

describe("parseAuthFailure: organisation-disabled subscription access (#221)", () => {
  test("the CLI's typed notice is an auth failure and the reason keeps the admin advice", () => {
    const hit = parseAuthFailure(synthetic({ error: "oauth_org_not_allowed" }, ORG_DISABLED_TEXT));
    expect(hit).toEqual({ reason: ORG_DISABLED_TEXT });
    expect(hit!.reason).toContain("ask your admin");
  });

  test("the terminal result, which carries no typed kind, is recognised from the wording", () => {
    expect(parseAuthFailure(errorResult({}, ORG_DISABLED_TEXT))).toEqual({ reason: ORG_DISABLED_TEXT });
    // The other error envelope the CLI uses for a failed turn.
    expect(
      parseAuthFailure(errorResult({ subtype: "error_during_execution", terminal_reason: undefined }, ORG_DISABLED_TEXT)),
    ).toEqual({ reason: ORG_DISABLED_TEXT });
  });

  test("the wording is enough without the advice that follows it", () => {
    // No "API key", no "/login": the pre-filter has to know this wording itself.
    expect(parseAuthFailure(errorResult({}, ORG_DISABLED_SHORT))).toEqual({ reason: ORG_DISABLED_SHORT });
    expect(parseAuthFailure(synthetic({}, ORG_DISABLED_SHORT))).toEqual({ reason: ORG_DISABLED_SHORT });
    expect(
      parseAuthFailure(JSON.stringify({ type: "error", error: { message: ORG_DISABLED_SHORT } })),
    ).toEqual({ reason: ORG_DISABLED_SHORT });
  });

  test("the British spelling and a renamed product still match", () => {
    expect(
      parseAuthFailure(errorResult({}, "Your organisation has disabled subscription access for this app")),
    ).toBeDefined();
  });

  test("a record that only QUOTES the wording is not a failure", () => {
    // A successful result.
    expect(
      parseAuthFailure(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: ORG_DISABLED_TEXT })),
    ).toBeUndefined();
    // Ordinary model output (not the CLI's own flagged notice).
    expect(
      parseAuthFailure(
        JSON.stringify({
          type: "assistant",
          message: { model: MODEL, role: "assistant", content: [{ type: "text", text: ORG_DISABLED_TEXT }] },
        }),
      ),
    ).toBeUndefined();
    // The typed kind on a record the CLI did not flag as its own error notice.
    expect(
      parseAuthFailure(
        JSON.stringify({
          type: "assistant",
          error: "oauth_org_not_allowed",
          message: { model: MODEL, role: "assistant", content: [{ type: "text", text: ORG_DISABLED_TEXT }] },
        }),
      ),
    ).toBeUndefined();
    // A tool result the user's own command printed.
    expect(
      parseAuthFailure(
        JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", content: ORG_DISABLED_TEXT }] },
        }),
      ),
    ).toBeUndefined();
    expect(parseAuthFailure(JSON.stringify({ type: "system", subtype: "init", note: ORG_DISABLED_TEXT }))).toBeUndefined();
    expect(parseAuthFailure(ORG_DISABLED_TEXT)).toBeUndefined(); // not JSON at all
  });

  test("the typed kind alone is not matched: the CLI uses it with other wordings too", () => {
    // The past-due wording, same kind: left exactly where it was (see #126).
    expect(parseAuthFailure(synthetic({ error: "oauth_org_not_allowed" }, PAST_DUE_TEXT))).toBeUndefined();
    expect(parseAuthFailure(errorResult({}, PAST_DUE_TEXT))).toBeUndefined();
    expect(parseAuthFailure(synthetic({ error: "oauth_org_not_allowed" }, "API Error: 403"))).toBeUndefined();
  });

  test("other things an organisation can disable are not this refusal", () => {
    expect(
      parseAuthFailure(errorResult({ api_error_status: 403 }, "API key authentication is disabled for this organization")),
    ).toBeUndefined();
    expect(parseAuthFailure(errorResult({}, "Your organization has disabled web search"))).toBeUndefined();
    expect(parseAuthFailure(errorResult({}, "Subscription access is disabled in this region"))).toBeUndefined();
  });

  test("it is an auth failure and nothing else: not a limit, a billing refusal or a transient", () => {
    for (const line of [
      synthetic({ error: "oauth_org_not_allowed", api_error_status: 403 }, ORG_DISABLED_TEXT),
      errorResult({ api_error_status: 403 }, ORG_DISABLED_TEXT),
      errorResult({}, ORG_DISABLED_TEXT),
    ]) {
      expect(parseAuthFailure(line)).toBeDefined();
      expect(parseModelLimitError(line)).toBeUndefined();
      expect(parseBillingRefusal(line)).toBeUndefined();
      expect(parseTransientApiError(line)).toBeUndefined();
    }
  });

  test("a record the CLI typed as a billing refusal stays a billing refusal, whatever its text", () => {
    const line = synthetic({ error: "billing_error", api_error_status: 400 }, ORG_DISABLED_TEXT);
    expect(parseBillingRefusal(line)).toBeDefined();
    expect(parseAuthFailure(line)).toBeUndefined();
  });
});

function verdictsFor(states: Array<[string, AccountHealthState | undefined]>, nowMs: number): PoolVerdict[] {
  return states.map(([id, state]) => ({ id, verdict: classifyAccountHealth(state, {}, nowMs, MODEL).verdict }));
}

describe("an organisation-disabled account is benched and a healthy sibling is routed to (#221)", () => {
  const disabled = (id: string): AccountHealthState =>
    recordCredentialFailure(
      { accountId: id, windows: {} },
      parseAuthFailure(errorResult({}, ORG_DISABLED_TEXT))!.reason,
      NOW,
    );

  test("parse, record, classify: credential_failed, for every model, with the CLI's own advice", () => {
    const health = classifyAccountHealth(disabled("claw1"), {}, NOW, MODEL);
    expect(health.verdict).toBe("credential_failed");
    expect(health.reason).toContain("ask your admin to enable access");
    expect(classifyAccountHealth(disabled("claw1"), {}, NOW, "claude-opus-5-5").verdict).toBe("credential_failed");
  });

  test("the stated remedy is never to log in again, inside the exclusion or past it", () => {
    const failed = credentialFailureFor(disabled("claw1"), NOW + 60_000)!;
    expect(failed.verdict).toBe("credential_failed");
    expect(failed.reason).toBe(
      `login rejected by the Claude CLI 1m ago: ${ORG_DISABLED_TEXT} — ` +
        "logging in again will not fix this; once access is enabled for the account, " +
        "prove it with `multi-clawd doctor --probe`",
    );
    const unverified = credentialFailureFor(disabled("claw1"), NOW + CREDENTIAL_FAILED_TTL_MS + 60_000)!;
    expect(unverified.verdict).toBe("credential_unverified");
    expect(unverified.reason).toContain("and not proven since — logging in again will not fix this");
    expect(unverified.reason).toContain("`multi-clawd doctor --probe`");
    for (const reason of [failed.reason!, unverified.reason!]) {
      expect(reason).not.toContain("re-authenticate");
      expect(credentialFixHint("claw1", reason)).toBe("");
    }
  });

  test("every other rejected login keeps the advice it had", () => {
    const expired = recordCredentialFailure(
      { accountId: "claw1", windows: {} },
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      NOW,
    );
    const failed = credentialFailureFor(expired, NOW + 60_000)!;
    expect(failed.reason).toContain("— re-authenticate this account");
    expect(credentialFixHint("claw1", failed.reason)).toBe(" Fix with `multi-clawd login claw1`.");
    expect(credentialFixHint("claw1", undefined)).toBe(" Fix with `multi-clawd login claw1`.");
    const unverified = credentialFailureFor(expired, NOW + CREDENTIAL_FAILED_TTL_MS + 60_000)!;
    expect(unverified.reason).toContain("re-authenticate, or prove it with `multi-clawd doctor --probe`");
  });

  test("explain's verdict line does not say re-authenticate for it, and still does for a dead login", () => {
    const expired = recordCredentialFailure(
      { accountId: "claw2", windows: {} },
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      NOW,
    );
    const out = renderExplanation({
      accounts: [{ id: "claw1" }, { id: "claw2" }],
      pool: { id: "clawd", accounts: ["claw1", "claw2"] },
      health: [
        { id: "claw1", verdict: "credential_failed", detail: credentialFailureFor(disabled("claw1"), NOW + 60_000)!.reason },
        { id: "claw2", verdict: "credential_failed", detail: credentialFailureFor(expired, NOW + 60_000)!.reason },
      ],
      nowMs: NOW + 60_000,
    });
    const line = (id: string) => out.split("\n").find((l) => l.includes(`${id}: LOGIN REJECTED`))!;
    expect(line("claw1")).toContain("logging in again will not fix this");
    expect(line("claw1")).toContain("ask your admin to enable access");
    expect(line("claw1")).not.toMatch(/re-authenticate/i);
    expect(line("claw2")).toContain("excluded from the pool until it is re-authenticated");
  });

  test("doctor's credential line uses the same pattern and the same remedy", () => {
    // doctor.mjs carries the pattern as a literal (it may run against an older
    // dist); this keeps the two copies from drifting apart.
    const literal = "/organi[sz]ation has disabled .{0,40}subscription access/i";
    expect(readFileSync(join(ROOT, "src", "shim-core.ts"), "utf8")).toContain(`const ORG_ACCESS_DISABLED_RE = ${literal};`);
    const doctor = readFileSync(join(ROOT, "scripts", "doctor.mjs"), "utf8");
    expect(doctor).toContain(`${literal}.test(recorded.reason)`);
    expect(doctor).toContain("logging in again will not fix this; once access is enabled for the account, prove it with ");
  });

  test("the reason check reads only this refusal", () => {
    expect(isSubscriptionAccessDisabledReason(ORG_DISABLED_TEXT)).toBe(true);
    expect(isSubscriptionAccessDisabledReason(PAST_DUE_TEXT)).toBe(false);
    expect(isSubscriptionAccessDisabledReason("Not logged in · Please run /login")).toBe(false);
    expect(isSubscriptionAccessDisabledReason("")).toBe(false);
    expect(isSubscriptionAccessDisabledReason(undefined)).toBe(false);
  });

  test("the next launch goes to the healthy sibling, in either pool order", () => {
    const healthy: AccountHealthState = { accountId: "claw2", windows: {} };
    expect(pickPoolAccountForLaunch(verdictsFor([["claw1", disabled("claw1")], ["claw2", healthy]], NOW), NOW)).toBe("claw2");
    expect(pickPoolAccountForLaunch(verdictsFor([["claw2", healthy], ["claw1", disabled("claw1")]], NOW), NOW)).toBe("claw2");
    // A standby that has never run is healthy enough to take over.
    expect(pickPoolAccountForLaunch(verdictsFor([["claw1", disabled("claw1")], ["claw3", undefined]], NOW), NOW)).toBe("claw3");
  });

  test("an in-turn hop from another account skips it and takes the healthy sibling", () => {
    const states: Record<string, AccountHealthState | undefined> = {
      "/s/claw1.json": disabled("claw1"),
      "/s/claw3.json": undefined,
    };
    const roster = [
      { id: "claw1", stateFile: "/s/claw1.json", env: {} },
      { id: "claw3", stateFile: "/s/claw3.json", env: {} },
    ];
    const readState = (file: string) => states[file];
    expect(chooseRetryAccount({ roster, readState, modelId: MODEL, nowMs: NOW })?.id).toBe("claw3");
    expect(chooseRetryAccount({ roster: roster.slice(0, 1), readState, modelId: MODEL, nowMs: NOW })).toBeUndefined();
  });
});

// ── end to end, through the built shim, against the stand-in CLI ────────────

interface Box {
  dir: string;
  claw1Dir: string;
  claw2Dir: string;
  claw1State: string;
  claw2State: string;
  doneFile: string;
}

function box(): Box {
  const dir = mkdtempSync(join(tmpdir(), "mc-221-"));
  const claw1Dir = join(dir, "claw1-login");
  const claw2Dir = join(dir, "claw2-login");
  mkdirSync(claw1Dir, { recursive: true });
  mkdirSync(claw2Dir, { recursive: true });
  return {
    dir,
    claw1Dir,
    claw2Dir,
    claw1State: join(dir, "claw1.json"),
    claw2State: join(dir, "claw2.json"),
    doneFile: join(dir, "cli-done"),
  };
}

function envFor(b: Box, account: "claw1" | "claw2", extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const sibling = account === "claw1" ? "claw2" : "claw1";
  return {
    ...cleanShimEnv(),
    MULTI_CLAWD_CLAUDE_BIN: JSON.stringify([process.execPath, CLI]),
    MULTI_CLAWD_ACCOUNT_ID: account,
    MULTI_CLAWD_STATE_FILE: account === "claw1" ? b.claw1State : b.claw2State,
    CLAUDE_CONFIG_DIR: account === "claw1" ? b.claw1Dir : b.claw2Dir,
    [RETRY_ROSTER_ENV]: JSON.stringify([
      {
        id: sibling,
        stateFile: sibling === "claw1" ? b.claw1State : b.claw2State,
        env: { CLAUDE_CONFIG_DIR: sibling === "claw1" ? b.claw1Dir : b.claw2Dir },
      },
    ]),
    [SESSION_DIRS_ENV]: JSON.stringify([b.claw1Dir, b.claw2Dir]),
    MC221_REFUSE_FOR_ACCOUNT: "claw1",
    ...extra,
  };
}

function runShim(env: NodeJS.ProcessEnv, args: string[] = STREAM_ARGS) {
  return spawnSync(process.execPath, [SHIM, ...args], { input: "the prompt\n", encoding: "utf8", env });
}

/** The stand-in CLI run DIRECTLY with the same environment: what the host must receive, byte for byte. */
function directStdout(env: NodeJS.ProcessEnv, args: string[] = STREAM_ARGS): string {
  return spawnSync(process.execPath, [CLI, ...args], { input: "the prompt\n", encoding: "utf8", env }).stdout;
}

function readState(file: string): AccountHealthState {
  return JSON.parse(readFileSync(file, "utf8")) as AccountHealthState;
}

function stateOrNothing(file: string): AccountHealthState | undefined {
  return existsSync(file) ? readState(file) : undefined;
}

function records(stdout: string) {
  return stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

beforeAll(() => {
  expect(existsSync(SHIM)).toBe(true);
});

describe("the shim, on an organisation-disabled account (#221)", () => {
  test("the refusal is recorded as a credential failure and the stream reaches the host untouched", () => {
    const b = box();
    const env = envFor(b, "claw1");
    const res = runShim(env);

    expect(res.stdout).toBe(directStdout(env));
    expect(res.stdout).toContain("has disabled Claude subscription access");
    expect(res.status).toBe(1); // the CLI's own exit code
    expect(res.stderr).toContain("auth failure recorded for claw1");

    const state = readState(b.claw1State);
    expect(state.credential).toMatchObject({ status: "failed", reason: ORG_DISABLED_TEXT });
    // An account fault on the credential dimension only: not billing, not quota.
    expect(state.billing).toBeUndefined();
    expect(Object.keys(state.windows)).toEqual([]);
    expect(classifyAccountHealth(state, {}, Date.now(), MODEL).verdict).toBe("credential_failed");
  });

  test("nothing is retried in-turn and the sibling's records are not touched", () => {
    const b = box();
    const res = runShim(envFor(b, "claw1"));
    expect(res.stderr).not.toContain("retrying this turn");
    expect(records(res.stdout).some((r) => r.served_by !== undefined)).toBe(false);
    expect(existsSync(b.claw2State)).toBe(false);
    const history = readHistory(join(b.dir, "history.jsonl"));
    expect(history.filter((e) => e.kind === "retry" || e.kind === "rotation")).toEqual([]);
  });

  test("the refused CLI process is left to finish on its own", () => {
    const b = box();
    const res = runShim(envFor(b, "claw1", { MC221_LINGER_MS: "400", MC221_DONE_FILE: b.doneFile }));
    // Written by the CLI after the refusal and a pause: the shim recorded the
    // failure without ending the process early.
    expect(readFileSync(b.doneFile, "utf8")).toBe("done claw1\n");
    expect(res.status).toBe(1);
    expect(res.signal).toBeNull();
    expect(readState(b.claw1State).credential?.status).toBe("failed");
  });

  test("a resumed conversation stays where it was: nothing removed, nothing copied to the sibling", () => {
    const b = box();
    const history =
      [JSON.stringify({ type: "user", text: "first question" }), JSON.stringify({ type: "assistant", text: "first answer" })].join("\n") + "\n";
    mkdirSync(join(b.claw1Dir, "projects", SLUG), { recursive: true });
    const transcript = join(b.claw1Dir, "projects", SLUG, `${SESSION}.jsonl`);
    writeFileSync(transcript, history);
    const args = [...STREAM_ARGS, "--resume", SESSION];
    const res = runShim(envFor(b, "claw1"), args);

    expect(res.status).toBe(1);
    expect(readState(b.claw1State).credential?.status).toBe("failed");
    // Everything that was there is still there, in order. The one line after
    // it is the CLI's own append of the incoming message, not the shim's.
    const after = readFileSync(transcript, "utf8");
    expect(after.startsWith(history)).toBe(true);
    expect(after.slice(history.length)).toBe(JSON.stringify({ type: "user", by: "claw1" }) + "\n");
    expect(existsSync(join(b.claw2Dir, "projects"))).toBe(false);
  });

  test("the next launch is routed to the healthy sibling, which serves it; the refusal stays on record", () => {
    const b = box();
    runShim(envFor(b, "claw1"));

    const now = Date.now();
    const pool = verdictsFor([["claw1", stateOrNothing(b.claw1State)], ["claw2", stateOrNothing(b.claw2State)]], now);
    expect(pool).toEqual([
      { id: "claw1", verdict: "credential_failed" },
      { id: "claw2", verdict: "no_data" },
    ]);
    expect(pickPoolAccountForLaunch(pool, now)).toBe("claw2");

    const env = envFor(b, "claw2");
    const res = runShim(env);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe(directStdout(env));
    const result = records(res.stdout).find((r) => r.type === "result");
    expect(result).toMatchObject({ is_error: false, served_by: "claw2", result: "the prompt", config_dir: b.claw2Dir });
    expect(res.stderr).not.toContain("auth failure recorded");
    // The sibling's success says nothing about the disabled account.
    expect(stateOrNothing(b.claw2State)?.credential?.status).not.toBe("failed");
    expect(readState(b.claw1State).credential).toMatchObject({ status: "failed", reason: ORG_DISABLED_TEXT });
  });

  test("a healthy turn that only quotes the message records nothing", () => {
    const b = box();
    const env = envFor(b, "claw2", { MC221_QUOTE: "1" });
    const res = runShim(env);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe(directStdout(env));
    expect(res.stdout).toContain("has disabled Claude subscription access");
    expect(res.stderr).not.toContain("auth failure recorded");
    expect(stateOrNothing(b.claw2State)?.credential).toBeUndefined();
    expect(existsSync(b.claw1State)).toBe(false);
  });

  test("a quoting success still counts as a success: an earlier failure on that account is cleared", () => {
    const b = box();
    writeFileSync(
      b.claw2State,
      JSON.stringify(recordCredentialFailure({ accountId: "claw2", windows: {} }, ORG_DISABLED_TEXT, Date.now() - 60_000)),
    );
    const res = runShim(envFor(b, "claw2", { MC221_QUOTE: "1" }));
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("auth recovered for claw2");
    expect(readState(b.claw2State).credential?.status).toBe("ok");
  });

  test("the past-due wording under the same typed kind passes through as before: nothing recorded", () => {
    const b = box();
    const env = envFor(b, "claw1", { MC221_TEXT: PAST_DUE_TEXT });
    const res = runShim(env);
    expect(res.stdout).toBe(directStdout(env));
    expect(res.stdout).toContain('"error":"oauth_org_not_allowed"');
    expect(res.status).toBe(1);
    expect(res.stderr).not.toContain("recorded");
    expect(res.stderr).not.toContain("retrying this turn");
    const state = stateOrNothing(b.claw1State);
    expect(state?.credential).toBeUndefined();
    expect(state?.billing).toBeUndefined();
  });
});
