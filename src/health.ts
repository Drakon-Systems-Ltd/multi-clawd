/**
 * Account-health classification and pool choice for near-limit rotation.
 *
 * Rules (deliberately conservative — rotation must never make things worse):
 * - Missing or stale data is `no_data` and treated as healthy: we only ever
 *   rotate on positive evidence, never on absence of it.
 * - `rejected` with a future reset is `exhausted`; a passed reset un-binds it.
 * - utilization ≥ threshold is `near_limit` — the "nearly maxed out" trigger.
 * - `allowed_warning` alone does NOT rotate on a LONG window: weekly windows
 *   warn at low utilization (observed at 0.3), so there the status only
 *   matters when the utilization number agrees.
 * - On a SHORT (hour-scoped) window a warning DOES rotate when it arrives with
 *   no utilization number — see `isShortWindow`. Anthropic ships the 5-hour
 *   window as a bare status, so waiting for a percentage there means waiting
 *   for a percentage that never comes.
 * - A fully exhausted pool returns no choice: the hook then stays silent and
 *   OpenClaw's reactive chain drops to the next provider (OpenAI → xAI).
 * - When nothing usable is left but near-limit members, the one with the most
 *   headroom (lowest fresh utilization) serves, so a pool that is near its
 *   limit everywhere runs out of the fullest account last, not first (#93).
 */
import {
  isOrgAccessDenial,
  orgDenialSeenAt,
  modelWindowApplies,
  modelWindowKey,
  type AccountHealthState,
} from "./shim-core.js";
import { spreadBefore } from "./spread.js";

export type HealthVerdict =
  | "ok"
  | "near_limit"
  | "exhausted"
  | "credential_failed"
  | "credential_unverified"
  | "billing_refused"
  | "no_data";

export interface AccountHealth {
  verdict: HealthVerdict;
  /** Epoch ms when an exhausted account is expected back. */
  resumeAt?: number;
  /**
   * Epoch ms of the observation an `exhausted` verdict rests on. A verdict is
   * only as good as its evidence is recent, and when the whole pool is
   * exhausted the age is what picks the account to spend the launch on (#26).
   */
  observedAt?: number;
  reason?: string;
  /**
   * Highest fresh utilization across the account's quota windows (#93). Per
   * logical window the newer of the shim's stream record and the usage poll's
   * `usage:` record is the one that counts, so a stale 99% does not outrank a
   * fresh 86% for the same window. Carries the same freshness rules as the
   * near-limit decision (passed resets void, reset-less records age out,
   * spill-over counts only when `rotateOnOverage` is set). Present on `ok`
   * and `near_limit` verdicts that rest on at least one number; absent means
   * no usable number, never zero.
   */
  utilization?: number;
  /**
   * Set when paid spill-over is nearly spent but real quota is not, i.e. the
   * one case where the pool has deliberately NOT acted and the answer belongs
   * to the owner (#14). The caller surfaces this as an operator alert.
   */
  overageAdvisory?: string;
  /**
   * Set when the account's organisation has disabled Claude subscription
   * access for Claude Code (#221). Always with `credential_failed`, and it
   * never softens with age. A pool that has such a member launches nothing:
   * choosing a sibling would work around a restriction the organisation may
   * have set on purpose (see `orgAccessDeniedMembers`).
   */
  orgAccessDenied?: true;
}

export interface HealthOptions {
  /** Rotate when any window's utilization reaches this fraction. Default 0.85. */
  utilizationThreshold?: number;
  /** Day/week/month-scale quota windows use this fraction when set; otherwise utilizationThreshold. */
  weeklyUtilizationThreshold?: number;
  /** Ignore state older than this. Default 6 hours. */
  staleAfterMs?: number;
  /**
   * Treat utilization on the overage window as a reason to rotate, restoring
   * pre-1.7.5 behaviour. Off by default: spending spill-over is a budget
   * decision, so the pool asks rather than assumes (#14).
   */
  rotateOnOverage?: boolean;
}

export const DEFAULT_UTILIZATION_THRESHOLD = 0.85;
const DEFAULT_STALE_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * How long a model-scoped rejected window (v0.3.6 reactive 429 capture) stays
 * binding when the error carried no reset time. Conservative: long enough to
 * stop hammering a limited model, short enough to re-probe within the hour.
 */
export const MODEL_REJECTED_TTL_MS = 60 * 60 * 1000;

/**
 * How long a runtime credential failure (session_expired / invalid login,
 * captured reactively by the shim — see parseAuthFailure) keeps an account out
 * of pool selection outright (`credential_failed`). Long enough that a single
 * dead login cannot consume every clawd/* fallback rung of a run (the #8 trace
 * burned four rungs in seconds).
 *
 * Past this bound the failure does NOT expire into health. It used to: the
 * record simply stopped binding, the account read `ok` again with no
 * successful turn in between, and every surface reported a healthy login that
 * the very next real turn found dead. The record now stands until a
 * successful turn through the shim (or `multi-clawd login <id>`) clears it;
 * past the TTL it reads `credential_unverified`, which selection uses only as
 * a re-test when no proven account can serve — so a login fixed out-of-band
 * is still found again, but never by assuming it was.
 */
export const CREDENTIAL_FAILED_TTL_MS = 15 * 60 * 1000;

/**
 * How long a billing refusal (#126 — the CLI's typed `billing_error`: the
 * account's credit balance is too low) keeps an account out of pool
 * selection (`billing_refused`). Account-level, not model-scoped: no model can
 * be served and no window reset ends it.
 *
 * Bounded and self-expiring, unlike a dead login. The remedy (a payment)
 * happens entirely out of band and nothing here can observe it, so the launch
 * after the cooldown is the probe — the shim hops to a sibling in-turn if the
 * account is refused again and the record is simply re-stamped. Fifteen
 * minutes matches the credential hard exclusion: long enough that one unpaid
 * account cannot absorb every fallback rung of a run, short enough that a
 * top-up is noticed within the quarter hour. A successful turn through the
 * shim ends it early.
 */
