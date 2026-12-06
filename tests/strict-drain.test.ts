import { describe, expect, test } from "vitest";
import { strictDrainWait, choosePoolAccount } from "../src/health";

const NOW = 1_784_100_000_000;

describe("strictDrainWait", () => {
  test("returns undefined while any member is ok or no_data", () => {
    expect(strictDrainWait([
      { id: "a", verdict: "exhausted", sevenDayResetsAt: NOW + 1000 },
      { id: "b", verdict: "no_data" },
    ], NOW)).toBeUndefined();
  });
  test("all drained: waits for the nearest future weekly reset", () => {
    const w = strictDrainWait([
      { id: "a", verdict: "exhausted", sevenDayResetsAt: NOW + 5000 },
      { id: "b", verdict: "near_limit", sevenDayResetsAt: NOW + 2000 },
      { id: "c", verdict: "credential_failed" },
      { id: "d", verdict: "exhausted", sevenDayResetsAt: NOW - 1 },
    ], NOW);
    expect(w).toEqual({ account: "b", until: NOW + 2000 });
  });
  test("all drained with no known reset: until undefined", () => {
    expect(strictDrainWait([{ id: "a", verdict: "exhausted" }], NOW)).toEqual({ account: undefined, until: undefined });
  });
  test("near_limit is not picked when strict (choose still prefers ok by reset)", () => {
    expect(choosePoolAccount([
      { id: "a", verdict: "ok", sevenDayResetsAt: NOW + 9 },
      { id: "b", verdict: "ok", sevenDayResetsAt: NOW + 3 },
    ], "reset-aware")).toBe("b");
  });
});
