/**
 * Pure rendering for `multi-clawd explain` — the whole configuration in plain
 * English: what each account IS, how the pool decides, what every fallback
 * rung actually means, and what's happening right now. No IO here; the CLI
 * gathers config + health state and this module turns it into prose.
 *
 * Secret references are never printed — only the provider name.
 */
import { DEFAULT_UTILIZATION_THRESHOLD, choosePoolAccount, poolStrategy, type PoolVerdict, type PoolStrategy } from "./health.js";
import { decideStickySelection, type StickyEntry } from "./sticky.js";
import type { HistoryEvent } from "./history.js";
import { describeSpreadPick, describeWindow, spreadStatsFromHistory, spreadWindowMs, withSpreadStats } from "./spread.js";

export interface ExplainAccount {
  id: string;
  disabled?: boolean;
  label?: string;
  native?: boolean;
  configDir?: string;
  oauthTokenFile?: string;
  oauthTokenRef?: { provider?: string; [k: string]: unknown };
  direct?: unknown;
}

export interface ExplainPool {
  id: string;
  accounts: string[];
  utilizationThreshold?: number;
  weeklyUtilizationThreshold?: number;
  minDwellMs?: number;
  strategy?: PoolStrategy;
  /** Spread strategy (#92): how far back served launches count. */
  spreadWindowMs?: number;
  sessionAffinity?: boolean;
  degrade?: { ladder?: string[]; pins?: unknown[] };
}

export interface ExplainUsage {
  window: string;
  utilization: number;
  /** Epoch ms. */
  resetsAt?: number;
}

export interface ExplainModel {
  accounts: ExplainAccount[];
  pool?: ExplainPool;
  chain?: { primary?: string; fallbacks?: string[] };
  health: Array<{
    id: string;
    verdict: string;
    detail?: string;
    /** `AccountHealth.orgAccessDenied` (#221): this member holds the pool. */
    orgAccessDenied?: boolean;
    usage?: ExplainUsage[];
    /** `AccountHealth.utilization` (#93): the headroom figure near-limit picks rest on. */
    utilization?: number;
  }>;
  stickyAccount?: string;
  stickyEntry?: StickyEntry;
  /** Clock for usage reset countdowns; defaults to Date.now() at render time. */
  nowMs?: number;
  /** The direct `anthropic/*` route; absent when no account opted in. */
  direct?: ExplainDirect;
  /** Served-launch journal (#70); the spread strategy's placement evidence. */
  history?: readonly HistoryEvent[];
}

/**
 * What the gateway's direct Anthropic route looks like from the pool's side.
 * Every field is observed (auth store, stored order, cooldown state) except
 * `members`, which is the plugin config's intent.
 */
export interface ExplainDirect {
  members: Array<{
    accountId: string;
    profileId: string;
    /** Where the setup-token comes from, in words — never the value. */
    source: string;
    /** Whether OpenClaw's store holds the profile; undefined = not checked. */
    stored?: boolean;
    /** An adopted profile: the operator stores it; `direct sync` cannot. */
    adopted?: boolean;
    /** Epoch ms the profile is cooling down until, when it is. */
    cooldownUntil?: number;
    cooldownReason?: string;
  }>;
  problems: Array<{ accountId: string; reason: string }>;
  /** Effective `anthropic` order, where it came from; undefined = not read. */
  order?: string[];
  orderSource?: string;
}

/** Human name for a shim window key. Unknown keys pass through as-is. */
const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "weekly",
  seven_day_overage_included: "weekly incl. overage",
  // v1.10 live usage poll — the provider's own figures, not stream telemetry.
  "usage:five_hour": "5-hour (live)",
  "usage:seven_day": "weekly (live)",
};