export const BILLING_REFUSED_TTL_MS = 15 * 60 * 1000;

/**
 * How long a REJECTION is honoured on the strength of one observation, even
 * when it carries a future `resetsAt` (#11).
 *
 * Reset-bearing windows are trusted until their own reset for freshness — an
 * account idle 6 hours must not lose a weekly window with days left to run.
 * Applying that same trust to a *rejection* was the bug: a single observation
 * benched a whole account for as long as the provider cared to quote. Live case,
 * 9-10 Aug 2026 — claw1 held one `seven_day_overage_included: rejected` seen at
 * 07:32Z with a reset stamp 60 hours out; direct probes returned opus-5
 * successfully throughout, and the pool alarmed "every account is exhausted"
 * with both accounts serving.
 *
 * A quoted reset is the provider's plan, not a contract: limits lift early,
 * overage is granted, plans change. So a rejection ages by its own observation
 * like every other piece of negative evidence here — the same rule
 * CREDENTIAL_FAILED_TTL_MS applies to a dead login, and for the same reason: we
 * do not need to prove the block has lifted, we only need to stop asserting it
 * has not. The next real launch is the probe, and costs nothing when it works.
 *
 * One hour, matching MODEL_REJECTED_TTL_MS: a genuinely exhausted account
 * re-records on its next failed launch (mergeHealthStates keeps the newer
 * `seenAt`), so the ceiling on a real limit is one wasted launch per hour, and
 * the ceiling on a phantom one drops from ~60 hours to one.
 *
 * Scope: ACCOUNT-level windows only. Model-scoped rejections keep their
 * existing rule — the evidence for #11 is account-level (claw1 and claw2, both
 * `seven_day_overage_included`), a model-scoped bench degrades to the next rung
 * of the failover chain rather than costing the account, and shortening it here
 * would reverse fix A on speculation. Widen when a model-scoped phantom is
 * actually observed, not before.
 *
 * One has since been observed (#26) and the rule still stands, because ageing
 * the rejection out was the wrong remedy for it: a genuine model cap would
 * then cost one refused launch an hour, on the account the pool most wants to
 * avoid. The phantom is ended by evidence instead — a successful turn on the
 * model clears the record (shim), and a wholly exhausted pool spends its
 * unavoidable launch re-testing the oldest rejection (`overdueProbeAccount`),
 * which uses this constant only as the age past which a re-test is due.
 */
export const REJECTION_REVALIDATE_AFTER_MS = 60 * 60 * 1000;

/**
 * Whether a rejection may still be asserted from the observation we hold, or
 * whether it is old enough that the next launch should find out for itself.
 * Reset-LESS rejections are already bounded by their own TTL at the call sites;
 * this is the bound that reset-bearing ones never had.
 */
function rejectionStillAssertable(seenAt: number, nowMs: number): boolean {
  return nowMs - seenAt <= REJECTION_REVALIDATE_AFTER_MS;
}

const MODEL_WINDOW_PREFIX = "model:";

/**
 * Hour-scoped windows (`five_hour`) versus day-scoped ones (`seven_day`,
 * `seven_day_overage_included`). Matched on the key's own unit segment because
 * the counts are spelled as words, not digits.
 *
 * The distinction governs bare warnings.
 * Observed telemetry (both accounts,
 * every observation held since 21 Jul 2026) shows the 5-hour window arriving
 * with a status and a reset time and NEVER a utilization number, while the
 * weekly windows carry a percentage — so a rule that waits for a number can
 * never fire on the session limit. A warning on an hour-scoped window is also
 * a genuine cliff (it resets in hours, not days), whereas the weekly window
 * warns from ~0.3 and would flap.
 */
const SHORT_WINDOW_PATTERN = /(^|_)hours?(_|$)/;

export function isShortWindow(window: string): boolean {
  return SHORT_WINDOW_PATTERN.test(window);
}

/**
 * Whether a window key names a real provider period (`five_hour`,
 * `seven_day`, `seven_day_overage_included`) as opposed to `unknown` — the
 * catch-all the shim writes when a limit event arrives with no recognisable
 * rateLimitType.
 *
 * The distinction matters for reset-less rejections. A live case: a
 * Fable-only 429 landed as `unknown:rejected` with no reset stamp. Treating
 * that as an account-level exhaustion would strand the whole account for a
 * limit that only applied to one model. A named period window carries no such
 * ambiguity — it says which account-level window refused.
 */
const PERIOD_WINDOW_PATTERN = /(^|_)(minutes?|hours?|days?|weeks?|months?)(_|$)/;

export function isPeriodWindow(window: string): boolean {
  return PERIOD_WINDOW_PATTERN.test(window);
}

/**
 * Whether a window measures consumption against allowance PLUS purchased
 * spill-over (`seven_day_overage_included`) rather than the allowance itself.
 *
 * The two diverge widely — 0.96 against 0.75 on one live account — and they
 * answer different questions. "96% of the way through the money I am willing
 * to spend" is a budget fact; "75% of the way through my quota" is a capacity
 * fact. Only the second is a reason for the pool to move work off an account,
 * so utilization on an overage window does not rotate by itself (#14).
 */
export function isOverageWindow(window: string): boolean {
  return /overage/i.test(window);
}

/** Day/week/month-scale quota windows use the optional weekly threshold. */
/**
 * The window a record describes regardless of which source wrote it: the
 * usage poll keys its records `usage:<window>` beside the shim's `<window>`
 * so the two never overwrite each other, and the two describe one limit.
 */
export function logicalWindowKey(window: string): string {
  return window.startsWith("usage:") ? window.slice("usage:".length) : window;
}

export function isLongQuotaWindow(window: string): boolean {
  return /(^|_)(days?|weeks?|months?)(_|$)/.test(window) && !isOverageWindow(window);
}

