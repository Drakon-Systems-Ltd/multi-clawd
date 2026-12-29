/**
 * An organisation that has disabled Claude subscription access refuses every
 * turn on the account, but no recorded state said so: the account kept a clean
 * record and every later launch chose it again (#221).
 *
 * fixtures/cli-org-access-disabled.jsonl is CONSTRUCTED, not captured: the
 * envelope of cli-not-logged-in.jsonl (a real capture) carrying this refusal's
 * text and typed kind as they appear in the public CLI package.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { classifyAccountHealth, pickPoolAccountForLaunch } from "../src/health";
import { parseAuthFailure, type AccountHealthState } from "../src/shim-core";

const FIXTURE = join(__dirname, "fixtures", "cli-org-access-disabled.jsonl");
const SHIM = join(__dirname, "..", "dist", "shim.js");
const LINES = readFileSync(FIXTURE, "utf8").trim().split("\n");
const REFUSAL =
  "Your organization has disabled Claude subscription access for Claude Code · " +
  "Use an Anthropic API key instead, or ask your admin to enable access";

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

describe("disabled subscription access is a credential failure (#221)", () => {
  test("every record of the refusal is recognised, with the CLI's text as the reason", () => {
    expect(LINES).toHaveLength(2);
    for (const line of LINES) expect(parseAuthFailure(line)).toEqual({ reason: REFUSAL });
  });

  test("it is recognised without the API-key advice that follows it", () => {
    // The advice alone would satisfy the pre-filter and hide a gap in it.
    const text = "Your organization has disabled Claude subscription access for Claude Code";
    expect(parseAuthFailure(errorResult(text))).toEqual({ reason: text });
  });

  test("the built shim records it, forwards the output unchanged, and the pool leaves the account", () => {
    const stdout = readFileSync(FIXTURE, "utf8");
    const { res, state } = runShim(stdout, 1);
    expect(res.status).toBe(1);
    expect(res.stdout).toBe(stdout);

    const recorded = state();
    expect(recorded.credential).toMatchObject({ status: "failed", reason: REFUSAL });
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
      "a past-due subscription, which shares the typed kind",
      errorResult("Claude Code can't use your Claude subscription, usually because a payment is past due", {
        error: "oauth_org_not_allowed",
      }),
    ],
    ["a different feature the organisation disabled", errorResult("Your organization has disabled web search")],
    ["a successful answer quoting the refusal", JSON.stringify({ type: "result", is_error: false, result: REFUSAL })],
  ])("%s", (_name, line) => {
    expect(parseAuthFailure(line)).toBeUndefined();
  });

  test("the built shim leaves the credential alone on an ordinary rate limit", () => {
    const { state } = runShim(`${errorResult("You've reached your Fable 5 limit. /model to switch models.")}\n`, 1);
    expect(state().windows["model:claude-fable-5"]?.status).toBe("rejected");
    expect(state().credential?.status).not.toBe("failed");
  });
});
