/**
 * Pure logic for the claude stream shim: chunk-safe line scanning, tolerant
 * parsing of the CLI's undocumented `rate_limit_event` records, and the
 * per-account health-state shape written for the steering hook to read.
 *
 * Tolerance is the design constraint: this format is CLI-internal (observed
 * fields differ between accounts/versions already), so unknown statuses,
 * window types, and missing fields must pass through without breaking.
 */

export interface RateLimitEvent {
  status: string;
  rateLimitType?: string;
  resetsAt?: number;
  utilization?: number;
  isUsingOverage?: boolean;
  /**
   * Compact JSON of the raw `rate_limit_info`, captured ONLY when the window
   * kind was unusable (missing or non-string `rateLimitType`), so the "unknown"
   * bucket carries an autopsy trail of what the CLI actually emitted. Quota
   * metadata, not secrets — no redaction, but capped at 512 chars.
   */
  rawInfo?: string;
}

export interface WindowHealth {
  status: string;
  resetsAt?: number;
  utilization?: number;
  isUsingOverage?: boolean;
  seenAt: number;
  /** Raw `rate_limit_info` JSON for windows whose kind could not be read. */
  rawInfo?: string;
  /**
   * The model that was running when this window was recorded, canonicalised.
   *
   * A named period window used to be keyed by `rateLimitType` alone, which
   * asserted the whole account was limited — but a rejection carries no
   * evidence that it applies beyond the model that earned it, and live state
   * disproved the assumption: an account holding
   * `seven_day_overage_included: rejected` kept serving a different model
   * fine (#12). Recording the model lets the reader scope the rejection to it.
   *
   * Absent on records written before 1.7.5, and on events the shim could not
   * attribute to a model; the reader treats those as account-wide, exactly as
   * before, so no migration is required.
   */
  model?: string;
  /**
   * Set on a `model:` window when the provider's refusal named a model FAMILY
   * rather than one version ("You've reached your Fable limit"). The limit
   * then covers every version of that family, so the reader gates on the
   * family instead of on the key's exact model id (#26). Absent means the
   * rejection is scoped to the one model the key names, as before.
   */
  family?: string;
}

/**
 * How long a window survives in the persisted state after its most recent
 * observation before pruning removes it. The reader (health.ts) now trusts a
 * reset-bearing window until its `resetsAt`, bounded by an 8-day horizon cap;
 * this 14-day prune sits DELIBERATELY beyond that cap so the merge-time prune
 * never removes a still-binding reset-bearing window before the reader has had
 * the chance to honour (or cap) it. Keep 14d > the reader's 8d cap if either
 * moves. Reset-less windows the reader ages out at ~6h are dead weight here.
 */
export const PRUNE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Grace period before a rejected window with a PASSED `resetsAt` is expired
 * from the persisted state. The reader (health.ts) already un-binds such a
 * window the moment its reset passes; this writer-side expiry makes the state
 * FILE self-heal too, instead of carrying a dead rejection for up to 14 days
 * (the generic prune horizon). Motivating incident: a 21 Jul 2026
 * post-reset deadlock — a `model:claude-fable-5` `status=rejected` record with
 * a passed reset sat in the state file indefinitely (a successful launch never
 * writes a per-model window, so nothing ever overwrote it) and an older
 * deployed reader kept pre-empting from it, costing the box its Anthropic tier
 * until manual state surgery. The grace absorbs clock skew between the box and
 * the reset timestamp so we never delete a rejection that is actually still
 * binding by the provider's clock.
 */
export const EXPIRED_REJECTED_GRACE_MS = 5 * 60 * 1000;

/** Longest compact-JSON snapshot of an unknown window we retain. */
const RAW_INFO_MAX_CHARS = 512;

/**
 * Runtime credential health (#8): whether the Claude CLI itself last accepted
 * or definitively rejected this account's login. A separate dimension from the
 * quota windows because it answers a different question — the windows say "how
 * much of this account is left", this says "can this account authenticate at
 * all". Quota `allowed` tells you nothing when the OAuth session is dead.
 *
 * `status: "ok"` records exist (rather than clearing by deleting the field)
 * because persistence is read-merge-write: a cleared field would lose the merge
 * to the stale `failed` record still on disk, resurrecting the exclusion the
 * clear was meant to end. Newer `seenAt` wins, same as the windows.
 */
export interface CredentialHealth {
  status: "failed" | "ok";
  /** Short human-readable failure detail (e.g. the CLI's auth error text). */
  reason?: string;
  /**
   * WHY the login is refused, when that changes what the pool may do (#221).
   * Stored as its own field, decided from the CLI's full text at the moment
   * it was seen, because `reason` is a capped excerpt: a classification that
   * had to be re-read from the excerpt would be lost whenever the wording sat
   * past the cap, and the pool would then treat the account as an ordinary
   * dead login and rotate to a sibling. Only on `failed` records.
   */
  cause?: CredentialFailureCause;
  /**
   * When the denial named by `cause` was itself observed, where that is not
   * `seenAt`: a later failure on the same account re-stamps `reason` and
   * `seenAt` but does not end the denial, so the denial's own time is kept
   * here. Absent on a record that IS the denial's observation.
   */
  causeSeenAt?: number;
  /**
   * On a `failed` record: when this account's login last SUCCEEDED, as far as
   * the record knows (the `seenAt` of the "ok" record it replaced). An "ok"
   * record is its own answer and does not carry the field. It is what lets a
   * merge tell a denial that still stands from one a success already ended,
   * in whatever order the records are folded.
   */
  lastOkAt?: number;
  seenAt: number;
}

/**
 * `org_access_disabled`: the Claude CLI reported that the account's
 * organisation has disabled Claude subscription access for Claude Code. That
 * can be an administrator's decision, so the pool does not work around it:
 * while a member carries this cause the pool launches nothing and says why
 * (health.ts `credentialFailureFor`, index.ts `prepareExecution`).
 */
export type CredentialFailureCause = "org_access_disabled";
export const ORG_ACCESS_DISABLED_CAUSE: CredentialFailureCause = "org_access_disabled";

/**
 * Billing health (#126): whether the provider last refused this account for
 * billing — the CLI's typed `error: "billing_error"` kind, produced for the
 * API's "credit balance is too low" refusal. A third dimension beside quota
 * and credential because the fix is a third thing: the account authenticates
 * (not a login problem) and no window reset will help (not a quota problem);
 * someone has to pay. Same explicit-"ok" rule as CredentialHealth, for the
 * same read-merge-write reason.
 */
export interface BillingHealth {
  status: "refused" | "ok";
  /** The CLI's typed error kind that produced the record. */
  kind?: string;
  /** Short diagnostic (the kind plus the CLI's text), capped. */
  reason?: string;
  seenAt: number;
}

export interface AccountHealthState {
  accountId: string;
  updatedAt?: number;
  windows: Record<string, WindowHealth>;
  credential?: CredentialHealth;
  billing?: BillingHealth;
}

