import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { RETRY_ROSTER_ENV } from "../src/retry-plan";
import {
  LIMIT_PASSTHROUGH_MARKER,
  limitFamilyFor,
  limitResetsAt,
  markForwardedLimitLine,
  parseModelLimitError,
  parseTransientApiError,
} from "../src/shim-core";
import { childOutput, cleanShimEnv } from "./shim-env";

/**
 * #222: the CLI also words a spent window "You've hit your 5-hour limit" /
 * "You've hit your weekly limit". Only "reached your … limit" was recognised,
 * so the account was neither parked nor failed over.
 */
const SHIM = join(__dirname, "..", "dist", "shim.js");
const MODEL = "claude-fable-5-1";
const WINDOW_KEY = `model:${MODEL}`;
const FIVE_HOUR = "You've hit your 5-hour limit · resets 8pm (UTC)";
const WEEKLY = "You've hit your weekly limit · resets 8pm (UTC)";

const errorResult = (text: string) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: text });
const errorNotice = (text: string) =>
  JSON.stringify({
    type: "assistant",
    is_api_error_message: true,
    error: "rate_limit",
    api_error_status: 429,
    message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] },
  });
const limitEvent = (rateLimitType: string, resetsAt: number) =>
  JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType, resetsAt } });

describe("parseModelLimitError: window wordings (#222)", () => {
  test.each([
    [FIVE_HOUR, "5-hour"],
    [WEEKLY, "weekly"],
    ["You’ve hit your weekly limit", "weekly"],
    ["You've hit your session limit", "session"],
  ])("%s", (text, displayName) => {
    for (const line of [errorResult(text), errorNotice(text)]) {
      expect(parseModelLimitError(line)).toEqual({ displayName });
      // A spent window is not a throttle to be retried without being recorded.
      expect(parseTransientApiError(line)).toBeUndefined();
    }
    // A window is not a model family: never widened.
    expect(limitFamilyFor(displayName, MODEL)).toBeUndefined();
  });

  test("text that only quotes the refusal is not a limit", () => {
    for (const line of [
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: WEEKLY }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: FIVE_HOUR }] } }),
      errorResult("Prompt is too long: compact before you hit your context limit"),
    ]) {
      expect(parseModelLimitError(line)).toBeUndefined();
      expect(markForwardedLimitLine(line)).toBe(line);
    }
  });

  test("other limits worded the same way stay unrecorded: no window here has their reset", () => {
    for (const name of ["monthly spend", "fast", "usage"]) {
      expect(parseModelLimitError(errorResult(`You've hit your ${name} limit`))).toBeUndefined();
    }
  });

  test("a forwarded refusal carries the host's rate-limit marker", () => {
    for (const text of [FIVE_HOUR, WEEKLY]) {
      expect(JSON.parse(markForwardedLimitLine(errorResult(text))).result).toBe(text + LIMIT_PASSTHROUGH_MARKER);
    }
  });
});

describe("limitResetsAt: the reset comes from the window the wording names (#222)", () => {
  const NOW = 1_000_000;
  const five = { status: "allowed", resetsAt: NOW + 3600, seenAt: 1 };
  const week = { status: "allowed", resetsAt: NOW + 400_000, seenAt: 1 };
  const both = { five_hour: five, seven_day: week };

  test.each(["5-hour", "5 hour", "five-hour", "session"])("%s uses only the 5-hour window", (name) => {
    expect(limitResetsAt(both, name, NOW)).toBe(five.resetsAt);
    expect(limitResetsAt({ "usage:five_hour": five, seven_day: week }, name, NOW)).toBe(five.resetsAt);
    expect(limitResetsAt({ seven_day: week }, name, NOW)).toBeUndefined();
    expect(limitResetsAt({ five_hour: { ...five, resetsAt: NOW - 1 }, seven_day: week }, name, NOW)).toBeUndefined();
  });

  test("the more recently seen 5-hour record wins", () => {
    const polled = { ...five, resetsAt: NOW + 7200, seenAt: 2 };
    expect(limitResetsAt({ "usage:five_hour": polled, five_hour: five }, "5-hour", NOW)).toBe(polled.resetsAt);
  });

  test.each(["weekly", "Fable 5", "usage_limit_reached"])("%s keeps the weekly reset and no other", (name) => {
    expect(limitResetsAt(both, name, NOW)).toBe(week.resetsAt);
    expect(limitResetsAt({ five_hour: five }, name, NOW)).toBeUndefined();
  });
});

