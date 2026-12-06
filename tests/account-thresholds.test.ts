import { describe, expect, test } from "vitest";
import { accountHealthOptions } from "../src/health";

describe("per-account thresholds", () => {
  test("account override wins, pool value is the default", () => {
    const base = { utilizationThreshold: 0.99, weeklyUtilizationThreshold: 0.99 };
    expect(accountHealthOptions(base, { utilizationThreshold: 0.75, weeklyUtilizationThreshold: 0.7 })).toMatchObject({
      utilizationThreshold: 0.75,
      weeklyUtilizationThreshold: 0.7,
    });
    expect(accountHealthOptions(base, {})).toEqual(base);
    expect(accountHealthOptions(base, undefined)).toBe(base);
  });
});