export interface LineScanner {
  push(chunk: string): void;
  flush(): void;
}

/** Split a stream into lines, surviving lines that span chunk boundaries. */
export function createLineScanner(onLine: (line: string) => void): LineScanner {
  let buffer = "";
  return {
    push(chunk: string) {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        onLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    },
    flush() {
      if (buffer.length > 0) {
        onLine(buffer);
        buffer = "";
      }
    },
  };
}

/** Parse one stream line; undefined unless it is a usable rate_limit_event. */
export function parseRateLimitEvent(line: string): RateLimitEvent | undefined {
  if (!line.includes('"rate_limit_event"')) return undefined;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof record !== "object" || record === null) return undefined;
  const r = record as { type?: unknown; rate_limit_info?: unknown };
  if (r.type !== "rate_limit_event") return undefined;
  const info = r.rate_limit_info;
  if (typeof info !== "object" || info === null) return undefined;
  const i = info as Record<string, unknown>;
  if (typeof i.status !== "string" || i.status.length === 0) return undefined;
  const rateLimitType = typeof i.rateLimitType === "string" ? i.rateLimitType : undefined;
  const event: RateLimitEvent = {
    status: i.status,
    rateLimitType,
    resetsAt: typeof i.resetsAt === "number" ? i.resetsAt : undefined,
    utilization: typeof i.utilization === "number" ? i.utilization : undefined,
    isUsingOverage: typeof i.isUsingOverage === "boolean" ? i.isUsingOverage : undefined,
  };
  // We could not name this window. Snapshot the raw info so the "unknown"
  // bucket is diagnosable later instead of an opaque blank.
  if (rateLimitType === undefined) {
    event.rawInfo = JSON.stringify(info).slice(0, RAW_INFO_MAX_CHARS);
  }
  return event;
}

/**
 * Classify a state-file read error so the shim can tell a benign missing file
 * (ENOENT — silent fresh start) from a file that exists but could not be read
 * (permissions/IO). The latter deserves an operator-visible note and a
 * best-effort preserved copy for autopsy; a silently-erased state file is what
 * masked the seven_day disappearance. Anything non-ENOENT is "unreadable" — we
 * never assume "absent" from an ambiguous error, since that would resume the
 * silent-erase behaviour.
 */
export function classifyStateReadFailure(err: unknown): "absent" | "unreadable" {
  if (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENOENT"
  ) {
    return "absent";
  }
  return "unreadable";
}

/**
 * Tolerantly parse a persisted state file's contents. Undefined when the
 * JSON is unusable; individually malformed windows are dropped, not fatal.
 */
export function parseStoredState(raw: string): AccountHealthState | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const p = parsed as {
    accountId?: unknown;
    updatedAt?: unknown;
    windows?: unknown;
    credential?: unknown;
    billing?: unknown;
  };
  if (typeof p.windows !== "object" || p.windows === null) return undefined;
  const windows: Record<string, WindowHealth> = {};
  for (const [key, value] of Object.entries(p.windows as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const w = value as Record<string, unknown>;
    if (typeof w.status !== "string" || typeof w.seenAt !== "number") continue;
    windows[key] = {
      status: w.status,
      resetsAt: typeof w.resetsAt === "number" ? w.resetsAt : undefined,
      utilization: typeof w.utilization === "number" ? w.utilization : undefined,
      isUsingOverage: typeof w.isUsingOverage === "boolean" ? w.isUsingOverage : undefined,
      seenAt: w.seenAt,
      // Tolerant round-trip: keep a string rawInfo, drop anything else.
      rawInfo: typeof w.rawInfo === "string" ? w.rawInfo : undefined,
      model: typeof w.model === "string" ? w.model : undefined,
      family: typeof w.family === "string" ? w.family : undefined,
    };
  }
  // Tolerant round-trip of the credential record: a malformed one is dropped,
  // never fatal — same philosophy as individually malformed windows.
  let credential: CredentialHealth | undefined;
  if (typeof p.credential === "object" && p.credential !== null) {
    const c = p.credential as Record<string, unknown>;
    if ((c.status === "failed" || c.status === "ok") && typeof c.seenAt === "number") {
      credential = {
        status: c.status,
        reason: typeof c.reason === "string" ? c.reason : undefined,
        seenAt: c.seenAt,
      };
      // Only the one known cause, and only on a failure, survives the
      // round-trip; an unknown value is dropped like any malformed field.
      if (c.status === "failed" && c.cause === ORG_ACCESS_DISABLED_CAUSE) {
        credential.cause = ORG_ACCESS_DISABLED_CAUSE;
        if (typeof c.causeSeenAt === "number") credential.causeSeenAt = c.causeSeenAt;
      }
      if (c.status === "failed" && typeof c.lastOkAt === "number") credential.lastOkAt = c.lastOkAt;
    }
  }
  // Same tolerance for the billing record (#126).
  let billing: BillingHealth | undefined;
  if (typeof p.billing === "object" && p.billing !== null) {
    const b = p.billing as Record<string, unknown>;
    if ((b.status === "refused" || b.status === "ok") && typeof b.seenAt === "number") {
      billing = {
        status: b.status,
        kind: typeof b.kind === "string" ? b.kind : undefined,
        reason: typeof b.reason === "string" ? b.reason : undefined,
        seenAt: b.seenAt,
      };
    }
  }
  return {
    accountId: typeof p.accountId === "string" ? p.accountId : "unknown",
    updatedAt: typeof p.updatedAt === "number" ? p.updatedAt : undefined,
    windows,
    credential,
    billing,
  };
}

/**
 * Merge a previously persisted state (`disk`) with this invocation's state
 * (`live`): per window, the newer `seenAt` wins, so a five_hour-only turn can
 * no longer erase the last seven_day observation. `accountId` follows the
 * live process; the reader (health classification) still ages each window by
 * its own `seenAt` for near-limit decisions.
 *
 * Pruning is a separate, opt-in concern: pass `now` and windows whose newest
 * observation is older than `pruneAfterMs` are dropped so the file cannot grow
 * without bound. Pruning runs AFTER the merge, so a window is tested against
 * the horizon by its freshest `seenAt` (a new live obs rescues a stale disk
 * one). With no `now`, nothing is pruned — 2-arg callers behave as before.
 */