/**
 * Tolerant warning test. `status` is CLI-internal and undocumented, so match
 * the family (`allowed_warning`, and any future `*_warning`) rather than one
 * exact string — same philosophy as the shim's parsing.
 */
export function isWarningStatus(status: string): boolean {
  return /warning/i.test(status);
}

/**
 * Trust ceiling for a reset-bearing window (one carrying a future `resetsAt`).
 * We honour such a window until its own reset regardless of how old its
 * observation is — but no further than this. 8 days = the weekly cap plus a
 * day of slack. A window dropped BY this cap (rather than by its own reset
 * passing) is the alarm case: its `resetsAt` is implausibly far out, which
 * means clock skew or a `resetsAt` parse bug, and we log it distinctly.
 */
export const MAX_RESET_HORIZON_MS = 8 * 24 * 60 * 60 * 1000;

/**
 * How long a reset-LESS rejection blocks, by the period of the window that
 * refused.
 *
 * The block is a guess at "how long until this limit lifts", and one flat hour
 * was the wrong guess for half the windows: right for `five_hour`, badly wrong
 * for the weekly ones, where the real reset can be days out. The account came
 * back at +1h, the pool returned home to a still-limited account, and the turn
 * failed again — so the pool read as not rotating at all (#10).
 *
 * Day-scoped windows therefore block for longer, but deliberately nowhere near
 * their real period: over-benching a recovered account costs live capacity, and
 * a rejection we hold no reset stamp for is exactly the case we are least sure
 * about. Six hours trades roughly six wasted launches a day down to one, while
 * staying an order of magnitude short of the 8-day reset horizon. A fresh
 * observation still displaces it at any time — the block ends on evidence, not
 * only on the clock.
 */
export const PERIOD_RESET_LESS_BLOCK_MS = 6 * 60 * 60 * 1000;

export function resetLessBlockMs(window: string): number {
  return isShortWindow(window) ? MODEL_REJECTED_TTL_MS : PERIOD_RESET_LESS_BLOCK_MS;
}

/**
 * Is this window the account's own allowance, rather than purchased spill-over?
 *
 * `five_hour` and `seven_day` measure the subscription allowance itself, and
 * that allowance is ACCOUNT-wide: when it runs out, the account serves nothing.
 * `seven_day_overage_included` measures a spend budget on top of it, which
 * behaves differently — see the note on `windowAppliesToModel`.
 */
function isAllowanceWindow(window: string): boolean {
  return isPeriodWindow(window) && !isOverageWindow(window);
}

/**
 * Does a window's recorded model (if it has one) apply to this request?
 *
 * A window with no model is legacy or unattributable and stays account-wide,
 * exactly as before 1.7.5. A window that names a model asserts nothing about
 * any other model — including a request that names none, where we cannot show
 * it applies and so must not bench the account (#12).
 *
 * #12's live evidence was an account carrying `seven_day_overage_included:
 * rejected` that kept serving a different model fine, and the scoping was
 * applied to every named period window on the strength of it. That overshot.
 * Measured on claw1, 2026-09-01 (#19): `seven_day: rejected` stamped
 * `claude-sonnet-5`, and `claude-opus-5` requests to the same account came
 * back "You've hit your weekly limit · resets 8pm (UTC)". The classifier
 * called that account `ok` for opus, the pool kept electing it as home, and
 * every non-interactive lane died on "All models failed" while the other
 * account sat idle.
 *
 * So the stamp is scoped by what the window MEASURES, not by whether it has a
 * model: on an allowance window the model records what tripped the limit, not
 * what the limit covers. Erring account-wide is also the safe direction — an
 * over-benched account costs capacity the pool can route around, while an
 * under-benched one costs the turn outright, and any fresh `allowed`
 * observation displaces the bench immediately.
 */
function windowAppliesToModel(
  window: string,
  w: { model?: string },
  requestedWindowKey?: string,
): boolean {
  if (isAllowanceWindow(window)) return true;
  if (w.model === undefined) return true;
  if (requestedWindowKey === undefined) return false;
  return modelWindowKey(w.model) === requestedWindowKey;
}

/**
 * The credential verdict for an account, or undefined when its login is not
 * known-broken (never observed, or explicitly cleared by observed success).
 *
 * Split out so the pool's "is EVERY member credential-broken?" check can ask
 * the same question the classifier asks, rather than re-deriving it from a
 * verdict that quota rules may have already overwritten.
 */
