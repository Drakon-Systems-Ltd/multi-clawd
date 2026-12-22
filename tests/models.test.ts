import { describe, expect, test } from "vitest";
import {
  canonicalModelId,
  isModernClaudeModelId,
  resolveModelSpec,
  buildCatalogEntries,
} from "../src/models";

describe("isModernClaudeModelId", () => {
  test("accepts today's subscription models", () => {
    expect(isModernClaudeModelId("claude-fable-5")).toBe(true);
    expect(isModernClaudeModelId("claude-opus-4-8")).toBe(true);
    expect(isModernClaudeModelId("claude-haiku-4-5")).toBe(true);
  });

  test("accepts future models it has never heard of (Opus 5 era)", () => {
    expect(isModernClaudeModelId("claude-opus-5")).toBe(true);
    expect(isModernClaudeModelId("claude-opus-5-1")).toBe(true);
    expect(isModernClaudeModelId("claude-mythos-5")).toBe(true);
    expect(isModernClaudeModelId("claude-fable-5-20270101")).toBe(true);
  });

  test("rejects non-Claude and malformed ids", () => {
    expect(isModernClaudeModelId("gpt-5.6-sol")).toBe(false);
    expect(isModernClaudeModelId("claude")).toBe(false);
    expect(isModernClaudeModelId("claude-")).toBe(false);
    expect(isModernClaudeModelId("Claude-Opus-5")).toBe(false);
    expect(isModernClaudeModelId("claude-opus-5;rm -rf")).toBe(false);
    expect(isModernClaudeModelId("")).toBe(false);
  });
});

describe("canonicalModelId", () => {
  test("maps CLI aliases to canonical ids", () => {
    expect(canonicalModelId("opus-5.6")).toBe("claude-opus-5-6");
    expect(canonicalModelId("sonnet-5.6")).toBe("claude-sonnet-5-6");
    expect(canonicalModelId("opus-5.5")).toBe("claude-opus-5-5");
    expect(canonicalModelId("sonnet-5.5")).toBe("claude-sonnet-5-5");
    expect(canonicalModelId("opus-4.8")).toBe("claude-opus-4-8");
    expect(canonicalModelId("sonnet-4.6")).toBe("claude-sonnet-4-6");
  });

  test("passes through short CLI aliases the claude binary resolves itself", () => {
    expect(canonicalModelId("opus")).toBe("opus");
    expect(canonicalModelId("sonnet")).toBe("sonnet");
    expect(canonicalModelId("haiku")).toBe("haiku");
  });

  test("passes through unknown modern claude ids instead of rejecting them", () => {
    expect(canonicalModelId("claude-opus-5")).toBe("claude-opus-5");
    expect(canonicalModelId("claude-opus-5-20270301")).toBe(
      "claude-opus-5-20270301",
    );
  });

  test("rejects non-claude ids and junk", () => {
    expect(canonicalModelId("gpt-5.6-sol")).toBeUndefined();
    expect(canonicalModelId("")).toBeUndefined();
    expect(canonicalModelId("  ")).toBeUndefined();
  });
});