export function mergeHealthStates(
  disk: AccountHealthState,
  live: AccountHealthState,
  now?: number,
  pruneAfterMs: number = PRUNE_AFTER_MS,
): AccountHealthState {
  const merged: Record<string, WindowHealth> = { ...disk.windows };
  for (const [key, w] of Object.entries(live.windows)) {
    const existing = merged[key];
    if (!existing || w.seenAt >= existing.seenAt) merged[key] = w;
  }
  // Migrate legacy pre-canonicalisation model window keys (see
  // canonicalizeModelWindowKeys): stock v0.3.6 persisted `model:` windows under
  // the raw argv spelling, which would silently stop gating post-upgrade.
  const windows = canonicalizeModelWindowKeys(merged);
  if (now !== undefined) {
    for (const [key, w] of Object.entries(windows)) {
      if (now - w.seenAt > pruneAfterMs) {
        delete windows[key];
        continue;
      }
      // Writer-side expiry of spent rejections (see EXPIRED_REJECTED_GRACE_MS):
      // once a rejected window's reset has passed (plus grace), the record is
      // dead evidence — the reader ignores it, success can never overwrite it
      // (successful launches write no per-model window), and leaving it on disk
      // traps older readers and anyone doing state-file forensics.
      const resetMs = typeof w.resetsAt === "number" ? w.resetsAt * 1000 : undefined;
      if (
        w.status === "rejected" &&
        resetMs !== undefined &&
        now - resetMs > EXPIRED_REJECTED_GRACE_MS
      ) {
        delete windows[key];
      }
    }
  }
  // Credential record: newer `seenAt` wins, exactly like the windows — so a
  // clear ("ok") written by a later successful launch beats the stale "failed"
  // still on disk, and vice versa. An "ok" record is pruned by the same
  // retention horizon; a "failed" one never is, because dropping it would turn
  // an unresolved auth failure back into a clean bill of health with no
  // success in between. Only observed success ends it.
  let credential = disk.credential;
  if (
    live.credential &&
    (!credential ||
      live.credential.seenAt > credential.seenAt ||
      // A tie goes to the live record, as it always has — except that a
      // success does not end an organisation denial stamped the same instant
      // (#221). The denial wins a tie in both directions, here and in
      // reconcileOrgDenial, so the result is the same whichever is on disk.
      (live.credential.seenAt === credential.seenAt &&
        !(live.credential.status === "ok" && isOrgAccessDenial(credential))))
  ) {
    credential = live.credential;
  }
  // #221: the newer record wins as before, and then the organisation denial
  // either side knows about is settled against it (see reconcileOrgDenial).
  credential = reconcileOrgDenial(credential, credential === live.credential ? disk.credential : live.credential);
  if (
    now !== undefined &&
    credential?.status === "ok" &&
    now - credential.seenAt > pruneAfterMs
  ) {
    credential = undefined;
  }
  // Billing record (#126): newer `seenAt` wins, like the credential record.
  // Unlike a failed credential, a refusal IS pruned by the retention horizon:
  // the reader stops honouring it after BILLING_REFUSED_TTL_MS, so a 14-day-old
  // one is dead evidence whichever way it reads.
  let billing = disk.billing;
  if (live.billing && (!billing || live.billing.seenAt >= billing.seenAt)) {
    billing = live.billing;
  }
  if (now !== undefined && billing && now - billing.seenAt > pruneAfterMs) {
    billing = undefined;
  }
  const updatedAt = Math.max(disk.updatedAt ?? 0, live.updatedAt ?? 0);
  return {
    accountId: live.accountId,
    updatedAt: updatedAt > 0 ? updatedAt : undefined,
    windows,
    credential,
    billing,
  };
}


/**
 * Provider/account prefixes a model id may arrive with (`clawd/claude-fable-5`
 * from one lane, `anthropic/claude-fable-5` from another, bare `claude-fable-5`
 * from a third). All name the SAME cap, so they must key the same window.
 */
const MODEL_ID_PROVIDER_PREFIXES = [
  "clawd/",
  "claude-cli/",
  "anthropic/",
];

// Numbered pool-account prefixes (claw1/, claw2/, … clawN/). A regex so adding
// a new account to the pool is covered automatically — a hardcoded list that
// missed e.g. `claw4/` would silently stop canonicalising its model windows,
// reopening the cross-spelling gating hole for that account. `clawd/` (letter
// d, the pool alias) is deliberately NOT matched here — it stays explicit.
const CLAW_ACCOUNT_PREFIX_RE = /^claw\d+\//;

/**
 * Normalise a model id to its canonical bare form by stripping a known
 * provider/account prefix before the first `/`. Conservative: only known
 * prefixes are stripped; an unknown prefix (or a bare id) is left untouched.
 * Applied at BOTH write (`modelWindowKey`) and read (health.ts) so a spelling
 * mismatch cannot open a days-long silent gate hole now that model windows are
 * long-lived (survive to their `resetsAt`, not aged out at 6h).
 */
export function canonicalizeModelIdForWindow(modelId: string): string {
  const clawMatch = CLAW_ACCOUNT_PREFIX_RE.exec(modelId);
  if (clawMatch) return modelId.slice(clawMatch[0].length);
  for (const prefix of MODEL_ID_PROVIDER_PREFIXES) {
    if (modelId.startsWith(prefix)) return modelId.slice(prefix.length);
  }
  return modelId;
}

/** Window key for a model-scoped limit observation (v0.3.6, canonicalised). */
export function modelWindowKey(modelId: string): string {
  return `model:${canonicalizeModelIdForWindow(modelId)}`;
}

/**
 * Rewrite any `model:` window key to its canonical form, so state files written
 * by stock v0.3.6 (which keyed by the raw argv model, e.g.
 * `model:clawd/claude-fable-5`) keep gating after the canonicalisation fix
 * deploys. Without this, a legacy prefixed window carrying a days-away
 * `resetsAt` silently stops matching canonical reads on upgrade — a
 * migration-window regression of the exact class the fix closes. Collisions
 * (legacy + canonical both present) keep the newer `seenAt`.
 */
export function canonicalizeModelWindowKeys(
  windows: Record<string, WindowHealth>,
): Record<string, WindowHealth> {
  const out: Record<string, WindowHealth> = {};
  for (const [key, w] of Object.entries(windows)) {
    const canonicalKey = key.startsWith("model:")
      ? modelWindowKey(key.slice("model:".length))
      : key;
    const existing = out[canonicalKey];
    if (!existing || w.seenAt >= existing.seenAt) out[canonicalKey] = w;
  }
  return out;
}

const MODEL_FAMILY_RE = /^claude-([a-z]+)-/;

/**
 * The family a Claude model id belongs to (`claude-fable-5-1` → `fable`), or
 * undefined for anything that is not recognisably a Claude model id. Read off
 * the id rather than looked up, so a family shipped tomorrow needs no table.
 */
export function modelFamily(modelId: string): string | undefined {
  return MODEL_FAMILY_RE.exec(canonicalizeModelIdForWindow(modelId))?.[1];
}

/**
 * Whether a refusal covers the whole family of the model that was launched.
 *
 * The provider words the two cases differently: a version-scoped cap names the
 * version ("Fable 5 limit"), a family-wide one names only the family ("Fable
 * limit"). Observed on one account: the refusal named the family, and a launch
 * of the family's other version was refused identically seconds later while
 * the pool still believed that version was free (#26).
 *
 * Conservative in both directions: the name must be exactly the launched
 * model's family, so a refusal about anything else — another family, a
 * "weekly" limit — is never widened on a guess.
 */