export function credentialFailureFor(
  state: AccountHealthState | undefined,
  nowMs: number,
): AccountHealth | undefined {
  const credential = state?.credential;
  if (!credential || credential.status !== "failed") return undefined;
  const age = Math.max(0, nowMs - credential.seenAt);
  const ageText = age < 90 * 60000 ? `${Math.round(age / 60000)}m` : `${Math.round(age / 3600000)}h`;
  const detail = credential.reason ? `: ${credential.reason}` : "";
  // #221: an organisation denial is decided before the age is looked at. It
  // has no hard-exclusion window and no "unverified" stage: nothing the pool
  // can observe on its own says the organisation changed its mind, and the
  // re-test that `credential_unverified` invites is exactly the automatic
  // launch this cause must not get. No `resumeAt`: there is no time at which
  // it ends.
  if (isOrgAccessDenial(credential)) {
    const deniedAt = orgDenialSeenAt(credential) ?? credential.seenAt;
    if (deniedAt === credential.seenAt) {
      return {
        verdict: "credential_failed",
        observedAt: deniedAt,
        orgAccessDenied: true,
        reason:
          `the Claude CLI reported ${ageText} ago that this account's organization has disabled ` +
          `Claude subscription access for Claude Code${detail} — ${ORG_ACCESS_DENIED_REMEDY}`,
      };
    }
    // The login has failed again since, for another reason. The denial still
    // stands (a failure is not a success), but `reason` and `seenAt` now
    // describe the later failure, so the two are told apart: the denial with
    // its own time, then what happened after and what that may need.
    const deniedAge = Math.max(0, nowMs - deniedAt);
    const deniedAgeText =
      deniedAge < 90 * 60000 ? `${Math.round(deniedAge / 60000)}m` : `${Math.round(deniedAge / 3600000)}h`;
    return {
      verdict: "credential_failed",
      observedAt: deniedAt,
      orgAccessDenied: true,
      reason:
        `the Claude CLI reported ${deniedAgeText} ago that this account's organization has disabled ` +
        `Claude subscription access for Claude Code — ${ORG_ACCESS_DENIED_REMEDY}. ` +
        `Its login was also rejected ${ageText} ago${detail}, so it may need \`multi-clawd login\` ` +
        `before the probe can succeed`,
    };
  }
  if (age <= CREDENTIAL_FAILED_TTL_MS) {
    return {
      verdict: "credential_failed",
      resumeAt: credential.seenAt + CREDENTIAL_FAILED_TTL_MS,
      reason: `login rejected by the Claude CLI ${ageText} ago${detail} — re-authenticate this account`,
    };
  }
  // Past the hard exclusion, but nothing has shown the login works again: the
  // failure is still the latest evidence, so it is reported, not forgotten.
  return {
    verdict: "credential_unverified",
    observedAt: credential.seenAt,
    reason:
      `login rejected by the Claude CLI ${ageText} ago${detail} and not proven since — ` +
      `re-authenticate, or prove it with \`multi-clawd doctor --probe\``,
  };
}

/**
 * What to do about an organisation denial (#221). Never "log in again", and
 * never a promise that the pool will carry on by itself.
 */
export const ORG_ACCESS_DENIED_REMEDY =
  "ask the organization's admin to enable access, then prove it with `multi-clawd doctor --probe`; " +
  "logging in again does not lift this";

/**
 * The members whose organisation has disabled subscription access (#221), in
 * pool order. Non-empty means the pool is HELD: the launch path raises an
 * alert and throws instead of selecting, and the direct-route loop leaves the
 * profile order alone. Kept apart from `choosePoolAccount` on purpose — that
 * function answers "who is healthiest", and the hold is the decision not to
 * ask.
 */
export function orgAccessDeniedMembers<T extends { health: Pick<AccountHealth, "orgAccessDenied"> }>(
  members: readonly T[],
): T[] {
  return members.filter((m) => m.health.orgAccessDenied === true);
}

/**
 * The billing verdict for an account, or undefined when it is not inside a
 * billing cooldown (never refused, refused longer than BILLING_REFUSED_TTL_MS
 * ago, or explicitly cleared by observed success) (#126).
 */
export function billingRefusalFor(
  state: AccountHealthState | undefined,
  nowMs: number,
): AccountHealth | undefined {
  const billing = state?.billing;
  if (!billing || billing.status !== "refused") return undefined;
  const age = Math.max(0, nowMs - billing.seenAt);
  if (age > BILLING_REFUSED_TTL_MS) return undefined;
  const detail = billing.reason ? ` (${billing.reason})` : "";
  return {
    verdict: "billing_refused",
    resumeAt: billing.seenAt + BILLING_REFUSED_TTL_MS,
    observedAt: billing.seenAt,
    reason:
      `billing refused by the provider ${Math.round(age / 60000)}m ago${detail} — ` +
      `top up or fix billing for this account; it is retried automatically after the cooldown`,
  };
}

/**
 * Key prefix of the usage poll's windows. Mirrors usage-poll.ts's
 * USAGE_WINDOW_PREFIX (that module imports this one, so it is not imported
 * back); a test pins the two together.
 */
const POLL_WINDOW_PREFIX = "usage:";

/**
 * The last time the Claude CLI's login for this account is known to have been
 * accepted (epoch ms): an explicit "ok" credential record, or a window the
 * shim recorded from a CLI turn — those are only ever written from a response
 * the API sent back to an authenticated request. Undefined while a credential
 * failure is outstanding: evidence from before a failure proves nothing after
 * it.
 *
 * The usage poll's `usage:` windows are excluded on purpose. The poll
 * authenticates with the token in `.credentials.json`, which on a split store
 * is a different copy from the one the CLI reads, so its success says nothing
 * about the CLI's credential.
 */
export function lastAuthSuccessAt(state: AccountHealthState | undefined): number | undefined {
  if (!state || state.credential?.status === "failed") return undefined;
  let latest = state.credential?.status === "ok" ? state.credential.seenAt : undefined;
  for (const [key, w] of Object.entries(state.windows ?? {})) {
    if (key.startsWith(POLL_WINDOW_PREFIX)) continue;
    if (typeof w.seenAt === "number" && (latest === undefined || w.seenAt > latest)) latest = w.seenAt;
  }
  return latest;
}

