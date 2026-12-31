/**
 * An organisation that has disabled Claude subscription access refuses every
 * turn on the account, but no recorded state said so: the account kept a clean
 * record and every later launch chose it again (#221).
 *
 * The CLI has worded this refusal three ways, so there is a fixture for each:
 * cli-org-access-disabled.jsonl (before 2.1.352), and from 2.1.352
 * cli-subscription-refused.jsonl (an organisation's plan) and
 * cli-subscription-refused-personal.jsonl (a personal plan). All are CONSTRUCTED,
 * not captured: the envelope of cli-not-logged-in.jsonl (a real capture) carrying
 * the text the public CLI uses, and the typed kind its docs give for this refusal.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { classifyAccountHealth, pickPoolAccountForLaunch } from "../src/health";
import { parseAuthFailure, type AccountHealthState } from "../src/shim-core";

const SHIM = join(__dirname, "..", "dist", "shim.js");
/** Mirrors the cap on a persisted reason. */
const REASON_MAX = 200;
const REFUSAL =
  "Your organization has disabled Claude subscription access for Claude Code · " +
  "Use an Anthropic API key instead, or ask your admin to enable access";
const PERSONAL =
  "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due";
const QUOTED =
  "Claude Code can't use your Claude subscription — that was the text being processed when the server crashed.";
const WORDINGS = [
  ["before 2.1.352", "cli-org-access-disabled.jsonl", REFUSAL],
  [
    "2.1.352 on",
    "cli-subscription-refused.jsonl",
    "Claude Code can't use your Claude subscription, usually because your organization's payment is past due, " +
      "its plan has ended, or you don't have a seat that includes Claude Code · Ask an owner",
  ],
  ["2.1.352 on, personal plan", "cli-subscription-refused-personal.jsonl", PERSONAL],
] as const;
const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");

const errorResult = (result: string, extra: object = {}) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: true, result, ...extra });

/** Run the built shim over a stand-in CLI that prints `stdout` and exits. */
function runShim(stdout: string, exitCode: number) {
  const dir = mkdtempSync(join(tmpdir(), "mc-221-"));
  const stateFile = join(dir, "claw1.json");
  const cli = `process.stdout.write(process.env.REPLAY, () => process.exit(${exitCode}))`;
  const res = spawnSync(
    process.execPath,
    [SHIM, "-p", "--output-format", "stream-json", "--model", "claude-fable-5"],
    {
      input: "the prompt\n",
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        REPLAY: stdout,
        MULTI_CLAWD_CLAUDE_BIN: JSON.stringify([process.execPath, "-e", cli, "--"]),
        MULTI_CLAWD_STATE_FILE: stateFile,
        MULTI_CLAWD_ACCOUNT_ID: "claw1",
      },
    },
  );
  return { res, state: () => JSON.parse(readFileSync(stateFile, "utf8")) as AccountHealthState };
}

describe.each(WORDINGS)("refused subscription access is a credential failure (#221), CLI %s", (_cli, file, text) => {
  test("every record of the refusal is recognised, with the CLI's text as the reason", () => {
    const lines = fixture(file).trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const reason = parseAuthFailure(line)?.reason;
      expect(reason?.startsWith(text)).toBe(true);
      expect(reason!.length).toBeLessThanOrEqual(REASON_MAX);
    }
  });

  test("it is recognised without the advice that follows it", () => {
    // Advice naming an API key would satisfy the pre-filter and hide a gap in it.
    const bare = text.split(" · ")[0]!;
    expect(parseAuthFailure(errorResult(bare))).toEqual({ reason: bare });
  });

  test("it is recognised when the error field holds the text itself, not a typed kind", () => {
    expect(parseAuthFailure(JSON.stringify({ type: "error", error: text }))?.reason.startsWith(text)).toBe(true);
  });

  test("the built shim records it, forwards the output unchanged, and the pool leaves the account", () => {
    const stdout = fixture(file);
    const { res, state } = runShim(stdout, 1);
    expect(res.status).toBe(1);
    expect(res.stdout).toBe(stdout);

    const recorded = state();
    expect(recorded.credential).toMatchObject({ status: "failed" });
    expect(recorded.credential?.reason?.startsWith(text)).toBe(true);
    const now = recorded.credential!.seenAt;
    const claw1 = classifyAccountHealth(recorded, {}, now);
    expect(claw1.verdict).toBe("credential_failed");
    const claw2 = classifyAccountHealth({ accountId: "claw2", windows: {} }, {}, now);
    expect(pickPoolAccountForLaunch([{ id: "claw1", ...claw1 }, { id: "claw2", ...claw2 }], now)).toBe("claw2");
  });
});

describe("neighbouring errors are not (#221)", () => {
  test.each([
    ["an ordinary rate limit", errorResult("You've reached your Fable 5 limit. /model to switch models.")],
    ["a throttle", errorResult("API Error: Rate limited", { api_error_status: 429, error: "rate_limit" })],
    ["a server error", errorResult("API Error: Internal server error", { api_error_status: 500 })],
    [
      "a Console sign-in, which shares the typed kind",
      errorResult("Claude Code can't use the Anthropic Console sign-in saved on this computer", {
        error: "oauth_org_not_allowed",
      }),
    ],
    ["a different feature the organisation disabled", errorResult("Your organization has disabled web search")],
    ["a successful answer quoting the refusal", JSON.stringify({ type: "result", is_error: false, result: REFUSAL })],
    [
      "a server error quoting the current refusal",
      errorResult("API Error: 500 while processing the text: Claude Code can't use your Claude subscription", {
        error: "server_error",
      }),
    ],
    [
      "a server error quoting the older refusal",
      errorResult(`API Error: 500 while processing the text: ${REFUSAL}`, { error: "server_error" }),
    ],
    [
      "a server error whose text begins with the quoted refusal",
      errorResult(QUOTED, { error: "server_error" }),
    ],
    ["an untyped server error whose text begins with the quoted refusal", errorResult(QUOTED, { api_error_status: 500 })],
  ])("%s", (_name, line) => {
    expect(parseAuthFailure(line)).toBeUndefined();
  });

  const quotes = (joint: string) => WORDINGS.map(([, , text]) => `${text.split(" · ")[0]}${joint}that was the text being processed.`);
  test.each([QUOTED, ...quotes(" — "), ...quotes("·"), ...quotes("· "), ...quotes(" ·")])(
    "without a status, text that only opens like a refusal is not one: %s",
    (text) => {
      for (const extra of [{}, { api_error_status: null }, { api_error_status: 403 }])
        expect(parseAuthFailure(errorResult(text, extra))).toBeUndefined();
    },
  );

  test("an auth status keeps an untyped refusal; the typed kind also covers a reworded one", () => {
    for (const status of [401, 403])
      expect(parseAuthFailure(errorResult(PERSONAL, { api_error_status: status }))).toEqual({ reason: PERSONAL });
    expect(parseAuthFailure(errorResult(QUOTED, { error: "oauth_org_not_allowed" }))).toEqual({ reason: QUOTED });
  });

  test("the built shim leaves the credential alone on an ordinary rate limit", () => {
    const { state } = runShim(`${errorResult("You've reached your Fable 5 limit. /model to switch models.")}\n`, 1);
    expect(state().windows["model:claude-fable-5"]?.status).toBe("rejected");
    expect(state().credential?.status).not.toBe("failed");
  });
});