export function limitFamilyFor(displayName: string, modelId: string): string | undefined {
  const family = modelFamily(modelId);
  if (!family) return undefined;
  return displayName.trim().toLowerCase() === family ? family : undefined;
}

const LIMIT_TEXT_RE = /reached your (.{1,40}?) limit/i;

/** The CLI's typed `api_error` for a spent subscription window (2.1.306 writer). */
const USAGE_LIMIT_API_ERROR = "usage_limit_reached";
/** The CLI's typed `error` kind for a dead login. */
const AUTH_FAILED_ERROR_KIND = "authentication_failed";
/** The CLI's typed `error` kind for a billing refusal (#126; 2.1.316+ writer). */
export const BILLING_REFUSAL_ERROR_KIND = "billing_error";

/** The fields of a stream record that the three error parsers read. */
interface ErrorRecordShape {
  type?: unknown;
  is_error?: unknown;
  subtype?: unknown;
  result?: unknown;
  error?: unknown;
  is_api_error_message?: unknown;
  api_error_status?: unknown;
  api_error?: unknown;
  message?: { content?: unknown };
}

function parseRecord(line: string): ErrorRecordShape | undefined {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof record !== "object" || record === null) return undefined;
  return record as ErrorRecordShape;
}

/**
 * Is this record a genuine error — as opposed to a successful result or model
 * output that merely QUOTES an error? `type: "error"`, `is_error: true`, an
 * `error…` subtype, or an `assistant` record the CLI flagged
 * `is_api_error_message` (its own `<synthetic>` notice, 2.1.306 writer).
 * One definition, shared by every error parser, so no record can be an error
 * to one of them and not to another.
 */
function isErrorRecord(r: ErrorRecordShape): boolean {
  return (
    r.type === "error" ||
    r.is_error === true ||
    (typeof r.subtype === "string" && r.subtype.startsWith("error")) ||
    (r.type === "assistant" && r.is_api_error_message === true)
  );
}

/**
 * Every location an error record can carry its message text: `result`, a
 * string-valued `error`, `error.message`, and — for the CLI's synthetic
 * assistant notice — the text blocks of `message.content`. Shared by every
 * error parser so that a wording one parser recognises in a field another
 * parser does not read can never make the same record two things at once
 * (#68 review: string `error` was read by the auth parser only).
 */
function errorRecordTexts(r: ErrorRecordShape): string[] {
  const texts: string[] = [];
  if (typeof r.result === "string") texts.push(r.result);
  if (typeof r.error === "string") texts.push(r.error);
  if (typeof r.error === "object" && r.error !== null) {
    const msg = (r.error as { message?: unknown }).message;
    if (typeof msg === "string") texts.push(msg);
  }
  if (r.type === "assistant" && r.is_api_error_message === true && Array.isArray(r.message?.content)) {
    for (const block of r.message.content as Array<{ type?: unknown; text?: unknown }>) {
      if (block && block.type === "text" && typeof block.text === "string") texts.push(block.text);
    }
  }
  return texts;
}

// ── transient provider errors (#68) ─────────────────────────────────────────
//
// Shapes below are taken from the Claude CLI's own stream-json writer (public
// npm package @anthropic-ai/claude-code, strings in the 2.1.306 build — not
// invented here). When a request fails after the CLI's own in-process retries,
// the CLI emits an `assistant` record whose `message.model` is `<synthetic>`
// and which carries, at the top level: `error` (the CLI's error kind:
// "overloaded" | "server_error" | "rate_limit" | "authentication_failed" |
// …), `is_api_error_message: true`, `api_error_status` (the HTTP status), and
// an optional typed `api_error` whose values include "usage_limit_reached"
// for a spent subscription window. The `result` record that ends the turn
// then carries `is_error: true` and the same `api_error_status`. While the CLI
// is still retrying it emits `system` records with `subtype: "api_retry"`,
// `attempt`, `max_retries`, `retry_delay_ms`, `error_status` and `error`.
//
// Wordings the CLI puts in the message text (same source):
//   529 after repeated overloads: "API Error: Repeated 529 Overloaded errors.
//        The API is at capacity — this is usually temporary. …"  (kind server_error)
//   5xx: "API Error: <status text>. This is a server-side issue, usually
//        temporary — try again in a moment."                       (kind server_error)
//   429 that is NOT a spent window: "API Error: Server is temporarily limiting
//        requests (not your usage limit) · …" or "API Error: Request rejected
//        (429) · …"                                                  (kind rate_limit)
//   429 spent window: "You've reached your <model> limit. …"        (kind rate_limit,
//        api_error "usage_limit_reached") — handled by parseModelLimitError.
//
// The platform's public error table (https://platform.claude.com/docs/en/api/errors)
// lists 429 rate_limit_error, 500 api_error, 504 timeout_error and 529
// overloaded_error, and describes 5xx/529 as transient to retry with backoff.

export type TransientErrorKind = "overloaded" | "server_error" | "rate_limit_transient";

export interface TransientApiError {
  kind: TransientErrorKind;
  /** HTTP status when the record carried one. */
  status?: number;
  /** Short diagnostic, message text truncated — never persisted. */
  text: string;
}

const TRANSIENT_TEXT_PATTERNS: ReadonlyArray<{ re: RegExp; kind: TransientErrorKind }> = [
  { re: /repeated 529 overloaded errors/i, kind: "overloaded" },
  { re: /overloaded_error/i, kind: "overloaded" },
  { re: /the api is at capacity/i, kind: "overloaded" },
  { re: /server-side issue, usually temporary/i, kind: "server_error" },
  { re: /temporarily limiting requests \(not your usage limit\)/i, kind: "rate_limit_transient" },
  { re: /request rejected \(429\)/i, kind: "rate_limit_transient" },
];

const TRANSIENT_TEXT_MAX_CHARS = 160;

/**
 * Recognise a provider-side TRANSIENT failure in the stream — an overload
 * (529), a server error (5xx) or a throttle 429 that is not a spent window —
 * as distinct from a reactive model limit (parseModelLimitError) and from an
 * auth failure (parseAuthFailure), both of which win when they match.
 *
 * Only genuine error records count: `type: "error"`, `is_error: true`, an
 * `error…` subtype, or an `assistant` record flagged `is_api_error_message`.
 * A successful result quoting any of this text must not trigger. Nothing here
 * is recorded against the account: a transient says nothing about its quota.
 */