export function classifyAccountHealth(
  state: AccountHealthState | undefined,
  options: HealthOptions,
  nowMs: number,
  requestedModel?: string,
): AccountHealth {
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const generalThreshold = options.utilizationThreshold ?? DEFAULT_UTILIZATION_THRESHOLD;

  if (!state) return { verdict: "no_data" };

  // Credential health outranks every quota rule (#8). An account whose OAuth
  // session the CLI has definitively rejected cannot serve ANY model at ANY
  // utilization, so this is checked before the windows are even read — the bug
  // was precisely that quota `allowed` kept re-electing a dead login. Past
  // CREDENTIAL_FAILED_TTL_MS it softens to `credential_unverified` (a re-test
  // candidate) but never back to a quota verdict; only an explicit clear
  // (successful launch, live probe, re-auth) writes an "ok" record and ends it.
  const credentialFailure = credentialFailureFor(state, nowMs);
  if (credentialFailure) return credentialFailure;

  // A billing refusal (#126) also outranks every quota rule: the provider will
  // not bill this account for ANY model, so a healthy window proves nothing.
  // Behind the credential check because a dead login cannot even be billed,
  // and the two send the operator to different fixes.
  const billingRefusal = billingRefusalFor(state, nowMs);
  if (billingRefusal) return billingRefusal;

  // Canonicalised so a window written under `clawd/claude-fable-5` still gates
  // a read requested as `anthropic/claude-fable-5` or bare `claude-fable-5`.
  const requestedWindowKey =
    requestedModel !== undefined ? modelWindowKey(requestedModel) : undefined;

  let worst: AccountHealth = { verdict: "ok" };
  // Whether ANY window still carries live evidence. The whole-account `no_data`
  // gate now derives from this, NOT from a blanket updatedAt staleness: an
  // account idle >6h must stay binding while it holds a live reset-bearing
  // window (weekly / model cap that has not yet reset).
  let hasLiveEvidence = false;
  // Highest utilization seen on a spill-over window we declined to rotate on,
  // and on the real-quota windows, so the advisory can quote both (#14).
  let overageUtilization: number | undefined;
  let quotaUtilization: number | undefined;
  // Freshest numbered record per logical window (`usage:seven_day` and
  // `seven_day` are the same window from two sources), for the headroom
  // figure selection ranks near-limit members by (#93).
  const freshestByWindow = new Map<string, { utilization: number; seenAt: number }>();
  for (const [window, w] of Object.entries(state.windows)) {
    const resetMs = typeof w.resetsAt === "number" ? w.resetsAt * 1000 : undefined;
    // Reset-bearing = carries a still-future reset. Trusted until that reset
    // regardless of how old the observation is (resets are day-scale, so a 6h
    // idle must not discard a weekly window that has days left to run).
    const resetBearing = resetMs !== undefined && resetMs > nowMs;

    // Bound that trust: a reset-bearing window older than the 8-day horizon is
    // dropped anyway. Reaching the cap (rather than the reset passing) means an
    // implausibly distant resetsAt — clock skew or a parse bug — so alarm on it.
    if (resetBearing && nowMs - w.seenAt > MAX_RESET_HORIZON_MS) {
      console.warn(
        `[multi-clawd] health: window ${window} on ${state.accountId} exceeded 8d ` +
          `reset-horizon cap (resetsAt=${new Date(resetMs).toISOString()}) — ` +
          `possible clock skew / resetsAt parse bug`,
      );
      continue;
    }

    // Model-scoped windows (v0.3.6, written from reactive 429 limit errors)
    // gate only requests for that model — exhausted-for-fable must not stop
    // this account serving opus. They age by their OWN rules (resetsAt, or the
    // MODEL_REJECTED_TTL_MS when reset-less) — NOT the account-level
    // staleAfterMs. Handled before the generic freshness gate so a pool config
    // with staleAfterMs < MODEL_REJECTED_TTL_MS cannot discard a model window
    // that its own TTL still says is binding.
    if (window.startsWith(MODEL_WINDOW_PREFIX)) {
      const modelFresh = resetBearing || nowMs - w.seenAt <= MODEL_REJECTED_TTL_MS;
      if (!modelFresh) continue;
      hasLiveEvidence = true;
      // Canonicalise the STORED key too, not just the requested one: the
      // account-selection path (index.ts readHealthState → classify) reads raw
      // disk state without going through mergeHealthStates, so a legacy
      // stock-v0.3.6 prefixed key (`model:clawd/claude-fable-5`) must still
      // match here or it silently stops gating on that path post-upgrade.
      // A family-wide rejection gates every version of the family, not only
      // the version it happened to be recorded on (#26).
      if (requestedModel === undefined || !modelWindowApplies(window, w, requestedModel)) continue;
      if (w.status !== "rejected") continue;
      if (resetMs !== undefined) {
        // NOT bounded by REJECTION_REVALIDATE_AFTER_MS, deliberately — see the
        // constant's note. #11 is evidenced on account-level windows only, and
        // a model-scoped bench degrades to the next rung of the failover chain
        // rather than costing the whole account. Re-validating here would also
        // reverse fix A's earned behaviour (a model cap resetting in 2 days must
        // survive an idle account) on no evidence. The 8-day horizon cap above
        // remains the bound.
        if (resetMs > nowMs) {
          return {
            verdict: "exhausted",
            resumeAt: resetMs,
            observedAt: w.seenAt,
            reason: `${requestedModel} limit rejected until ${new Date(resetMs).toISOString()}`,
          };
        }
        continue; // reset passed — not binding
      }
      return {
        verdict: "exhausted",
        resumeAt: w.seenAt + MODEL_REJECTED_TTL_MS,
        observedAt: w.seenAt,
        reason: `${requestedModel} limit hit ${Math.round((nowMs - w.seenAt) / 60000)}m ago (no reset time; TTL block)`,
      };
    }

    // Reset-less account windows keep the existing TTL/decay: aged out by
    // staleAfterMs to no positive evidence. Reset-bearing windows never age
    // out here.
    //
    // A reset-less period REJECTION ages by its own block instead (#10), for
    // the same reason model windows do: the generic freshness gate runs first,
    // so a pool configured with a staleAfterMs shorter than the block would
    // discard the rejection while its own rule still says the account is
    // limited — silently reinstating the bug the block exists to fix.
    const ownBlockMs =
      w.status === "rejected" && resetMs === undefined && isPeriodWindow(window)
        ? resetLessBlockMs(window)
        : 0;
    const fresh = resetBearing || nowMs - w.seenAt <= Math.max(staleAfterMs, ownBlockMs);
    if (!fresh) continue;
    hasLiveEvidence = true;

    // Account-level windows gate every model — but only NAMED period windows
    // are account-level. `unknown` is where a limit event with no recognisable
    // type lands, and a real one of those was a Fable-only 429; exhausting the
    // account on it strands every other model behind a one-model limit. The
    // reset-less branch below has said so since 1.7.2 — carrying a reset stamp
    // does not make the same event mean something different, so the two
    // branches share the guard.
    // ... and only while the observation is recent enough to still be asserting
    // something about now (#11). Without this bound one rejection benched a
    // healthy account for the whole 60 hours its `resetsAt` claimed.
    if (
      w.status === "rejected" &&
      resetBearing &&
      isPeriodWindow(window) &&
      // Scoped to the model that earned it on a spill-over window (#12); an
      // allowance window is account-wide whatever model tripped it (#19).
      windowAppliesToModel(window, w, requestedWindowKey) &&
      rejectionStillAssertable(w.seenAt, nowMs)
    ) {
      return {
        verdict: "exhausted",
        resumeAt: resetMs,
        observedAt: w.seenAt,
        reason: `${window} rejected until ${new Date(resetMs!).toISOString()}`,
      };
    }
    // A rejection carrying NO reset time used to be ignored entirely — the one
    // record that says "this account just refused a turn" fell through every
    // branch because the field we keyed on was absent. Bind it for the same TTL
    // the model-scoped path uses: long enough to stop hammering a limited
    // account, short enough to re-probe within the hour. Freshness is already
    // established above, so this cannot resurrect an ancient rejection.
    //
    // Named period windows only. `unknown:rejected` stays non-binding: it is
    // where a limit event with no recognisable type lands, and a real one of
    // those was a Fable-only 429 — exhausting the account on it would strand
    // every other model behind a one-model limit.
    if (
      w.status === "rejected" &&
      resetMs === undefined &&
      isPeriodWindow(window) &&
      windowAppliesToModel(window, w, requestedWindowKey) &&
      // The block ends when the BLOCK says so. It used to end whenever the
      // generic staleness gate happened to drop the window, so the bench ran
      // for `staleAfterMs` (6h by default) while `resumeAt` advertised one
      // hour — the duration was an accident of an unrelated knob and the time
      // we reported was not the time we honoured. Now the two agree, and each
      // window's period sets its own (#10).
      nowMs - w.seenAt <= resetLessBlockMs(window)
    ) {
      return {
        verdict: "exhausted",
        resumeAt: w.seenAt + resetLessBlockMs(window),
        observedAt: w.seenAt,
        reason: `${window} rejected ${Math.round((nowMs - w.seenAt) / 60000)}m ago (no reset time; ${Math.round(resetLessBlockMs(window) / 3600000)}h block)`,
      };
    }
    // A day/week/month period is a long quota window. Paid overage remains
    // governed by the general threshold when rotateOnOverage is enabled (#14).
    const threshold = isLongQuotaWindow(window)
      ? options.weeklyUtilizationThreshold ?? generalThreshold
      : generalThreshold;
    if (
      typeof w.utilization === "number" &&
      w.utilization >= threshold &&
      // A passed reset voids the observation: that utilization belonged to the
      // previous cycle. Reset-bearing windows are always current; reset-less
      // (resetMs === undefined) windows count on freshness alone.
      (resetBearing || resetMs === undefined)
    ) {
      // The one branch that had no window filter while both its siblings did,
      // so spill-over consumption crossed the same threshold as real quota and
      // drove routing (#14). Record it instead of acting on it; the owner is
      // asked once the loop knows whether real quota agreed.
      if (isOverageWindow(window) && !options.rotateOnOverage) {
        overageUtilization = Math.max(overageUtilization ?? 0, w.utilization);
      } else if (worst.verdict === "ok") {
        worst = {
          verdict: "near_limit",
          reason: `${window} utilization ${w.utilization} >= ${threshold}`,
        };
      }
    }
    if (!isOverageWindow(window) && typeof w.utilization === "number") {
      quotaUtilization = Math.max(quotaUtilization ?? 0, w.utilization);
    }
    if (
      typeof w.utilization === "number" &&
      (resetBearing || resetMs === undefined) &&
      (!isOverageWindow(window) || options.rotateOnOverage)
    ) {
      const logical = logicalWindowKey(window);
      const seen = freshestByWindow.get(logical);
      if (!seen || w.seenAt > seen.seenAt) freshestByWindow.set(logical, { utilization: w.utilization, seenAt: w.seenAt });
    }
    // Numberless warning on a short window: the only signal the 5-hour session
    // limit ever gives before it bites. Deliberately narrow —
    // - short windows only: the weekly warns from ~0.3 and would flap;
    // - no utilization: when a number IS reported, trust the number, so a
    //   warning at 50% does not rotate just because it is a warning;
    // - same passed-reset void as the utilization branch above: a warning from
    //   a window that has since reset describes the previous cycle.
    if (
      worst.verdict === "ok" &&
      typeof w.utilization !== "number" &&
      isShortWindow(window) &&
      isWarningStatus(w.status) &&
      (resetBearing || resetMs === undefined)
    ) {
      worst = {
        verdict: "near_limit",
        reason: `${window} reported ${w.status} with no utilization — short window, treated as near-limit`,
      };
    }
  }
  // No live reset-bearing window and every reset-less window is stale: nothing
  // to act on. Treated as healthy — we only ever rotate on positive evidence.
  if (worst.verdict === "ok" && !hasLiveEvidence) return { verdict: "no_data" };
  let utilization: number | undefined;
  for (const { utilization: u } of freshestByWindow.values()) {
    utilization = utilization === undefined ? u : Math.max(utilization, u);
  }
  if (utilization !== undefined) worst = { ...worst, utilization };
  // Ask only when the answer would actually change something: spill-over is
  // nearly spent AND real quota is not, so the pool is staying put on a
  // judgement the owner may want made differently. If real quota is also over
  // threshold the pool has already rotated and there is nothing to ask.
  if (worst.verdict === "ok" && overageUtilization !== undefined) {
    const pct = (n: number) => `${Math.round(n * 100)}%`;
    worst = {
      ...worst,
      overageAdvisory:
        `paid overage is ${pct(overageUtilization)} spent while real quota is at ` +
        `${quotaUtilization !== undefined ? pct(quotaUtilization) : "an unreported level"} — ` +
        `not rotating on spill-over alone. Set pool.rotateOnOverage: true to rotate on it, ` +
        `or leave it to keep using the overage you have paid for.`,
    };
  }
  return worst;
}