/** "~42m" / "~7h" / "~3d" until an epoch-ms timestamp. */
export function relativeUntil(ms: number, nowMs: number): string {
  const mins = Math.max(0, Math.round((ms - nowMs) / 60000));
  if (mins < 90) return `~${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 36) return `~${hours}h`;
  return `~${Math.round(hours / 24)}d`;
}

/** How long ago `ms` was, in the same coarse units as relativeUntil. */
export function relativeSince(ms: number, nowMs: number): string {
  return relativeUntil(nowMs + Math.max(0, nowMs - ms), nowMs);
}

/** One usage line: "weekly 12% (resets ~3d) · 5-hour 4% (resets ~2h)". */
export function renderUsageLine(usage: ExplainUsage[], nowMs: number): string {
  return usage
    .map((u) => {
      const label = WINDOW_LABELS[u.window] ?? u.window;
      const pct = `${Math.round(u.utilization * 100)}%`;
      const reset = u.resetsAt !== undefined ? ` (resets ${relativeUntil(u.resetsAt, nowMs)})` : "";
      return `${label} ${pct}${reset}`;
    })
    .join(" · ");
}

const WEEK_MS = 7 * 86_400_000;
/** Below this share of the week elapsed, a linear projection is noise. */
const MIN_PACE_ELAPSED_MS = WEEK_MS / 10;
/** A reset farther out than the window itself cannot belong to this window. */
const PACE_RESET_SLACK_MS = 3_600_000;

/**
 * Display-only weekly pace (#94). A rough linear estimate from the figures
 * `explain` already holds — never read by selection, never a verdict.
 */
export interface WeeklyPace {
  /** Which window the figures came from. */
  window: string;
  /** Share (0..1) of a seven-day window that has elapsed. */
  expectedPct: number;
  /** Consumed minus expected, in fraction points; positive = ahead of pace (burning faster). */
  aheadOfPace: number;
  /** Epoch ms the window would hit 100% at the current average rate; absent when nothing is consumed. */
  projectedExhaustionAt?: number;
  willLastToReset: boolean;
  resetsAt: number;
  estimate: true;
}

/**
 * Pace for the weekly window, or undefined when the sample cannot support one:
 * no future reset, a reset further away than a week (not a weekly cycle),
 * a non-finite or out-of-range utilization, or too little of the week elapsed.
 * The live-poll window outranks stream telemetry, as in the pool's own reads.
 */
export function computeWeeklyPace(usage: readonly ExplainUsage[] | undefined, nowMs: number): WeeklyPace | undefined {
  const u = ["usage:seven_day", "seven_day"]
    .map((w) => usage?.find((x) => x.window === w))
    .find((x): x is ExplainUsage => x !== undefined);
  if (!u || u.resetsAt === undefined) return undefined;
  if (!Number.isFinite(u.utilization) || u.utilization < 0 || u.utilization > 1) return undefined;
  if (!Number.isFinite(u.resetsAt) || !Number.isFinite(nowMs)) return undefined;
  const remaining = u.resetsAt - nowMs;
  if (remaining <= 0 || remaining > WEEK_MS + PACE_RESET_SLACK_MS) return undefined;
  const elapsed = Math.max(0, WEEK_MS - remaining);
  if (elapsed < MIN_PACE_ELAPSED_MS) return undefined;
  const expectedPct = elapsed / WEEK_MS;
  const projectedExhaustionAt = u.utilization >= 1
    ? nowMs
    : u.utilization > 0 ? nowMs + ((1 - u.utilization) * elapsed) / u.utilization : undefined;
  return {
    window: u.window,
    expectedPct,
    aheadOfPace: u.utilization - expectedPct,
    projectedExhaustionAt,
    willLastToReset: projectedExhaustionAt === undefined || projectedExhaustionAt >= u.resetsAt,
    resetsAt: u.resetsAt,
    estimate: true,
  };
}

/** One plain line for a pace, or undefined; always labelled an estimate. */
export function renderPaceLine(pace: WeeklyPace | undefined, nowMs: number): string | undefined {
  if (!pace) return undefined;
  const pts = Math.round(pace.aheadOfPace * 100);
  const where = pts === 0 ? "on pace" : pts > 0 ? `${pts} points ahead of pace` : `${-pts} points behind pace`;
  const verdict = pace.willLastToReset
    ? "should last to the reset"
    : `could run out in ${relativeUntil(pace.projectedExhaustionAt ?? nowMs, nowMs)}, before the reset in ${relativeUntil(pace.resetsAt, nowMs)}`;
  return `weekly pace (rough estimate): ~${Math.round(pace.expectedPct * 100)}% of the week gone, ${where}; ${verdict}`;
}

/** One-line plain-English description of where an account's login lives. */
export function describeAccount(acc: ExplainAccount): string {
  if (acc.native) {
    return "the machine's main `claude` login (default config dir; OS keychain on macOS)";
  }
  const parts: string[] = [];
  if (acc.configDir) parts.push(`its own isolated login dir: ${acc.configDir}`);
  if (acc.oauthTokenRef) {
    parts.push(
      `token resolved from ${acc.oauthTokenRef.provider ?? "a secret provider"} via a secret reference (never stored in plain text)`,
    );
  } else if (acc.oauthTokenFile) {
    parts.push(`token file at ${acc.oauthTokenFile}`);
  } else if (acc.configDir) {
    parts.push(`uses the login stored inside that dir`);
  }
  return parts.join("; ") || "no credential source configured";
}

/** Annotate one chain rung with what it MEANS. */
export function annotateChainRef(
  ref: string,
  pool: ExplainPool | undefined,
  direct?: ExplainDirect,
): string {
  const slash = ref.indexOf("/");
  const provider = slash > 0 ? ref.slice(0, slash) : undefined;
  if (pool && provider === pool.id) {
    const order = pool.accounts.join(", then ");
    return `pool → ${order} (same model, next account before any tier drop)`;
  }
  if (!pool && provider && /^claw/.test(provider)) {
    return `no pool configured — runs on the single account "${provider}"`;
  }
  if (provider && /^claw\d+$/.test(provider)) {
    return `pinned to only ${provider} — no cross-account failover on this rung`;
  }
  if (provider === "anthropic" && direct && direct.members.length > 0) {
    const order = direct.members.map((m) => m.accountId).join(", then ");
    return `direct to Anthropic — pooled by auth-profile order (${order}), health-sorted by the plugin`;
  }
  if (provider === "anthropic" || provider === "claude-cli") {
    return "direct to Anthropic — bypasses the pool (no cross-account failover)";
  }
  if (provider && provider.startsWith("claw")) {
    return `runs on "${provider}"`;
  }
  return "leaves Claude — a different provider entirely";
}

const VERDICT_WORDS: Record<string, string> = {
  ok: "OK — ready to serve",
  no_data: "no recent telemetry — treated as healthy",
  near_limit: "NEAR ITS LIMIT — the pool will hand over before it hard-fails",
  exhausted: "EXHAUSTED",
  // Distinct from EXHAUSTED on purpose: exhausted is "wait for the window",
  // credential_failed is "go and log this account back in". Same-looking
  // wording would send the operator to the wrong fix.
  credential_failed: "LOGIN REJECTED — excluded from the pool until it is re-authenticated",
  // A third fix again (#126): not "wait for the window", not "log back in",
  // but "pay". Bounded: the pool retries the account after the cooldown.
  billing_refused:
    "BILLING REFUSED — the provider will not bill this account (credit balance / payment); benched for a short cooldown, then retried",
  // Not healthy: the rejection is still the latest evidence. Only a turn that
  // succeeds (or a re-login) ends it.
  credential_unverified:
    "LOGIN UNPROVEN — last rejected and not proven since; used only as a re-test when nothing proven can serve",
};

export function renderExplanation(model: ExplainModel): string {
  const lines: string[] = [];
  lines.push("ACCOUNTS");
  for (const acc of model.accounts) {
    lines.push(`  ${acc.id}${acc.label ? `  "${acc.label}"` : ""}${acc.disabled ? " — disabled by operator" : ""}`);
    lines.push(`    → ${describeAccount(acc)}`);
  }
  lines.push("");

  if (model.pool) {
    const generalThreshold = model.pool.utilizationThreshold ?? DEFAULT_UTILIZATION_THRESHOLD;
    const weeklyThreshold = model.pool.weeklyUtilizationThreshold ?? generalThreshold;
    lines.push(`POOL  ${model.pool.id}  (${model.pool.accounts.join(" → ")})`);
    lines.push(`  Strategy: ${poolStrategy(model.pool.strategy)}.`);
    if (poolStrategy(model.pool.strategy) === "reset-aware") {
      lines.push("  Healthy accounts with a live seven-day reset are preferred by soonest reset.");
    } else if (poolStrategy(model.pool.strategy) === "spread") {
      lines.push(`  Each new session starts on the healthy account with the fewest served launches in the last ${describeWindow(spreadWindowMs(model.pool.spreadWindowMs))};`);
      lines.push("  a session then stays on its account while that account is healthy (session affinity is on).");
      if (model.pool.sessionAffinity === false) lines.push("  sessionAffinity: false is ignored under spread — without it a conversation would move every turn.");
    } else {
      lines.push("  Every Claude launch runs on the first account below its threshold;");
      lines.push("  the home account reclaims work");
      lines.push("  automatically once its window resets.");
    }
    lines.push(`  Thresholds: general ${Math.round(generalThreshold * 100)}%, weekly ${Math.round(weeklyThreshold * 100)}%${model.pool.weeklyUtilizationThreshold === undefined ? " (follows general)" : ""}.`);
    lines.push(`  The weekly threshold applies to day/week/month quota windows; overage uses the general threshold.`);
    const ladder = model.pool.degrade?.ladder ?? [];
    if (ladder.length > 0) {
      lines.push(`  If the WHOLE pool is exhausted: step down to ${ladder.join(" → ")} first.`);
    }
    if ((model.pool.degrade?.pins?.length ?? 0) > 0) {
      lines.push(`  ${model.pool.degrade?.pins?.length} pinned lane(s) never tier-drop.`);
    }
  } else {
    lines.push("POOL  (no pool configured — each account is a standalone backend)");
  }
  lines.push("");

  if (model.direct) {
    lines.push(...renderDirectSection(model.direct, model.nowMs ?? Date.now()));
    lines.push("");
  }

  if (model.chain?.primary || model.chain?.fallbacks?.length) {
    lines.push("FAILOVER CHAIN  (agents.defaults)");
    const rungs = [model.chain.primary, ...(model.chain.fallbacks ?? [])].filter(
      (r): r is string => typeof r === "string",
    );
    rungs.forEach((ref, i) => {
      lines.push(`  ${i + 1}. ${ref}`);
      lines.push(`       ${annotateChainRef(ref, model.pool, model.direct)}`);
    });
  } else {
    lines.push("FAILOVER CHAIN  (none found under agents.defaults)");
  }
  lines.push("");

  if (model.health.length > 0) {
    const nowMs = model.nowMs ?? Date.now();
    lines.push("RIGHT NOW");
    for (const h of model.health) {
      // #221: not "until it is re-authenticated" — logging in does not lift
      // an organisation denial, and the pool is not excluding the account
      // and carrying on, it is stopped.
      const word = h.orgAccessDenied
        ? `ACCESS DISABLED BY ITS ORGANIZATION${
            model.pool?.accounts.includes(h.id) ? " — the pool is stopped until this is resolved" : ""
          }`
        : (VERDICT_WORDS[h.verdict] ?? h.verdict);
      lines.push(`  ${h.id}: ${model.accounts.find((a) => a.id === h.id)?.disabled ? "disabled by operator" : word}${h.detail ? ` — ${h.detail}` : ""}`);
      lines.push(
        `      usage: ${h.usage?.length ? renderUsageLine(h.usage, nowMs) : "no live telemetry"}`,
      );
      const paceLine = renderPaceLine(computeWeeklyPace(h.usage, nowMs), nowMs);
      if (paceLine) lines.push(`      ${paceLine}`);
    }
    if (model.pool) {
      const strategy = poolStrategy(model.pool.strategy);
      const windowMs = spreadWindowMs(model.pool.spreadWindowMs);
      const spread = strategy === "spread" ? spreadStatsFromHistory(model.history ?? [], nowMs, windowMs) : undefined;
      const rawVerdicts: PoolVerdict[] = model.pool.accounts.filter((id) => !model.accounts.find((a) => a.id === id)?.disabled).map((id) => {
        const h = model.health.find((row) => row.id === id);
        return {
          id,
          verdict: h?.verdict as PoolVerdict["verdict"] ?? "no_data",
          utilization: h?.utilization,
          sevenDayResetsAt: (h?.usage?.find((u) => u.window === "usage:seven_day" && u.resetsAt !== undefined && u.resetsAt > nowMs)
            ?? h?.usage?.find((u) => u.window === "seven_day" && u.resetsAt !== undefined && u.resetsAt > nowMs))?.resetsAt,
        };
      });
      const verdicts = spread ? withSpreadStats(rawVerdicts, spread) : rawVerdicts;
      // #221: the launch path refuses before it selects; say so instead of
      // naming the account a selection would have landed on.
      const heldBy = verdicts.filter((v) => model.health.find((row) => row.id === v.id)?.orgAccessDenied).map((v) => v.id);
      if (heldBy.length) {
        lines.push(
          `  strategy: ${strategy} — POOL STOPPED: no launch and no rotation while ${heldBy.join(", ")} ` +
            `${heldBy.length === 1 ? "is" : "are"} refused by ${heldBy.length === 1 ? "its" : "their"} organization`,
        );
      } else if (verdicts.length) {
        const preferred = choosePoolAccount(verdicts, strategy);
        const decision = decideStickySelection({ verdicts, sticky: model.stickyEntry, nowMs, minDwellMs: model.pool.minDwellMs, strategy });
        const picked = verdicts.find((v) => v.id === decision.account);
        let reason: string;
        if (preferred && decision.account !== preferred) reason = "sticky dwell keeps this usable account";
        else if (picked?.verdict === "near_limit") reason = describeNearLimitPick(verdicts, picked);
        else if (strategy === "ordered") reason = "first healthy member in pool order";
        else if (strategy === "spread") reason = picked && (picked.verdict === "ok" || picked.verdict === "no_data") ? describeSpreadPick(picked, windowMs) : "no healthy member; using the existing fallback";
        else if (picked?.verdict === "ok" && picked.sevenDayResetsAt !== undefined) reason = `seven-day window resets soonest (in ${relativeUntil(picked.sevenDayResetsAt, nowMs)})`;
        else if (picked?.verdict === "ok") reason = "first healthy member without live seven-day reset data";
        else if (picked?.verdict === "no_data") reason = "first member without live health data";
        else reason = "no healthy member; using the existing fallback";
        lines.push(`  strategy: ${strategy} — ${strategy === "spread" ? "next new session on" : "picked"} ${decision.account}: ${reason}`);
        if (spread) {
          for (const v of verdicts) {
            lines.push(`      ${v.id}: ${v.servedInWindow ?? 0} served in the last ${describeWindow(windowMs)}${v.lastServedAt !== undefined ? `, last ${relativeSince(v.lastServedAt, nowMs)} ago` : ""}`);
          }
        }
      } else {
        lines.push(`  strategy: ${strategy} — pool.accounts[].disabled: every pool member is disabled`);
      }
      if (strategy === "spread") lines.push("  pool has no home account under spread; existing sessions keep the account that served them");
      else lines.push(
        model.stickyAccount
          ? strategy === "reset-aware"
            ? `  pool is on ${model.stickyAccount} (dwell applies while it remains usable)`
            : `  pool is rotated onto ${model.stickyAccount} (returns home when the home window resets)`
          : `  pool is on its home account (no rotation active)`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * Why a near-limit member was picked (#93): no usable member is left, so the
 * launch goes to the near-limit member with the most headroom. Says whether
 * every member is near its limit, the figure the pick rests on, and — when
 * the pick carries no number — that pool order decided.
 */
export function describeNearLimitPick(
  verdicts: readonly PoolVerdict[],
  picked: PoolVerdict,
): string {
  const nearLimit = verdicts.filter((v) => v.verdict === "near_limit");
  const scope = nearLimit.length === verdicts.length ? "all near limit" : "no healthy member, the rest near limit";
  const others = nearLimit.filter((v) => v.id !== picked.id);
  if (picked.utilization === undefined) {
    return `${scope}, picked ${picked.id} (no utilization number; pool order)`;
  }
  const pct = `${Math.round(picked.utilization * 100)}%`;
  if (others.length === 0) return `${scope}, picked ${picked.id} at ${pct}`;
  const shown = others
    .map((v) => `${v.id} ${v.utilization === undefined ? "no number" : `${Math.round(v.utilization * 100)}%`}`)
    .join(", ");
  return `${scope}, picked ${picked.id} at ${pct} — most headroom (${shown})`;
}

/**
 * The DIRECT ROUTE block: which OpenClaw profile serves `anthropic/*` for
 * each account, whether it is actually stored, whether it is cooling down,
 * and the order OpenClaw will try them in right now.
 */
export function renderDirectSection(direct: ExplainDirect, nowMs: number): string[] {
  const lines: string[] = [];
  lines.push("DIRECT ROUTE  anthropic/*  (gateway → Anthropic API with each account's setup-token)");
  if (direct.members.length === 0) {
    lines.push("  no account has a usable direct credential yet");
  }
  for (const m of direct.members) {
    const bits = [m.source];
    if (m.stored === true) bits.push("stored in OpenClaw");
    else if (m.stored === false) {
      bits.push(
        m.adopted
          ? "NOT STORED — this profile is yours to store (`openclaw models auth paste-token --provider anthropic --profile-id " +
              `${m.profileId}\`) or fix direct.profileId`
          : "NOT STORED — run `multi-clawd direct sync`",
      );
    }
    if (m.cooldownUntil !== undefined && m.cooldownUntil > nowMs) {
      bits.push(
        `COOLING DOWN${m.cooldownReason ? ` (${m.cooldownReason})` : ""} for ${relativeUntil(m.cooldownUntil, nowMs)}`,
      );
    }
    lines.push(`  ${m.accountId} → ${m.profileId}`);
    lines.push(`      ${bits.join(" · ")}`);
  }
  for (const p of direct.problems) {
    lines.push(`  ${p.accountId}: NOT on the direct route — ${p.reason}`);
  }
  if (direct.order) {
    const managed = new Set(direct.members.map((m) => m.profileId));
    const rendered = direct.order.map((id) => (managed.has(id) ? id : `${id} (not managed)`));
    lines.push(
      `  order${direct.orderSource ? ` (${direct.orderSource})` : ""}: ${
        rendered.length > 0 ? rendered.join(" → ") : "none set — OpenClaw's round-robin decides"
      }`,
    );
  }
  lines.push("  The plugin keeps this order in pool-health order, so a nearly-maxed account");
  lines.push("  drops back BEFORE it errors; OpenClaw's own rotation covers the rest in-turn.");
  return lines;
}