describe("limitResetsAt: weekly wording takes the account-wide window (#222)", () => {
  const NOW = 1_000_000;
  const at = (offset: number, seenAt: number) => ({ status: "allowed", resetsAt: NOW + offset, seenAt });

  test("a model-scoped weekly window is not borrowed, and the newest record wins", () => {
    const windows = { seven_day_sonnet: at(100, 9), seven_day: at(400_000, 1), "usage:seven_day": at(500_000, 2) };
    expect(limitResetsAt(windows, "weekly", NOW)).toBe(NOW + 500_000);
    expect(limitResetsAt({ seven_day_sonnet: at(100, 9) }, "weekly", NOW)).toBeUndefined();
    // The other account-wide weekly key still counts when it is the only one.
    expect(limitResetsAt({ seven_day_overage_included: at(600_000, 1) }, "weekly", NOW)).toBe(NOW + 600_000);
    expect(limitResetsAt({ seven_day_overage_included: at(600_000, 9), seven_day: at(400_000, 1) }, "weekly", NOW)).toBe(
      NOW + 400_000,
    );
  });
});

describe("shim end to end (#222)", () => {
  /** Stand-in CLI: claw1 replays `lines`, the sibling serves the turn. */
  function run(lines: string[], withSibling: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "mc-222-"));
    const stateFile = join(dir, "claw1.json");
    const siblingDir = join(dir, "two");
    const cli = `
      const sibling = process.env.CLAUDE_CONFIG_DIR === ${JSON.stringify(siblingDir)};
      const served = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "served" }) + "\\n";
      process.stdout.write(sibling ? served : process.env.REPLAY, () => process.exit(sibling ? 0 : 1));`;
    const res = spawnSync(process.execPath, [SHIM, "-p", "--output-format", "stream-json", "--model", MODEL], {
      input: "the prompt\n",
      encoding: "utf8",
      env: cleanShimEnv({
        HOME: dir,
        REPLAY: lines.join("\n") + "\n",
        MULTI_CLAWD_CLAUDE_BIN: JSON.stringify([process.execPath, "-e", cli, "--"]),
        MULTI_CLAWD_STATE_FILE: stateFile,
        MULTI_CLAWD_ACCOUNT_ID: "claw1",
        ...(withSibling
          ? {
              [RETRY_ROSTER_ENV]: JSON.stringify([
                { id: "claw2", stateFile: join(dir, "claw2.json"), env: { CLAUDE_CONFIG_DIR: siblingDir } },
              ]),
            }
          : {}),
      }),
    });
    return { res, windows: JSON.parse(readFileSync(stateFile, "utf8")).windows };
  }

  const nowS = Math.floor(Date.now() / 1000);
  const fiveHourReset = nowS + 2 * 3600;
  const weeklyReset = nowS + 5 * 86_400;
  const events = [limitEvent("seven_day", weeklyReset), limitEvent("five_hour", fiveHourReset)];

  test.each([
    [FIVE_HOUR, fiveHourReset],
    [WEEKLY, weeklyReset],
  ])("%s: parked until that window's reset, turn served by the sibling", (text, resetsAt) => {
    const { res, windows } = run([...events, errorNotice(text), errorResult(text)], true);
    expect(res.status, childOutput(res)).toBe(0);
    expect(res.stdout).toContain('"served"');
    expect(res.stdout).not.toContain("hit your");
    expect(windows[WINDOW_KEY]).toMatchObject({ status: "rejected", resetsAt });
    expect(windows[WINDOW_KEY].family).toBeUndefined();
  });

  test("a later notice carrying only the typed marker keeps the 5-hour reset", () => {
    const generic = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 429,
      api_error: "usage_limit_reached",
      result: "API Error: x",
    });
    const { res, windows } = run([...events, errorNotice(FIVE_HOUR), generic], false);
    expect(windows[WINDOW_KEY], childOutput(res)).toMatchObject({ status: "rejected", resetsAt: fiveHourReset });
  });

  test("5-hour refusal with only weekly telemetry records no reset", () => {
    const { res, windows } = run([events[0], errorNotice(FIVE_HOUR), errorResult(FIVE_HOUR)], false);
    expect(res.stdout, childOutput(res)).toContain(LIMIT_PASSTHROUGH_MARKER);
    expect(windows[WINDOW_KEY].status).toBe("rejected");
    expect(windows[WINDOW_KEY].resetsAt).toBeUndefined();
  });
});