export function parseTransientApiError(line: string): TransientApiError | undefined {
  // Cheap pre-filter, performance only: must cover every path below.
  if (
    !/("error"|is_error|api_error_status|overloaded|server-side|temporarily limiting|request rejected|at capacity)/i.test(
      line,
    )
  ) {
    return undefined;
  }
  const r = parseRecord(line);
  if (!r || !isErrorRecord(r)) return undefined;

  // A spent window, a dead login or a billing refusal (#126) is never a
  // transient, whatever else the record says. Mutual exclusion is BY
  // CONSTRUCTION: the same parsers that classify (and record) those outcomes
  // decide here, over the same record and the same fields, so nothing they
  // recognise can also be treated as transient.
  if (parseModelLimitError(line) || parseAuthFailure(line) || parseBillingRefusal(line)) return undefined;

  // The joined text is diagnostic only from here; the exclusions above have
  // already been decided over every field.
  const joined = errorRecordTexts(r).join("\n");
  const status = typeof r.api_error_status === "number" ? r.api_error_status : undefined;
  const text = joined.trim().slice(0, TRANSIENT_TEXT_MAX_CHARS);
  const kindFromCli = typeof r.error === "string" ? r.error : undefined;

  if (status === 529 || kindFromCli === "overloaded") return { kind: "overloaded", status, text };
  if ((status !== undefined && status >= 500) || kindFromCli === "server_error") {
    return { kind: "server_error", status, text };
  }
  for (const { re, kind } of TRANSIENT_TEXT_PATTERNS) {
    if (re.test(joined)) return { kind, status, text };
  }
  // A 429 whose text is not a spent-window refusal is a throttle. Only when
  // the record says 429 — a bare "rate_limit" kind with no status and no
  // recognised wording is left alone: the CLI uses that kind for several
  // things we cannot tell apart from here.
  if (status === 429) return { kind: "rate_limit_transient", status, text };
  return undefined;
}

/**
 * The CLI's own retry notice: `{"type":"system","subtype":"api_retry",
 * "retry_delay_ms":…}`. Tells the shim the child is sleeping before another
 * attempt, so holding the preamble that much longer costs the user nothing.
 */
export function parseApiRetryNotice(line: string): { retryDelayMs: number } | undefined {
  if (!line.includes('"api_retry"')) return undefined;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof record !== "object" || record === null) return undefined;
  const r = record as { type?: unknown; subtype?: unknown; retry_delay_ms?: unknown };
  if (r.type !== "system" || r.subtype !== "api_retry") return undefined;
  const delay = typeof r.retry_delay_ms === "number" && r.retry_delay_ms >= 0 ? r.retry_delay_ms : 0;
  return { retryDelayMs: delay };
}

/**
 * Recognise a reactive model-limit failure in the stream (the 429 the CLI
 * reports as an error result: "You've reached your Fable 5 limit. /model to
 * switch models."). Only genuine error records count — successful results
 * quoting limit text must not trigger. Returns the display name so the shim
 * can cross-check; the authoritative model id comes from the shim's own argv.
 */
export function parseModelLimitError(line: string): { displayName: string } | undefined {
  // Cheap pre-filter, performance only: must cover both recognised shapes.
  if (!/(reached your |usage_limit_reached)/i.test(line)) return undefined;
  const r = parseRecord(line);
  if (!r || !isErrorRecord(r)) return undefined;
  for (const text of errorRecordTexts(r)) {
    const match = LIMIT_TEXT_RE.exec(text);
    if (match) return { displayName: match[1].trim() };
  }
  // #68: the CLI's TYPED marker for a spent window (`api_error:
  // "usage_limit_reached"`, 2.1.306 writer) is a limit whatever the wording —
  // the wording has changed between CLI versions and may again. With no
  // display name to cross-check, the hit is version-scoped to the launched
  // model (limitFamilyFor never widens an unknown name to a family).
  if (r.api_error === USAGE_LIMIT_API_ERROR) return { displayName: USAGE_LIMIT_API_ERROR };
  return undefined;
}

// ── a forwarded model limit must still read as a rate limit (#97) ───────────
//
// When the shim cannot retry a model limit (no healthy sibling, the retry
// window has closed, the turn was never retry-eligible) the CLI's error result
// goes downstream, and the host decides from its text whether to move to the
// next model in its chain. The host's Claude CLI backend reads that text from
// the terminal `result` record on stdout: the first non-diagnostic string in
// `errors`, else `result`, else the nested error message. The exit code only
// picks which of the host's two error builders runs; both read this record.
// The CLI's wording ("You've reached your Fable 5 limit. /model to switch
// models.") matches none of the host's stock rate-limit patterns, so the turn
// ended as a plain failure instead of failing over. A bracketed marker the
// stock patterns do match is appended; the original wording stays in front of
// it for the human reading the error.

/** Appended to a forwarded limit's error text; matches the host's stock rate-limit patterns. */
export const LIMIT_PASSTHROUGH_MARKER = " (rate limit: 429)";

/** Diagnostic entries the host skips when it picks a result's error text. */
const HOST_DIAGNOSTIC_ERROR_PREFIX = "[ede_diagnostic]";

/**
 * Return `line` with the rate-limit marker appended to the error text the host
 * classifies, if and only if `line` is a TERMINAL error result (`type:
 * "result"`, flagged as an error) that parseModelLimitError accepts. Every
 * other line comes back as the very same string, unparsed past the cheap
 * pre-filter: successful results that quote limit text, the CLI's
 * `<synthetic>` assistant notice, non-limit errors and all content.
 */
export function markForwardedLimitLine(line: string): string {
  if (!parseModelLimitError(line)) return line;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return line;
  }
  if (typeof record !== "object" || record === null || Array.isArray(record)) return line;
  const r = record as Record<string, unknown>;
  const subtype = typeof r.subtype === "string" ? r.subtype : "";
  if (r.type !== "result" || !(r.is_error === true || subtype.startsWith("error"))) return line;

  const mark = (text: string): string | undefined =>
    text.includes(LIMIT_PASSTHROUGH_MARKER) ? undefined : `${text.trimEnd()}${LIMIT_PASSTHROUGH_MARKER}`;

  // Same field order the host uses to pick the text it classifies.
  if (Array.isArray(r.errors)) {
    const idx = r.errors.findIndex(
      (e) => typeof e === "string" && e.trim() !== "" && !e.trim().startsWith(HOST_DIAGNOSTIC_ERROR_PREFIX),
    );
    if (idx >= 0) {
      const marked = mark(r.errors[idx] as string);
      if (marked === undefined) return line;
      const errors = [...r.errors];
      errors[idx] = marked;
      return JSON.stringify({ ...r, errors });
    }
  }
  if (typeof r.result === "string" && r.result.trim() !== "") {
    const marked = mark(r.result);
    return marked === undefined ? line : JSON.stringify({ ...r, result: marked });
  }
  if (typeof r.error === "object" && r.error !== null && !Array.isArray(r.error)) {
    const err = r.error as Record<string, unknown>;
    if (typeof err.message === "string" && err.message.trim() !== "") {
      const marked = mark(err.message);
      return marked === undefined ? line : JSON.stringify({ ...r, error: { ...err, message: marked } });
    }
  }
  if (typeof r.error === "string" && r.error.trim() !== "") {
    const marked = mark(r.error);
    return marked === undefined ? line : JSON.stringify({ ...r, error: marked });
  }
  return line;
}

export interface ForwardWriter {
  /** Forward one chunk of child stdout. */
  push(chunk: Buffer): void;
  /** Forward whatever is still pending (end of stream). */
  flush(): void;
}

