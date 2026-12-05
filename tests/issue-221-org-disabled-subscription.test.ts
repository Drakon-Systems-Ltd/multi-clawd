import { beforeAll, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isOrgAccessDenial,
  isSubscriptionAccessDisabledReason,
  mergeHealthStates,
  parseAuthFailure,
  parseBillingRefusal,
  parseModelLimitError,
  parseStoredState,
  parseTransientApiError,
  recordCredentialFailure,
  type AccountHealthState,
} from "../src/shim-core";
import {
  CREDENTIAL_FAILED_TTL_MS,
  classifyAccountHealth,
  credentialFailureFor,
  orgAccessDeniedMembers,
} from "../src/health";
import { createDirectOrderController } from "../src/direct-sync";
import { gatherDirectStatus } from "../src/direct-report";
import {
  chooseRetryAccount,
  orgDeniedPoolMembers,
  parsePoolStateFiles,
  POOL_STATE_FILES_ENV,
  RETRY_ROSTER_ENV,
} from "../src/retry-plan";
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
 * The refusal can be an administrator's decision, so the pool does not work
 * around it either: it stops and tells the operator, and it stays stopped
 * until a turn on that account succeeds. It never moves to a sibling for it.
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
    expect(hit).toEqual({ reason: ORG_DISABLED_TEXT, cause: "org_access_disabled" });
    expect(hit!.reason).toContain("ask your admin");
  });

  test("the terminal result, which carries no typed kind, is recognised from the wording", () => {
    expect(parseAuthFailure(errorResult({}, ORG_DISABLED_TEXT))).toEqual({ reason: ORG_DISABLED_TEXT, cause: "org_access_disabled" });
    // The other error envelope the CLI uses for a failed turn.
    expect(
      parseAuthFailure(errorResult({ subtype: "error_during_execution", terminal_reason: undefined }, ORG_DISABLED_TEXT)),
    ).toEqual({ reason: ORG_DISABLED_TEXT, cause: "org_access_disabled" });
  });

  test("the wording is enough without the advice that follows it", () => {
    // No "API key", no "/login": the pre-filter has to know this wording itself.
    expect(parseAuthFailure(errorResult({}, ORG_DISABLED_SHORT))).toEqual({ reason: ORG_DISABLED_SHORT, cause: "org_access_disabled" });
    expect(parseAuthFailure(synthetic({}, ORG_DISABLED_SHORT))).toEqual({ reason: ORG_DISABLED_SHORT, cause: "org_access_disabled" });
    expect(
      parseAuthFailure(JSON.stringify({ type: "error", error: { message: ORG_DISABLED_SHORT } })),
    ).toEqual({ reason: ORG_DISABLED_SHORT, cause: "org_access_disabled" });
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

describe("an organisation-denied account holds the pool; it is not benched and routed around (#221)", () => {
  const parsed = parseAuthFailure(errorResult({}, ORG_DISABLED_TEXT))!;
  const disabled = (id: string, at = NOW): AccountHealthState =>
    recordCredentialFailure({ accountId: id, windows: {} }, parsed.reason, at, parsed.cause);
  const expired = (id: string): AccountHealthState =>
    recordCredentialFailure(
      { accountId: id, windows: {} },
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      NOW,
    );

  test("the parser names the cause, from the notice and from the result, and only for this wording", () => {
    expect(parsed.cause).toBe("org_access_disabled");
    expect(parseAuthFailure(synthetic({ error: "oauth_org_not_allowed" }, ORG_DISABLED_TEXT))?.cause).toBe("org_access_disabled");
    expect(parseAuthFailure(errorResult({}, "Not logged in · Please run /login"))).toEqual({
      reason: "Not logged in · Please run /login",
    });
  });

  test("the cause is stored beside the reason and survives the state file round-trip", () => {
    const state = disabled("claw1");
    expect(state.credential).toEqual({ status: "failed", reason: ORG_DISABLED_TEXT, cause: "org_access_disabled", seenAt: NOW });
    expect(parseStoredState(JSON.stringify(state))?.credential).toEqual(state.credential);
    // An unknown cause, or a cause on an "ok" record, is dropped on read.
    const odd = (credential: Record<string, unknown>) =>
      parseStoredState(JSON.stringify({ accountId: "claw1", windows: {}, credential }))?.credential;
    expect(odd({ status: "failed", reason: "x", cause: "something_else", seenAt: NOW })).toEqual({ status: "failed", reason: "x", seenAt: NOW });
    expect(odd({ status: "ok", cause: "org_access_disabled", seenAt: NOW })).toEqual({ status: "ok", reason: undefined, seenAt: NOW });
    // Every other failure is stored exactly as before: no cause key at all.
    expect(Object.keys(expired("claw1").credential!).sort()).toEqual(["reason", "seenAt", "status"]);
  });

  test("the cause is decided on the full text, so wording past the stored excerpt is not lost", () => {
    const long = `${"Request refused by policy gateway. ".repeat(8)}${ORG_DISABLED_TEXT}`;
    const hit = parseAuthFailure(errorResult({}, long))!;
    expect(hit.reason).toHaveLength(200);
    expect(isSubscriptionAccessDisabledReason(hit.reason)).toBe(false);
    expect(hit.cause).toBe("org_access_disabled");
    const state = recordCredentialFailure({ accountId: "claw1", windows: {} }, hit.reason, NOW, hit.cause);
    const health = classifyAccountHealth(parseStoredState(JSON.stringify(state)), {}, NOW + 3600_000, MODEL);
    expect(health).toMatchObject({ verdict: "credential_failed", orgAccessDenied: true });
  });

  test("classify: credential_failed with the hold flag, for every model, with the admin remedy", () => {
    const health = classifyAccountHealth(disabled("claw1"), {}, NOW + 60_000, MODEL);
    expect(health.verdict).toBe("credential_failed");
    expect(health.orgAccessDenied).toBe(true);
    expect(health.reason).toBe(
      "the Claude CLI reported 1m ago that this account's organization has disabled Claude subscription access " +
        `for Claude Code: ${ORG_DISABLED_TEXT} — ask the organization's admin to enable access, then prove it with ` +
        "`multi-clawd doctor --probe`; logging in again does not lift this",
    );
    expect(health.reason).not.toContain("re-authenticate");
    expect(classifyAccountHealth(disabled("claw1"), {}, NOW, "claude-opus-5-5").orgAccessDenied).toBe(true);
  });

  test("it never expires and never becomes a re-test: same verdict at 14m, 16m, a week and a year", () => {
    for (const age of [14 * 60_000, CREDENTIAL_FAILED_TTL_MS + 60_000, 7 * 86_400_000, 365 * 86_400_000]) {
      const health = credentialFailureFor(disabled("claw1"), NOW + age)!;
      expect(health.verdict, `age ${age}`).toBe("credential_failed");
      expect(health.orgAccessDenied).toBe(true);
      // No time at which it ends, so nothing downstream can count it down.
      expect(health.resumeAt).toBeUndefined();
      expect(health.reason).not.toContain("not proven since");
    }
    // The state file's retention pruning keeps it too.
    const old = disabled("claw1");
    expect(mergeHealthStates(old, { accountId: "claw1", windows: {} }, NOW + 365 * 86_400_000, 86_400_000).credential).toEqual(
      old.credential,
    );
  });

  test("only an observed success ends it: a later failure keeps the cause, an ok record clears it", () => {
    const later = mergeHealthStates(
      disabled("claw1"),
      recordCredentialFailure({ accountId: "claw1", windows: {} }, "Not logged in · Please run /login", NOW + 60_000),
    );
    expect(later.credential).toEqual({
      status: "failed",
      reason: "Not logged in · Please run /login",
      cause: "org_access_disabled",
      causeSeenAt: NOW,
      seenAt: NOW + 60_000,
    });
    expect(parseStoredState(JSON.stringify(later))?.credential).toEqual(later.credential);
    const health = classifyAccountHealth(later, {}, NOW + 120_000, MODEL);
    expect(health).toMatchObject({ verdict: "credential_failed", orgAccessDenied: true, observedAt: NOW });
    // The denial keeps its own time; the later failure is named after it.
    expect(health.reason).toContain("reported 2m ago that this account's organization has disabled");
    expect(health.reason).toContain("Its login was also rejected 1m ago: Not logged in · Please run /login");
    expect(health.reason).toContain("it may need `multi-clawd login` before the probe can succeed");
    const ok: AccountHealthState = { accountId: "claw1", windows: {}, credential: { status: "ok", seenAt: NOW + 60_000 } };
    const lifted = mergeHealthStates(disabled("claw1"), ok);
    expect(lifted.credential).toEqual({ status: "ok", seenAt: NOW + 60_000 });
    expect(classifyAccountHealth(lifted, {}, NOW + 120_000, MODEL).verdict).not.toBe("credential_failed");
    // After a clear, a new ordinary failure is ordinary again.
    const afterClear = recordCredentialFailure(ok, "Not logged in · Please run /login", NOW + 180_000);
    expect(afterClear.credential?.cause).toBeUndefined();
    expect(classifyAccountHealth(afterClear, {}, NOW + 181_000, MODEL).orgAccessDenied).toBeUndefined();
  });

  test("the pool hold names every denied member, in pool order, and nothing else", () => {
    const row = (id: string, state: AccountHealthState | undefined) => ({ id, health: classifyAccountHealth(state, {}, NOW, MODEL) });
    const healthy: AccountHealthState = { accountId: "claw2", windows: {} };
    expect(orgAccessDeniedMembers([row("claw1", disabled("claw1")), row("claw2", healthy)]).map((m) => m.id)).toEqual(["claw1"]);
    expect(orgAccessDeniedMembers([row("claw2", healthy), row("claw3", undefined), row("claw1", disabled("claw1"))]).map((m) => m.id)).toEqual(["claw1"]);
    expect(orgAccessDeniedMembers([row("claw1", expired("claw1")), row("claw2", healthy)])).toEqual([]);
    expect(orgAccessDeniedMembers([row("claw1", undefined), row("claw2", healthy)])).toEqual([]);
  });

  test("every other rejected login keeps the verdicts and advice it had", () => {
    const failed = credentialFailureFor(expired("claw1"), NOW + 60_000)!;
    expect(failed.verdict).toBe("credential_failed");
    expect(failed.orgAccessDenied).toBeUndefined();
    expect(failed.resumeAt).toBe(NOW + CREDENTIAL_FAILED_TTL_MS);
    expect(failed.reason).toContain("— re-authenticate this account");
    const unverified = credentialFailureFor(expired("claw1"), NOW + CREDENTIAL_FAILED_TTL_MS + 60_000)!;
    expect(unverified.verdict).toBe("credential_unverified");
    expect(unverified.reason).toContain("re-authenticate, or prove it with `multi-clawd doctor --probe`");
  });

  test("explain says the pool is stopped and picks no account; a dead login reads as it did", () => {
    const denied = classifyAccountHealth(disabled("claw1"), {}, NOW + 60_000, MODEL);
    const out = renderExplanation({
      accounts: [{ id: "claw1" }, { id: "claw2" }],
      pool: { id: "clawd", accounts: ["claw1", "claw2"] },
      health: [
        { id: "claw1", verdict: denied.verdict, detail: denied.reason, orgAccessDenied: denied.orgAccessDenied },
        { id: "claw2", verdict: "ok" },
      ],
      nowMs: NOW + 60_000,
    });
    const claw1 = out.split("\n").find((l) => l.includes("claw1: ACCESS DISABLED"))!;
    expect(claw1).toContain("ACCESS DISABLED BY ITS ORGANIZATION — the pool is stopped until this is resolved");
    expect(claw1).toContain("multi-clawd doctor --probe");
    expect(claw1).not.toMatch(/re-authenticate/i);
    expect(out).toContain("POOL STOPPED: no launch and no rotation while claw1 is refused by its organization");
    expect(out).not.toMatch(/picked claw2/);

    const dead = renderExplanation({
      accounts: [{ id: "claw1" }, { id: "claw2" }],
      pool: { id: "clawd", accounts: ["claw1", "claw2"] },
      health: [
        { id: "claw1", verdict: "credential_failed", detail: credentialFailureFor(expired("claw1"), NOW + 60_000)!.reason },
        { id: "claw2", verdict: "ok" },
      ],
      nowMs: NOW + 60_000,
    });
    expect(dead).toContain("claw1: LOGIN REJECTED — excluded from the pool until it is re-authenticated");
    expect(dead).toContain("picked claw2");
    expect(dead).not.toContain("POOL STOPPED");
  });

  test("doctor's credential line reads the stored cause, keeps the same pattern, and says the pool is stopped", () => {
    // doctor.mjs carries the pattern as a literal (it may run against an older
    // dist); this keeps the two copies from drifting apart.
    const literal = "/organi[sz]ation has disabled .{0,40}subscription access/i";
    expect(readFileSync(join(ROOT, "src", "shim-core.ts"), "utf8")).toContain(`const ORG_ACCESS_DISABLED_RE = ${literal};`);
    const doctor = readFileSync(join(ROOT, "scripts", "doctor.mjs"), "utf8");
    expect(doctor).toContain(`${literal}.test(recorded.reason)`);
    expect(doctor).toContain('recorded.cause === "org_access_disabled"');
    expect(doctor).toContain("member of is stopped and does not route to another account on its own");
    expect(doctor).toContain("(logging in again does not ");
  });

  test("the wording check and the record check read only this refusal", () => {
    expect(isSubscriptionAccessDisabledReason(ORG_DISABLED_TEXT)).toBe(true);
    expect(isSubscriptionAccessDisabledReason(PAST_DUE_TEXT)).toBe(false);
    expect(isSubscriptionAccessDisabledReason("Not logged in · Please run /login")).toBe(false);
    expect(isSubscriptionAccessDisabledReason("")).toBe(false);
    expect(isSubscriptionAccessDisabledReason(undefined)).toBe(false);
    expect(isOrgAccessDenial(undefined)).toBe(false);
    expect(isOrgAccessDenial({ status: "ok", reason: ORG_DISABLED_TEXT, seenAt: NOW })).toBe(false);
    expect(isOrgAccessDenial({ status: "failed", reason: PAST_DUE_TEXT, seenAt: NOW })).toBe(false);
    expect(isOrgAccessDenial({ status: "failed", reason: "anything", cause: "org_access_disabled", seenAt: NOW })).toBe(true);
    expect(isOrgAccessDenial({ status: "failed", reason: ORG_DISABLED_TEXT, seenAt: NOW })).toBe(true);
  });

  test("a turn already in flight is not hopped to a sibling while a roster member is denied", () => {
    const states: Record<string, AccountHealthState | undefined> = {
      "/s/claw1.json": disabled("claw1", NOW - 30 * 86_400_000),
      "/s/claw3.json": undefined,
      "/s/claw4.json": expired("claw4"),
    };
    const entry = (id: string) => ({ id, stateFile: `/s/${id}.json`, env: {} });
    const readState = (file: string) => states[file];
    const pick = (ids: string[]) => chooseRetryAccount({ roster: ids.map(entry), readState, modelId: MODEL, nowMs: NOW })?.id;
    // Never onto the denied account, and not past it to a healthy one
    // either, whichever comes first in the roster.
    expect(pick(["claw1", "claw3"])).toBeUndefined();
    expect(pick(["claw3", "claw1"])).toBeUndefined();
    expect(pick(["claw1"])).toBeUndefined();
    // Without a denied member the hop is what it always was: the healthy
    // sibling, past an ordinary dead login.
    expect(pick(["claw3"])).toBe("claw3");
    expect(pick(["claw4", "claw3"])).toBe("claw3");
  });

  test("the hold is read from every pool member's state file, not only from the retry roster", () => {
    const states: Record<string, AccountHealthState | undefined> = {
      "/s/claw1.json": undefined,
      "/s/claw2.json": disabled("claw2"),
      "/s/claw3.json": expired("claw3"),
    };
    const readState = (file: string) => states[file];
    const files = parsePoolStateFiles(JSON.stringify(Object.keys(states)));
    expect(files).toEqual(["/s/claw1.json", "/s/claw2.json", "/s/claw3.json"]);
    expect(orgDeniedPoolMembers(files, readState, NOW + 30 * 86_400_000)).toEqual(["claw2"]);
    states["/s/claw2.json"] = { accountId: "claw2", windows: {}, credential: { status: "ok", seenAt: NOW + 1 } };
    expect(orgDeniedPoolMembers(files, readState, NOW + 30 * 86_400_000)).toEqual([]);
    // Absent or malformed input is no list, never a throw.
    expect(parsePoolStateFiles(undefined)).toEqual([]);
    expect(parsePoolStateFiles("not json")).toEqual([]);
    expect(parsePoolStateFiles(JSON.stringify({ a: 1 }))).toEqual([]);
    expect(parsePoolStateFiles(JSON.stringify(["/s/a.json", 7, ""]))).toEqual(["/s/a.json"]);
  });

  test("the direct-route report plans no order while a member is denied, so no command can write one", async () => {
    // A placeholder reference shape only; nothing resolves it.
    const DIRECT_REF = { source: "exec", provider: "vault", id: "op://Vault/Item/field" };
    const stored = ["anthropic:claw1", "anthropic:claw2"];
    const run = async (args: string[]) => {
      if (args[2] === "list") {
        return { code: 0, stderr: "", stdout: JSON.stringify({ profiles: stored.map((id) => ({ id, provider: "anthropic" })) }) };
      }
      if (args[3] === "get") return { code: 0, stderr: "", stdout: JSON.stringify({ order: stored }) };
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    const gather = (health: Record<string, AccountHealthState | undefined>) =>
      gatherDirectStatus({
        accounts: [
          { id: "claw1", oauthTokenRef: DIRECT_REF, direct: true },
          { id: "claw2", oauthTokenRef: DIRECT_REF, direct: true },
        ],
        poolAccounts: ["claw1", "claw2"],
        agentId: "main",
        runner: run,
        readHealth: (id) => health[id],
        healthOptions: {},
        nowMs: NOW + 60_000,
        skipCooldowns: true,
      });
    const held = await gather({ claw1: disabled("claw1") });
    expect(held?.heldBy).toEqual(["claw1"]);
    expect(held?.pendingOrder).toBeUndefined();
    // The same pool with an ordinary dead login does plan the sibling first.
    const ordinary = await gather({ claw1: expired("claw1") });
    expect(ordinary?.heldBy).toEqual([]);
    expect(ordinary?.pendingOrder).toEqual(["anthropic:claw2", "anthropic:claw1"]);
  });

  test("the direct route writes no order and no sticky entry while a member is denied, and resumes after", async () => {
    const health: Record<string, AccountHealthState | undefined> = { claw1: disabled("claw1"), claw2: undefined };
    const calls: string[][] = [];
    const stickyWrites: unknown[] = [];
    const logs: string[] = [];
    let order: string[] | null = null;
    const controller = createDirectOrderController({
      members: [
        { accountId: "claw1", profileId: "anthropic:claw1", source: { kind: "existing" } },
        { accountId: "claw2", profileId: "anthropic:claw2", source: { kind: "existing" } },
      ],
      agents: ["main"],
      runner: async (args) => {
        calls.push(args);
        if (args[2] === "list") {
          return { code: 0, stderr: "", stdout: JSON.stringify({ profiles: [{ id: "anthropic:claw1", provider: "anthropic" }, { id: "anthropic:claw2", provider: "anthropic" }] }) };
        }
        if (args[3] === "get") return { code: 0, stderr: "", stdout: JSON.stringify({ order }) };
        if (args[3] === "set") {
          order = args.slice(8);
          return { code: 0, stderr: "", stdout: "" };
        }
        return { code: 1, stderr: "", stdout: "" };
      },
      readHealth: (id) => health[id],
      healthOptions: {},
      configOrder: () => undefined,
      readSticky: () => undefined,
      writeSticky: (e) => {
        stickyWrites.push(e);
      },
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
      now: () => NOW + 60_000,
    });

    for (let i = 0; i < 3; i++) {
      expect(await controller.tick()).toEqual({ managedOrder: [], agents: [] });
    }
    // The OpenClaw CLI was never run: nothing read, nothing written.
    expect(calls).toEqual([]);
    expect(stickyWrites).toEqual([]);
    // Said once, not once per tick.
    expect(logs.filter((l) => l.includes("anthropic order left unchanged"))).toHaveLength(1);
    expect(logs[0]).toContain("claw1 is refused by its organization");

    // Lifted: the loop does its normal work again.
    health.claw1 = { accountId: "claw1", windows: {}, credential: { status: "ok", seenAt: NOW + 120_000 } };
    const report = await controller.tick();
    expect(report.managedOrder).toEqual(["anthropic:claw1", "anthropic:claw2"]);
    expect(calls.length).toBeGreaterThan(0);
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
    [POOL_STATE_FILES_ENV]: JSON.stringify([b.claw1State, b.claw2State]),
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
    expect(state.credential).toMatchObject({ status: "failed", reason: ORG_DISABLED_TEXT, cause: "org_access_disabled" });
    // An account fault on the credential dimension only: not billing, not quota.
    expect(state.billing).toBeUndefined();
    expect(Object.keys(state.windows)).toEqual([]);
    expect(classifyAccountHealth(state, {}, Date.now(), MODEL)).toMatchObject({
      verdict: "credential_failed",
      orgAccessDenied: true,
    });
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

  test("after the refusal the pool is held: the record on disk marks the member, at once and a month later", () => {
    const b = box();
    runShim(envFor(b, "claw1"));

    const rows = (now: number) =>
      ([["claw1", b.claw1State], ["claw2", b.claw2State]] as const).map(([id, file]) => ({
        id,
        health: classifyAccountHealth(stateOrNothing(file), {}, now, MODEL),
      }));
    for (const now of [Date.now(), Date.now() + 30 * 86_400_000]) {
      expect(orgAccessDeniedMembers(rows(now)).map((m) => m.id)).toEqual(["claw1"]);
      expect(rows(now)[1].health.verdict).toBe("no_data");
    }
    // Nothing was launched on, or written for, the sibling.
    expect(existsSync(b.claw2State)).toBe(false);
  });

  test("a turn the operator runs on another account says nothing about the denied one", () => {
    const b = box();
    runShim(envFor(b, "claw1"));
    const env = envFor(b, "claw2");
    const res = runShim(env);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe(directStdout(env));
    expect(res.stderr).not.toContain("auth failure recorded");
    expect(res.stderr).not.toContain("auth recovered");
    expect(stateOrNothing(b.claw2State)?.credential?.status).not.toBe("failed");
    expect(readState(b.claw1State).credential).toMatchObject({
      status: "failed",
      reason: ORG_DISABLED_TEXT,
      cause: "org_access_disabled",
    });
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

  test("a real successful turn on the account, started after the denial, lifts it", () => {
    const b = box();
    writeFileSync(
      b.claw2State,
      JSON.stringify(
        recordCredentialFailure({ accountId: "claw2", windows: {} }, ORG_DISABLED_TEXT, Date.now() - 60_000, "org_access_disabled"),
      ),
    );
    const res = runShim(envFor(b, "claw2", { MC221_QUOTE: "1" }));
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("auth recovered for claw2");
    expect(readState(b.claw2State).credential).toEqual({ status: "ok", seenAt: expect.any(Number) });
  });

  test("a turn that was already running when the denial was recorded does not lift it", () => {
    const b = box();
    // Stamped after this shim starts: the record is newer than the launch.
    const seenAt = Date.now() + 3600_000;
    writeFileSync(
      b.claw2State,
      JSON.stringify(recordCredentialFailure({ accountId: "claw2", windows: {} }, ORG_DISABLED_TEXT, seenAt, "org_access_disabled")),
    );
    const res = runShim(envFor(b, "claw2"));
    expect(res.status).toBe(0);
    expect(res.stderr).not.toContain("auth recovered");
    expect(readState(b.claw2State).credential).toMatchObject({ status: "failed", cause: "org_access_disabled", seenAt });
  });

  test("an ordinary dead login is still cleared by any clean exit, as before", () => {
    const b = box();
    writeFileSync(
      b.claw2State,
      JSON.stringify(recordCredentialFailure({ accountId: "claw2", windows: {} }, "Not logged in · Please run /login", Date.now() - 60_000)),
    );
    const res = runShim(envFor(b, "claw2"));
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

// ── #225: the in-turn hop is refused while the pool is held ─────────────────
//
// The turn is launched on a healthy account (claw2) whose retry roster leaves
// out the denied member (claw1) and names one other sibling (claw3). claw2
// meets a spent window, which is the one path that reaches `attemptRetry`
// (src/shim.ts), so the hold at its top is what decides whether the turn hops
// to claw3. The pool state files list all three. The test above that drives an
// auth refusal never reaches `attemptRetry`, so it cannot show this.

function hopBox() {
  const dir = mkdtempSync(join(tmpdir(), "mc-225-"));
  const dirs = { claw1: join(dir, "claw1-login"), claw2: join(dir, "claw2-login"), claw3: join(dir, "claw3-login") };
  const states = { claw1: join(dir, "claw1.json"), claw2: join(dir, "claw2.json"), claw3: join(dir, "claw3.json") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...cleanShimEnv(),
    MULTI_CLAWD_CLAUDE_BIN: JSON.stringify([process.execPath, CLI]),
    MULTI_CLAWD_ACCOUNT_ID: "claw2",
    MULTI_CLAWD_STATE_FILE: states.claw2,
    CLAUDE_CONFIG_DIR: dirs.claw2,
    [RETRY_ROSTER_ENV]: JSON.stringify([{ id: "claw3", stateFile: states.claw3, env: { CLAUDE_CONFIG_DIR: dirs.claw3 } }]),
    [POOL_STATE_FILES_ENV]: JSON.stringify([states.claw1, states.claw2, states.claw3]),
    MC221_LIMIT_FOR_ACCOUNT: "claw2",
  };
  return { dir, dirs, states, env };
}

describe("the shim's in-turn hold on a spent window (#225)", () => {
  test("positive control: with no denial in the pool, the same turn hops to the sibling", () => {
    const h = hopBox();
    const res = runShim(h.env);
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("retrying this turn on claw3");
    expect(records(res.stdout).find((r) => r.type === "result")?.served_by).toBe("claw3");
    expect(readHistory(join(h.dir, "history.jsonl")).some((e) => e.kind === "retry")).toBe(true);
  });

  test("with a member's organisation denial on record, the hop is refused and the limit passes through", () => {
    const h = hopBox();
    writeFileSync(
      h.states.claw1,
      JSON.stringify(recordCredentialFailure({ accountId: "claw1", windows: {} }, ORG_DISABLED_TEXT, Date.now() - 60_000, "org_access_disabled")),
    );
    const res = runShim(h.env);

    expect(res.stderr).toContain("the pool is stopped");
    expect(res.stderr).toContain("claw1");
    expect(res.stderr).not.toContain("retrying this turn");
    // The host sees the refusal the launched account met, and its exit code.
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("reached your Fable 5 limit");
    expect(records(res.stdout).some((r) => r.served_by !== undefined)).toBe(false);
    // Nothing was launched on the sibling and no hop or rotation was recorded.
    expect(existsSync(h.states.claw3)).toBe(false);
    expect(existsSync(join(h.dirs.claw3, "projects"))).toBe(false);
    expect(readHistory(join(h.dir, "history.jsonl")).filter((e) => e.kind === "retry" || e.kind === "rotation")).toEqual([]);
    // The denial itself is untouched.
    expect(readState(h.states.claw1).credential).toMatchObject({ status: "failed", cause: "org_access_disabled" });
  });
});