export interface WindowUsage {
  /** Raw window key as recorded by the shim (e.g. `seven_day`). */
  window: string;
  /** 0..1 fraction of the window consumed. */
  utilization: number;
  /** Epoch ms when the window resets, when the provider sent one. */
  resetsAt?: number;
}

/**
 * Live utilization per window, for display (`explain` / `doctor`). Applies the
 * SAME liveness rules as classifyAccountHealth so the numbers shown are the
 * numbers rotation acts on: a passed reset voids the observation (that
 * utilization belonged to the previous cycle), reset-less windows age out by
 * staleAfterMs, and windows beyond the 8-day reset horizon are dropped.
 * Model-scoped and utilization-less windows are omitted — this is a usage
 * readout, not a health verdict (rejections already surface via the verdict).
 */
export function summarizeWindowUsage(
  state: AccountHealthState | undefined,
  options: HealthOptions,
  nowMs: number,
): WindowUsage[] {
  if (!state) return [];
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const usage: WindowUsage[] = [];
  for (const [window, w] of Object.entries(state.windows)) {
    if (window.startsWith(MODEL_WINDOW_PREFIX)) continue;
    if (typeof w.utilization !== "number") continue;
    const resetMs = typeof w.resetsAt === "number" ? w.resetsAt * 1000 : undefined;
    const resetBearing = resetMs !== undefined && resetMs > nowMs;
    if (resetBearing && nowMs - w.seenAt > MAX_RESET_HORIZON_MS) continue;
    // A passed reset voids the utilization; reset-less counts on freshness alone.
    if (resetMs !== undefined && !resetBearing) continue;
    if (!resetBearing && nowMs - w.seenAt > staleAfterMs) continue;
    usage.push({ window, utilization: w.utilization, resetsAt: resetMs });
  }
  // Longest window first: the weekly number is the one that matters most.
  return usage.sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0));
}