const RESULT_LINE_PREFIX = Buffer.from('{"type":"result"', "utf8");
/** A pending line longer than this is no limit refusal; stop holding it. */
const FORWARD_HOLD_CAP_BYTES = 256 * 1024;

function couldBeResultLine(pending: Buffer): boolean {
  let i = 0;
  while (i < pending.length && (pending[i] === 0x20 || pending[i] === 0x09 || pending[i] === 0x0d)) i++;
  const rest = pending.subarray(i);
  const n = Math.min(rest.length, RESULT_LINE_PREFIX.length);
  return rest.subarray(0, n).equals(RESULT_LINE_PREFIX.subarray(0, n));
}

function forwardCompleteLine(line: Buffer, onMark?: () => void): Buffer {
  const text = line.toString("utf8");
  const ending = text.endsWith("\r\n") ? "\r\n" : text.endsWith("\n") ? "\n" : "";
  const body = text.slice(0, text.length - ending.length).trim();
  const marked = markForwardedLimitLine(body);
  if (marked === body) return line; // the original bytes, untouched
  onMark?.();
  return Buffer.from(marked + ending, "utf8");
}

/**
 * The shim's stdout path to the host (#97). Bytes go straight through, chunk
 * by chunk, except a line that could still be a `result` record: that one
 * line is held until its newline (the host cannot parse it before then) and
 * passed through markForwardedLimitLine. Every line it does not change is
 * written as the original bytes, so passthrough fidelity holds for all
 * output except a terminal model-limit error.
 */
export function createForwardWriter(write: (bytes: Buffer) => void, onMark?: () => void): ForwardWriter {
  let pending: Buffer | undefined;
  let streaming = false; // the current line has been ruled out: forward as it comes
  return {
    push(chunk: Buffer) {
      const out: Buffer[] = [];
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start);
        const end = nl < 0 ? chunk.length : nl + 1;
        const piece = chunk.subarray(start, end);
        start = end;
        if (streaming) {
          out.push(piece);
          if (nl >= 0) streaming = false;
          continue;
        }
        const line = pending ? Buffer.concat([pending, piece]) : piece;
        pending = undefined;
        if (nl >= 0) {
          out.push(forwardCompleteLine(line, onMark));
        } else if (!couldBeResultLine(line) || line.length > FORWARD_HOLD_CAP_BYTES) {
          out.push(line);
          streaming = true;
        } else {
          pending = Buffer.from(line); // copy: the chunk is not ours to keep
        }
      }
      if (out.length > 0) write(out.length === 1 ? out[0] : Buffer.concat(out));
    },
    flush() {
      if (pending) {
        const line = pending;
        pending = undefined;
        write(forwardCompleteLine(line, onMark));
      }
      streaming = false;
    },
  };
}

/**
 * Record a reactive model-limit hit as a model-scoped rejected window, so the
 * NEXT launch for that model rotates accounts even when no proactive weekly
 * telemetry was ever captured (the silent-telemetry-gap class). resetsAt is
 * epoch seconds when known; absent, the reader applies a TTL.
 */
export function recordModelLimit(
  state: AccountHealthState,
  modelId: string,
  now: number,
  resetsAt?: number,
  family?: string,
): AccountHealthState {
  return {
    ...state,
    updatedAt: now,
    windows: {
      ...state.windows,
      [modelWindowKey(modelId)]: {
        status: "rejected",
        resetsAt,
        seenAt: now,
        ...(family ? { family } : {}),
      },
    },
  };
}

/**
 * Does a recorded `model:` window apply to a request for `requestedModel`?
 * Exact (canonical) model, or — for a family-wide rejection — any version of
 * that family. Shared by the reader and by the success-clear so the two can
 * never disagree about which records a given model touches.
 */
export function modelWindowApplies(
  windowKey: string,
  w: { family?: string },
  requestedModel: string,
): boolean {
  if (!windowKey.startsWith("model:")) return false;
  if (modelWindowKey(windowKey.slice("model:".length)) === modelWindowKey(requestedModel)) {
    return true;
  }
  return w.family !== undefined && w.family === modelFamily(requestedModel);
}

/**
 * End every model rejection that a successful turn on `modelId` contradicts
 * (#26). A rejection used to be ended only by its own reset passing: nothing
 * a successful launch wrote could displace it, so an account that the provider
 * had quietly un-limited stayed benched for that model until the quoted reset
 * — four days, in the case that prompted this — while serving the model
 * through its own backend the whole time.
 *
 * Writes an `allowed` record rather than deleting the key, for the reason
 * `clearCredentialFailure` does: persistence is read-merge-write with the
 * newer `seenAt` winning per key, so a deleted key loses to the rejection
 * still on disk and the clear undoes itself.
 */
export function clearModelRejection(
  state: AccountHealthState,
  modelId: string,
  now: number,
): { state: AccountHealthState; changed: boolean } {
  const windows = { ...state.windows };
  let changed = false;
  for (const [key, w] of Object.entries(state.windows)) {
    if (w.status !== "rejected") continue;
    if (!modelWindowApplies(key, w, modelId)) continue;
    windows[key] = { status: "allowed", seenAt: now };
    changed = true;
  }
  if (!changed) return { state, changed };
  return { state: { ...state, updatedAt: now, windows }, changed };
}

/**
 * Recognise the record that ends a turn that actually worked: a `result` that
 * is not an error. The exit code is not enough — the CLI can exit 0 having
 * delivered a refusal as its result — and neither is the absence of an error
 * line, which a launch in any other output mode also satisfies.
 */
export function parseSuccessResult(line: string): boolean {
  if (!line.includes('"result"')) return false;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return false;
  }
  if (typeof record !== "object" || record === null) return false;
  const r = record as { type?: unknown; is_error?: unknown; subtype?: unknown };
  if (r.type !== "result") return false;
  if (r.is_error === true) return false;
  if (typeof r.subtype === "string" && r.subtype.startsWith("error")) return false;
  return true;
}

/**
 * Wordings the Claude CLI uses for DEFINITIVE authentication failures — the
 * login itself is dead, not throttled. Observed live (#8): HTTP 410
 * session_expired surfaces as "Failed to authenticate: OAuth session expired
 * and could not be refreshed". Deliberately auth-specific: a bare
 * "session expired" is NOT matched, because a pool rotation resuming a CLI
 * session that lives in the PREVIOUS account's config dir also fails with a
 * session-expiry — that is a lost conversation, not a dead credential, and
 * recording it would wrongly exclude the freshly rotated-to account.
 *
 * #221: subscription access for Claude Code is switched off for the account.
 * Wording from the public 2.1.333 build: "Your organization has disabled
 * Claude subscription access for Claude Code · Use an Anthropic API key
 * instead, or ask your admin to enable access". The login cannot serve any
 * model until that is changed outside the pool, so it is recorded on the
 * credential dimension like any other refused login. Matched by WORDING, not
 * by the typed kind the notice carries (`oauth_org_not_allowed`): that build
 * uses the same kind with other texts (a past-due Pro/Max subscription, a
 * Console sign-in that is not a Console account) and the terminal `result`
 * record carries no kind at all. Those other texts are deliberately left as
 * they were (see #126 below). Note that this text is the build's DEFAULT for
 * the kind: it is what the CLI prints whenever the plan is not known to be
 * Pro or Max, so it does not prove an admin's decision — but it cannot rule
 * one out either. The pool therefore does not work around it: the failure is
 * stored with the cause `org_access_disabled`, and while a member carries it
 * the pool stops and tells the operator instead of choosing a sibling. The
 * subject ("organization has disabled") is required so that other things an
 * organisation can disable do not match.
 */