describe("resolveModelSpec", () => {
  test("known models keep their real context windows and names", () => {
    const fable = resolveModelSpec("claude-fable-5");
    expect(fable.contextWindow).toBe(1000000);
    expect(fable.maxTokens).toBe(128000);
    expect(fable.name).toBe("Claude Fable 5");
    // Opus 5.6 and Sonnet 5.6 (released 21 Dec 2026) are KNOWN specs — 1M context,
    // 128k output. Without them the pool advertised both at the 200k default.
    const opus56 = resolveModelSpec("claude-opus-5-6");
    expect(opus56.contextWindow).toBe(1000000);
    expect(opus56.maxTokens).toBe(128000);
    expect(opus56.name).toBe("Claude Opus 5.6");
    expect(opus56.imageMaxSidePx).toBe(2576);
    const sonnet56 = resolveModelSpec("claude-sonnet-5-6");
    expect(sonnet56.contextWindow).toBe(1000000);
    expect(sonnet56.maxTokens).toBe(128000);
    expect(sonnet56.name).toBe("Claude Sonnet 5.6");
    expect(sonnet56.imageMaxSidePx).toBe(2576);
    // Opus 5.5 (released 22 Sep 2026) is a KNOWN spec — 1M context, 128k output.
    // Without it the pool advertised the model at the 200k default.
    const opus55 = resolveModelSpec("claude-opus-5-5");
    expect(opus55.contextWindow).toBe(1000000);
    expect(opus55.maxTokens).toBe(128000);
    expect(opus55.name).toBe("Claude Opus 5.5");
    // Sonnet 5.5 (released 28 Sep 2026) is a KNOWN spec — 1M context, 128k output.
    const sonnet55 = resolveModelSpec("claude-sonnet-5-5");
    expect(sonnet55.contextWindow).toBe(1000000);
    expect(sonnet55.maxTokens).toBe(128000);
    expect(sonnet55.name).toBe("Claude Sonnet 5.5");
    // Opus 5 (released 24 Jul 2026) is a KNOWN spec — 1M context, 128k output.
    const opus5 = resolveModelSpec("claude-opus-5");
    expect(opus5.contextWindow).toBe(1000000);
    expect(opus5.maxTokens).toBe(128000);
    expect(opus5.name).toBe("Claude Opus 5");
    // Sonnet 5 and Fable 5.1 are 1M-window models (bundled anthropic catalog);
    // both used to fall to the 200k default and starved the pool of context.
    const sonnet5 = resolveModelSpec("claude-sonnet-5");
    expect(sonnet5.contextWindow).toBe(1000000);
    const fable51 = resolveModelSpec("claude-fable-5-1");
    expect(fable51.contextWindow).toBe(1000000);
    expect(fable51.maxTokens).toBe(128000);
    expect(fable51.name).toBe("Claude Fable 5.1");
    // Haiku 4.5 is genuinely 200k; it must NOT be widened.
    expect(resolveModelSpec("claude-haiku-4-5").contextWindow).toBe(200000);
  });

  test("unknown modern ids get conservative defaults and a derived name", () => {
    const spec = resolveModelSpec("claude-opus-6");
    expect(spec.contextWindow).toBe(200000);
    expect(spec.maxTokens).toBe(64000);
    expect(spec.name).toBe("Claude Opus 6");
  });

  test("derived names handle date suffixes", () => {
    expect(resolveModelSpec("claude-opus-5-20270301").name).toBe(
      "Claude Opus 5 20270301",
    );
  });
});

describe("buildCatalogEntries", () => {
  test("includes account label and account-configured extra models", () => {
    const entries = buildCatalogEntries(
      { id: "claw2", label: "Second Claude", models: ["claude-opus-5"] },
      ["claude-fable-5"],
    );
    const ids = entries.map((e) => e.id);
    expect(ids).toContain("claude-fable-5");
    expect(ids).toContain("claude-opus-5");
    const fable = entries.find((e) => e.id === "claude-fable-5")!;
    expect(fable.name).toBe("Claude Fable 5 (Second Claude)");
    expect(fable.provider).toBe("claw2");
  });

  test("dedupes when a configured model is already in the base list", () => {
    const entries = buildCatalogEntries(
      { id: "claw2", models: ["claude-fable-5"] },
      ["claude-fable-5"],
    );
    expect(entries.filter((e) => e.id === "claude-fable-5")).toHaveLength(1);
  });

  test("ignores configured models that are not modern claude ids", () => {
    const entries = buildCatalogEntries(
      { id: "claw2", models: ["gpt-5.6-sol"] },
      ["claude-fable-5"],
    );
    expect(entries.map((e) => e.id)).not.toContain("gpt-5.6-sol");
  });
});