/** One pool member as the selectors see it. */
export interface PoolVerdict {
  id: string;
  verdict: HealthVerdict;
  /** Future reset of the live seven_day window, epoch ms. */
  sevenDayResetsAt?: number;
  /** When the evidence behind an `exhausted` verdict was observed (epoch ms). */
  observedAt?: number;
  /**
   * Highest fresh in-window utilization (#93), from `AccountHealth.utilization`.
   * Only read among `near_limit` members, where the lowest serves; absent means
   * the member carries no usable number and keeps pool order behind those that do.
   */
  utilization?: number;
  /** Spread strategy (#92): `served` launches inside the recent window. Absent = never served. */
  servedInWindow?: number;
  /** Spread strategy (#92): epoch ms of the newest served launch inside the window. */
  lastServedAt?: number;
}

export type PoolStrategy = "ordered" | "reset-aware" | "spread";

/** The manifest rejects invalid values; this guard also protects direct callers. */
export function poolStrategy(value: unknown): PoolStrategy {
  return value === "reset-aware" || value === "spread" ? value : "ordered";
}

export function sevenDayReset(state: AccountHealthState | undefined, options: HealthOptions, nowMs: number): number | undefined {
  const usage = summarizeWindowUsage(state, options, nowMs);
  return (usage.find((w) => w.window === "usage:seven_day" && w.resetsAt !== undefined)
    ?? usage.find((w) => w.window === "seven_day" && w.resetsAt !== undefined))?.resetsAt;
}

/**
 * Pick the account that should serve the next turn. Ordered mode keeps the
 * original pool-order choice byte-for-byte; reset-aware mode orders `ok`
 * members by their live weekly reset before no-data and near-limit members;
 * spread mode (#92) places the launch on the usable (`ok` or `no_data`)
 * member with the fewest recent served launches, least recently served
 * first on a tie, pool order on a full tie — and without any usable member
 * answers exactly as ordered does. With no usable member in any mode, the
 * near-limit member with the most headroom serves (#93, see
 * `nearLimitWithMostHeadroom`). No mode chooses exhausted, billing-refused
 * (#126) or credential-broken members. Undefined when nothing is usable — the
 * caller must not override anything then.
 *
 * `credential_failed` is unusable in the strongest sense: an exhausted account
 * would at least authenticate, so it stays behind near-limit as a last resort,
 * whereas a rejected login cannot serve a single token. It is therefore in
 * neither pass here. `credential_unverified` is not either: its latest
 * evidence is still a rejection, so it is a re-test (fallbackPoolAccount),
 * not a choice.
 */
export function choosePoolAccount(pool: PoolVerdict[], strategy: PoolStrategy = "ordered"): string | undefined {
  if (strategy === "reset-aware") {
    let best: PoolVerdict | undefined;
    for (const member of pool) {
      if (member.verdict !== "ok") continue;
      if (!best || (member.sevenDayResetsAt !== undefined &&
        (best.sevenDayResetsAt === undefined || member.sevenDayResetsAt < best.sevenDayResetsAt))) best = member;
    }
    // Only an `ok` member with a live weekly reset can outrank pool order.
    // Without one, reset-aware answers exactly as ordered does.
    if (best?.sevenDayResetsAt !== undefined) return best.id;
  }
  if (strategy === "spread") {
    // Near-limit members are never spread onto: placing a fresh session on
    // an account about to hand over would only move the queue there.
    let best: PoolVerdict | undefined;
    for (const member of pool) {
      if (member.verdict !== "ok" && member.verdict !== "no_data") continue;
      if (!best || spreadBefore(member, best)) best = member;
    }
    if (best) return best.id;
  }
  const usable = pool.find((a) => a.verdict === "ok" || a.verdict === "no_data");
  if (usable) return usable.id;
  return nearLimitWithMostHeadroom(pool)?.id;
}