const ORG_ACCESS_DISABLED_RE = /organi[sz]ation has disabled .{0,40}subscription access/i;

/**
 * Is this text the subscription-access refusal (#221)? Used on the CLI's FULL
 * error text when the failure is parsed, to decide the stored cause. Readers
 * of a stored record ask `isOrgAccessDenial` instead.
 */
export function isSubscriptionAccessDisabledReason(reason: string | undefined): boolean {
  return typeof reason === "string" && ORG_ACCESS_DISABLED_RE.test(reason);
}

/** When the denial a record carries was observed; undefined when it carries none. */
export function orgDenialSeenAt(credential: CredentialHealth | undefined): number | undefined {
  return isOrgAccessDenial(credential) ? (credential!.causeSeenAt ?? credential!.seenAt) : undefined;
}

/**
 * Settle the organisation denial (#221) between the record that won a merge
 * and the one that lost it. The winner keeps its status, reason and time;
 * this only decides whether a denial rides on it.
 *
 * Two facts are tracked, each as the newest time either record knows:
 * when the organisation denial was observed, and when the login last
 * succeeded. The denial stands exactly when it is not older than the success.
 *
 * - A "failed" winner does NOT end a denial. A later ordinary failure on the
 *   same account (an expired session, the login probe's re-stamp) would
 *   otherwise turn the record into a plain dead login, which expires into a
 *   re-test and lets the pool rotate to a sibling. So the denial is carried
 *   onto it, with its own time in `causeSeenAt`.
 * - A success ends every denial no newer than it. The failed record that
 *   later replaces the "ok" keeps that time (`lastOkAt`), so a copy of the
 *   ended denial still held in a long-lived process's memory, or a delta
 *   that lands late, cannot bring it back.
 *
 * Both are maxima over the records seen, so the result does not depend on
 * the order the records are folded in.
 */
function reconcileOrgDenial(
  winner: CredentialHealth | undefined,
  other: CredentialHealth | undefined,
): CredentialHealth | undefined {
  if (!winner || !other || winner === other) return winner;
  const newest = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined ? b : b === undefined ? a : Math.max(a, b);
  const okAt = (c: CredentialHealth): number | undefined => (c.status === "ok" ? c.seenAt : c.lastOkAt);
  const { cause: _cause, causeSeenAt: _causeSeenAt, lastOkAt: _lastOkAt, ...base } = winner;
  // A success is the newest record: nothing older survives it.
  if (winner.status === "ok") return base;
  const lastOk = newest(okAt(winner), okAt(other));
  const denial = newest(orgDenialSeenAt(winner), orgDenialSeenAt(other));
  // `>=`: at the same instant the denial wins (see the tie rule in
  // mergeHealthStates); only a success strictly after it ends it.
  const stands = denial !== undefined && (lastOk === undefined || denial >= lastOk);
  return {
    ...base,
    ...(stands ? { cause: ORG_ACCESS_DISABLED_CAUSE } : {}),
    ...(stands && denial !== base.seenAt ? { causeSeenAt: denial } : {}),
    ...(lastOk === undefined ? {} : { lastOkAt: lastOk }),
  };
}

/**
 * Does this stored credential record say the account's organisation has
 * disabled subscription access (#221)? The stored cause decides. The wording
 * of the stored reason is accepted as well, so a record written without the
 * field (by hand, or by a build that had the pattern but not the field) is
 * never read as the weaker, expiring kind of failure.
 */
export function isOrgAccessDenial(credential: CredentialHealth | undefined): boolean {
  return (
    credential?.status === "failed" &&
    (credential.cause === ORG_ACCESS_DISABLED_CAUSE || isSubscriptionAccessDisabledReason(credential.reason))
  );
}

const AUTH_FAILURE_PATTERNS: readonly RegExp[] = [
  /oauth (session|token) (has )?(expired|been revoked)/i,
  /failed to authenticate/i,
  /invalid (api key|bearer token|access token)/i,
  /authentication[_ ]?error/i,
  /please run \/login/i,
  /not logged in/i,
  /unauthori[sz]ed/i,
  ORG_ACCESS_DISABLED_RE,
];

/** Longest failure-reason snippet persisted to the state file. */
const AUTH_REASON_MAX_CHARS = 200;

/**
 * Recognise a definitive Claude CLI auth failure in the stream, as a distinct
 * event class from quota/rate-limit events (#8). Same tolerance rules as
 * parseModelLimitError: only genuine error records count — a successful result
 * QUOTING auth text must not trigger. Returns the failing message text so the
 * exclusion is diagnosable later.
 */
export function parseAuthFailure(
  line: string,
): { reason: string; cause?: CredentialFailureCause } | undefined {
  // Cheap pre-filter before JSON.parse, mirroring the other line parsers.
  // Performance-only: it must cover every AUTH_FAILURE_PATTERNS wording.
  if (
    !/(authenticat|oauth|logged in|\/login|unauthori|api key|access token|bearer token|subscription access)/i.test(
      line,
    )
  ) {
    return undefined;
  }
  const r = parseRecord(line);
  if (!r || !isErrorRecord(r)) return undefined;
  // #126: a record the CLI typed as a billing refusal is not a dead login,
  // whatever its text says — recording it here would send the operator to
  // re-authenticate an account that only needs paying.
  if (r.error === BILLING_REFUSAL_ERROR_KIND) return undefined;
  for (const text of errorRecordTexts(r)) {
    if (AUTH_FAILURE_PATTERNS.some((p) => p.test(text))) {
      const reason = text.trim().slice(0, AUTH_REASON_MAX_CHARS);
      // #221: the cause is decided here, on the whole text, never on the
      // capped excerpt that is stored beside it.
      return isSubscriptionAccessDisabledReason(text)
        ? { reason, cause: ORG_ACCESS_DISABLED_CAUSE }
        : { reason };
    }
  }
  // #68: the CLI's TYPED error kind for a dead login, whatever the wording.
  if (r.error === AUTH_FAILED_ERROR_KIND) return { reason: AUTH_FAILED_ERROR_KIND };
  return undefined;
}

// ── billing refusals (#126) ─────────────────────────────────────────────────
//
// Evidence basis, same source as the #68 shapes: the public
// @anthropic-ai/claude-code package, 2.1.316–2.1.318 builds. The stream-json
// `assistant` record's top-level `error` is a typed kind from the enum
// authentication_failed | oauth_org_not_allowed | account_on_hold |
// verification_required | billing_error | rate_limit | overloaded |
// invalid_request | model_not_found | server_error | unknown |
// max_output_tokens | cloud_credential_error — the same values the CLI's
// StopFailure hook exposes to matchers. `billing_error` has exactly one
// producer in that source: the API's HTTP 400 invalid_request_error "Your
// credit balance is too low to access the Anthropic API. Please go to Plans &
// Billing to upgrade or purchase credits.", which the CLI reports as "Credit
// balance too low · Add funds: https://platform.claude.com/settings/billing".
// The 2.1.76 build has no such kind, so the marker is version-scoped like
// `usage_limit_reached`.
//
// Only the kind is matched. The wording is the CLI's fallback text and has
// changed between builds; every error without the kind is forwarded as before.
//
// Not recognised here, deliberately (same source):
//   - `account_on_hold` is emitted only behind a remote feature flag in those
//     builds, so it cannot be relied on to appear.
//   - a past-due SUBSCRIPTION ("Claude Code can't use your Claude
//     subscription, usually because a payment is past due …") is reported
//     under the kind `oauth_org_not_allowed`, which the CLI also uses for an
//     organisation that disabled subscription access; the two differ only by
//     wording. The "organization has disabled" wording is a credential
//     failure, recognised in AUTH_FAILURE_PATTERNS (#221); the past-due
//     wording is not classified.
//   - `api_error: "model_requires_usage_credits"` (kind `rate_limit`, 429):
//     the model runs on usage credits for this account and they are off or
//     used up. Model-scoped and reset-bearing — a limit, not an account
//     fault; it stays on the existing limit/transient paths.

export interface BillingRefusal {
  kind: typeof BILLING_REFUSAL_ERROR_KIND;
  /** HTTP status when the record carried one. */
  status?: number;
  /** `<kind>: <text>`, capped — persisted as the record's reason. */
  reason: string;
}

/** Longest billing-refusal reason persisted to the state file. */
const BILLING_REASON_MAX_CHARS = 200;

/**
 * Recognise the CLI's typed billing refusal in the stream. Only genuine error
 * records count (same definition as every other parser here); a successful
 * result or model output quoting the kind or the wording is not a refusal.
 */
export function parseBillingRefusal(line: string): BillingRefusal | undefined {
  // Cheap pre-filter, performance only: the kind must be present verbatim.
  if (!line.includes(BILLING_REFUSAL_ERROR_KIND)) return undefined;
  const r = parseRecord(line);
  if (!r || !isErrorRecord(r)) return undefined;
  if (r.error !== BILLING_REFUSAL_ERROR_KIND) return undefined;
  const status = typeof r.api_error_status === "number" ? r.api_error_status : undefined;
  const text = errorRecordTexts(r)
    .filter((t) => t !== BILLING_REFUSAL_ERROR_KIND)
    .join(" ")
    .trim();
  const reason = `${BILLING_REFUSAL_ERROR_KIND}${text ? `: ${text}` : ""}`.slice(0, BILLING_REASON_MAX_CHARS);
  return { kind: BILLING_REFUSAL_ERROR_KIND, status, reason };
}

/**
 * Record a billing refusal against this account, so the NEXT pooled launch
 * skips it for the cooldown (health.ts BILLING_REFUSED_TTL_MS) instead of
 * re-electing the account that cannot pay.
 */
export function recordBillingRefusal(
  state: AccountHealthState,
  refusal: Pick<BillingRefusal, "kind" | "reason">,
  now: number,
): AccountHealthState {
  return {
    ...state,
    updatedAt: now,
    billing: {
      status: "refused",
      kind: refusal.kind,
      reason: refusal.reason.slice(0, BILLING_REASON_MAX_CHARS),
      seenAt: now,
    },
  };
}

/**
 * End a recorded billing refusal (a successful turn through the shim). An
 * explicit "ok" record rather than a deletion, so the read-merge-write
 * persistence cannot resurrect the stale "refused" record from disk.
 */
export function clearBillingRefusal(state: AccountHealthState, now: number): AccountHealthState {
  return {
    ...state,
    updatedAt: now,
    billing: { status: "ok", seenAt: now },
  };
}

/**
 * Record a definitive runtime auth failure against this account, so the NEXT
 * pooled launch excludes it instead of re-selecting the same dead login on
 * every fallback rung. The reader (health.ts) bounds the hard exclusion with
 * CREDENTIAL_FAILED_TTL_MS; the record itself stands until observed success.
 */
export function recordCredentialFailure(
  state: AccountHealthState,
  reason: string,
  now: number,
  cause?: CredentialFailureCause,
): AccountHealthState {
  // #221: only a denial seen NOW is stamped here. One already on the account
  // is not copied from `state`, which may be a stale in-memory view: the
  // merge against the persisted record decides whether it still stands
  // (reconcileOrgDenial).
  const denial = cause === ORG_ACCESS_DISABLED_CAUSE;
  return {
    ...state,
    updatedAt: now,
    credential: {
      status: "failed",
      reason: reason.slice(0, AUTH_REASON_MAX_CHARS),
      ...(denial ? { cause: ORG_ACCESS_DISABLED_CAUSE } : {}),
      seenAt: now,
    },
  };
}

/**
 * End a recorded credential failure (successful execution, successful live
 * probe, or explicit re-authentication). Writes an "ok" record rather than
 * deleting the field so the read-merge-write persistence cannot resurrect the
 * stale "failed" record from disk — see CredentialHealth.
 */
export function clearCredentialFailure(
  state: AccountHealthState,
  now: number,
): AccountHealthState {
  return {
    ...state,
    updatedAt: now,
    credential: { status: "ok", seenAt: now },
  };
}

/**
 * Fold one event into the account's health state (windows keyed by type).
 *
 * `model` is the model the run was serving, when the shim can name it. It is
 * stored on the record rather than folded into the key on purpose: the key
 * stays `seven_day` / `five_hour` as it always was, so persisted state,
 * `mergeHealthStates`, and every window-name predicate keep working untouched
 * — only the reader gains the ability to scope a rejection to its model (#12).
 */
export function updateHealthState(
  state: AccountHealthState,
  event: RateLimitEvent,
  now: number,
  model?: string,
): AccountHealthState {
  const key = event.rateLimitType ?? "unknown";
  return {
    ...state,
    updatedAt: now,
    windows: {
      ...state.windows,
      [key]: {
        status: event.status,
        resetsAt: event.resetsAt,
        utilization: event.utilization,
        isUsingOverage: event.isUsingOverage,
        seenAt: now,
        rawInfo: event.rawInfo,
        model: model === undefined ? undefined : canonicalizeModelIdForWindow(model),
      },
    },
  };
}