/**
 * Strict "a has more headroom than b" among near-limit members (#93). A lower
 * fresh utilization wins; a member with a number outranks one without, since
 * unknown headroom is not demonstrably more than known headroom; equal
 * numbers and two unknowns return false, which keeps pool order.
 */
export function headroomBefore(
  a: Pick<PoolVerdict, "utilization">,
  b: Pick<PoolVerdict, "utilization">,
): boolean {
  if (a.utilization === undefined) return false;
  if (b.utilization === undefined) return true;
  return a.utilization < b.utilization;
}

/**
 * The near-limit member to spend a launch on when nothing usable is left (#93).
 * Used to be the first near-limit member in pool order, which could land every
 * launch on an account at 99% while a sibling sat at 86%; the sibling's
 * headroom is the whole point of having it. Lowest fresh utilization first,
 * then members without a number, pool order within a tie. Never an exhausted
 * or credential-broken member: undefined when no member is near-limit.
 */
export function nearLimitWithMostHeadroom(pool: readonly PoolVerdict[]): PoolVerdict | undefined {
  let best: PoolVerdict | undefined;
  for (const member of pool) {
    if (member.verdict !== "near_limit") continue;
    if (!best || headroomBefore(member, best)) best = member;
  }
  return best;
}

/**
 * Whether EVERY member's login is known-broken. The one state where a pooled
 * launch has nothing to fall back to and must surface a hard auth error naming
 * re-authentication (#8) instead of relaunching a dead account down every rung.
 * Empty pools are never "all broken". `credential_unverified` does not count:
 * it is past its hard exclusion and due a re-test, and refusing it forever
 * would leave a pool whose logins were all fixed out-of-band refusing anyway.
 */
export function allCredentialFailed(pool: PoolVerdict[]): boolean {
  return pool.length > 0 && pool.every((a) => a.verdict === "credential_failed");
}

/**
 * The exhausted member most overdue a re-probe, if any is overdue at all (#26).
 *
 * A model-scoped rejection is honoured until the reset it quoted, however old
 * the observation — deliberately, because a model cap that resets in two days
 * must survive an idle account. The cost of that trust is a phantom: a limit
 * the provider lifted early stays on the books until the quoted reset, and
 * nothing re-tests it, because an exhausted account is never launched. One
 * live pool held such a record for four days on an account that was serving
 * the model through its own backend the whole time; with the home account
 * then genuinely limited, the pool read as wholly exhausted and every turn
 * was launched on home, refused, and surrendered to the host's chain.
 *
 * The launch is going to be spent regardless — a wholly exhausted pool still
 * launches, so that the failure is real and the chain moves on. So spend it
 * where it can also answer a question: on the account whose rejection is
 * oldest, provided it is older than the bound past which we already decline to
 * keep asserting an account-level rejection (REJECTION_REVALIDATE_AFTER_MS).
 * This costs no launch that would not have happened, and the bound keeps two
 * genuinely limited accounts from trading turns: a failed probe re-records the
 * rejection with a fresh observation, which takes that account out of the
 * running for the next hour.
 */
export function overdueProbeAccount(pool: PoolVerdict[], nowMs: number): string | undefined {
  let oldest: PoolVerdict | undefined;
  for (const a of pool) {
    if (a.verdict !== "exhausted" || a.observedAt === undefined) continue;
    if (nowMs - a.observedAt <= REJECTION_REVALIDATE_AFTER_MS) continue;
    if (!oldest || a.observedAt < oldest.observedAt!) oldest = a;
  }
  return oldest?.id;
}

/**
 * Last-resort account when nothing is usable: an exhausted member overdue a
 * re-probe if there is one (see `overdueProbeAccount`), then a member whose
 * rejected login is past its hard exclusion and due a re-test (a login fixed
 * out-of-band is found again here, and a successful turn clears the record;
 * one still dead re-records and is benched again), otherwise the first member
 * that can at least AUTHENTICATE, so an unusable-pool launch fails with the
 * real quota error (which the chain and the degrade ladder both understand)
 * rather than with an auth error from a dead login that a
 * healthier-credentialled member would not have produced. Falls back to the
 * home account when every member is credential-broken — the caller raises the
 * hard auth error in that case.
 *
 * `nowMs` is optional so callers that hold no evidence ages keep the previous
 * answer exactly.
 */
export function fallbackPoolAccount(pool: PoolVerdict[], nowMs?: number): string {
  const probe = nowMs === undefined ? undefined : overdueProbeAccount(pool, nowMs);
  if (probe) return probe;
  const retest = pool.find((a) => a.verdict === "credential_unverified");
  if (retest) return retest.id;
  // A billing-refused member (#126) authenticates, so it beats a dead login as
  // the last resort — the host classifies the billing error it produces and
  // fails the turn over — but it sits behind an exhausted member, whose block
  // may have lifted early; a refusal inside its cooldown will not have.
  return (
    pool.find((a) => a.verdict !== "credential_failed" && a.verdict !== "billing_refused") ??
    pool.find((a) => a.verdict !== "credential_failed") ??
    pool[0]
  ).id;
}

/**
 * The account a pooled-backend launch should run on. Unlike choosePoolAccount
 * this always answers: when the whole pool is exhausted an account is returned
 * anyway, so the launch fails for real and OpenClaw's reactive chain drops to
 * the next provider.
 */
export function pickPoolAccountForLaunch(pool: PoolVerdict[], nowMs?: number, strategy: PoolStrategy = "ordered"): string {
  return choosePoolAccount(pool, strategy) ?? fallbackPoolAccount(pool, nowMs);
}
