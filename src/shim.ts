/**
 * multi-clawd stream shim — a transparent wrapper around the `claude` CLI.
 *
 * The gateway spawns this instead of `claude` directly. It passes stdin,
 * stdout, stderr, argv, and the exit code through untouched (bar the two
 * bounded exceptions below), while scanning the stream-json output for
 * `rate_limit_event` records and folding them into
 * a per-account health-state file (MULTI_CLAWD_STATE_FILE). The steering hook
 * reads that snapshot and any pending deltas to rotate accounts *before*
 * they hit their usage limits.
 *
 * Invariants:
 * - Passthrough fidelity beats capture: stream bytes are forwarded as-is,
 *   and any capture/state failure is swallowed (stderr note only) — a broken
 *   state file must never break a live turn.
 * - The ONE timing exception, and it is bounded (#19): while a launch is eligible for
 *   an in-turn retry, the stream's preamble records (`system`, `rate_limit_event`)
 *   are held back until the first record that is neither. If a model limit
 *   arrives in that window the turn has not begun downstream, so the shim
 *   waits for terminal failure AND natural process close before re-spawning
 *   on a healthy account. Retry decisions never terminate the original. This
 *   avoids losing the turn to the host's next provider. The moment anything
 *   else is seen — content, a non-retry result, an unparseable line, or a size cap — the
 *   held bytes are released in order and the shim is a pure passthrough again.
 * - The ONE content exception, and it is narrower still (#97): a terminal
 *   error `result` that parseModelLimitError accepts, which the shim is
 *   forwarding because it is NOT retrying it (no healthy sibling, the retry
 *   window has closed, the launch was never retry-eligible, or the sibling a
 *   retry moved to refused as well), gets " (rate limit: 429)" appended to the
 *   error text the host classifies, after the CLI's own wording. Without it
 *   the host's stock failover patterns do not recognise the refusal and the
 *   turn dies instead of moving to the next model. Only that record is
 *   re-serialised. Successful results (even ones quoting limit text),
 *   assistant bytes, the `<synthetic>` notice and every non-limit record are
 *   forwarded as the original bytes; a line that may still be a `result` is
 *   held only until its own newline. A failure the shim retries is never
 *   forwarded, so the retry path is unaffected. See createForwardWriter.
 * - Tolerant parsing: rate_limit_event is CLI-internal and undocumented;
 *   unknown fields, statuses, and window types are preserved or ignored,
 *   never fatal.
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { persistHealthState, readHealthStateFile } from "./health-journal.js";
import { acquireShimLock } from "./shim-lock.js";
import { recordHistory, type HistoryReason } from "./history.js";
import {
  clearBillingRefusal,
  clearCredentialFailure,
  clearModelRejection,
  createForwardWriter,
  createLineScanner,
  isOrgAccessDenial,
  limitFamilyFor,
  orgDenialSeenAt,
  parseAuthFailure,
  parseBillingRefusal,
  parseRateLimitEvent,
  parseSuccessResult,
  recordBillingRefusal,
  recordCredentialFailure,
  updateHealthState,
  type AccountHealthState,
  type BillingRefusal,
} from "./shim-core.js";
import { rewriteModelArg } from "./degrade.js";
import {
  parseApiRetryNotice,
  parseModelLimitError,
  parseTransientApiError,
  recordModelLimit,
  type TransientApiError,
} from "./shim-core.js";
import { canonicalModelId } from "./models.js";
import {
  buildRetryEnv,
  chooseLaunchableRetryAccount,
  materializeRetryAccount,
  parseRetryRoster,
  retryArming,
  POOL_STATE_FILES_ENV,
  RETRY_ROSTER_ENV,
  orgDeniedPoolMembers,
  parsePoolStateFiles,
} from "./retry-plan.js";
import {
  eligibleSessionAccount, launchSessionId, readSessionPin, recordSessionPin, SESSION_AFFINITY_ENV,
} from "./session-affinity.js";
import {
  CLAUDE_ARGV0_ENV,
  CLAUDE_BIN_ENV,
  parseClaudeBinOverride,
  resolveExecutable,
} from "./claude-command.js";
import {
  effectiveConfigDir,
  handoverForLaunch,
  handoverSnapshotTo,
  parseSessionDirs,
  SESSION_DIRS_ENV,
  snapshotResumeTranscript,
} from "./session-handover.js";

/**
 * The one claude executable this launch may exec. When the plugin's verified
 * transport launches us it names that executable in MULTI_CLAWD_CLAUDE_BIN,
 * and the shim must run exactly it or nothing: falling back to whatever
 * `claude` is on PATH would run a different binary under a verified name. So
 * a set-but-unusable value fails the launch (exit 127) instead. Unset keeps
 * the original behaviour, `claude` from PATH.
 */
function resolveClaudeCommand(): { command: string; prependArgs: string[]; argv0?: string } {
  const raw = process.env[CLAUDE_BIN_ENV];
  const argv0 = process.env[CLAUDE_ARGV0_ENV] || undefined;
  // Ours alone: neither claude nor any tool it starts needs to see them.
  delete process.env[CLAUDE_BIN_ENV];
  delete process.env[CLAUDE_ARGV0_ENV];
  const override = parseClaudeBinOverride(raw);
  if (!override) {
    if (argv0) refuseLaunch(`${CLAUDE_ARGV0_ENV} is set without ${CLAUDE_BIN_ENV}`);
    return { command: "claude", prependArgs: [] };
  }
  const requested = override.kind === "argv" ? override.command : override.value;
  const command = resolveExecutable(requested, process.env.PATH);
  if (!command) {
    refuseLaunch(`${CLAUDE_BIN_ENV}=${requested} is not an executable file`);
  }
  if (argv0 && override.kind === "argv" && override.prependArgs.length > 0) {
    refuseLaunch(`${CLAUDE_ARGV0_ENV} cannot apply to an interpreter-form ${CLAUDE_BIN_ENV}`);
  }
  return {
    command,
    prependArgs: override.kind === "argv" ? override.prependArgs : [],
    ...(argv0 ? { argv0 } : {}),
  };
}

function refuseLaunch(why: string): never {
  process.stderr.write(`[multi-clawd shim] refusing to launch claude: ${why}\n`);
  process.exit(127);
}

// Mutable: an in-turn retry (#19) moves this process onto a sibling account,
// and everything the shim records afterwards belongs to that account.
let stateFile = process.env.MULTI_CLAWD_STATE_FILE;
let accountId = process.env.MULTI_CLAWD_ACCOUNT_ID ?? "unknown";

let state: AccountHealthState = { accountId, windows: {} };

/**
 * A state file that exists but can't be read or parsed must not silently erase
 * the last observation (that masked the seven_day disappearance). Best-effort
 * preserve the original bytes to a `.corrupt-<ts>` sidecar for autopsy and note
 * it on stderr, then start fresh. Every step here swallows its own errors — the
 * invariant "a broken state file must never break a live turn" stands.
 */
function preserveCorruptState(raw: string | undefined): void {
  if (!stateFile) return;
  const preservedPath = `${stateFile}.corrupt-${Date.now()}`;
  let preserved = false;
  if (raw !== undefined) {
    try {
      writeFileSync(preservedPath, raw, { mode: 0o600 });
      preserved = true;
    } catch {
      // preservation is best-effort — never let it break the turn
    }
  }
  const note = preserved
    ? `preserved copy: ${preservedPath}`
    : "original bytes could not be preserved";
  process.stderr.write(
    `[multi-clawd shim] state file unreadable/corrupt — starting fresh (${note})\n`,
  );
}

function readPersistedState(): AccountHealthState | undefined {
  return stateFile ? readHealthStateFile(stateFile, { onSnapshotError: preserveCorruptState }) : undefined;
}

function persistState(): void {
  if (!stateFile) return;
  // The journal publishes a pending delta if the lock times out; only a lock
  // holder merges and replaces the snapshot.
  state = persistHealthState(stateFile, state, { onSnapshotError: preserveCorruptState });
}

const { command, prependArgs, argv0: claudeArgv0 } = resolveClaudeCommand();
// Tier degradation (v0.3.5): the pool's prepareExecution decides, we enforce.
// The OpenClaw runner appends `--model <requested>` after any hook-provided
// argv (last-wins), so the swap must happen here, in the process we own.
let childArgs = [...prependArgs, ...process.argv.slice(2)];
const modelOverride = process.env.MULTI_CLAWD_MODEL_OVERRIDE;
if (modelOverride) {
  const before = childArgs.join(" ");
  childArgs = rewriteModelArg(childArgs, modelOverride);
  if (childArgs.join(" ") !== before) {
    process.stderr.write(
      `[multi-clawd shim] degrading model for this launch → ${modelOverride}\n`,
    );
  }
}
// prepareExecution cannot see the CLI session id. The shim can: choose the
// healthy previous server before handover or spawning, and keep the identity
// mutable so an in-turn retry records its actual serving account.
const sessionId = launchSessionId(childArgs);
let affinity: { file: string; ttlMs: number; verdicts: Array<{ id: string; verdict: string }>; roster: ReturnType<typeof parseRetryRoster> } | undefined;
let launchEnv: NodeJS.ProcessEnv = process.env;
try {
  const raw = process.env[SESSION_AFFINITY_ENV];
  if (raw && sessionId) {
    const config = JSON.parse(raw) as Record<string, unknown>;
    if (typeof config.file === "string" && config.file && typeof config.ttlMs === "number" &&
        Number.isFinite(config.ttlMs) && config.ttlMs > 0 && Array.isArray(config.verdicts)) {
      affinity = {
        file: config.file,
        ttlMs: config.ttlMs,
        verdicts: config.verdicts as Array<{ id: string; verdict: string }>,
        roster: parseRetryRoster(JSON.stringify(config.roster)),
      };
      const pin = readSessionPin(affinity.file, sessionId, Date.now(), affinity.ttlMs);
      const eligible = eligibleSessionAccount(
        pin, accountId, affinity.verdicts, affinity.roster.map((r) => r.id),
      );
      if (eligible && eligible !== accountId) {
        const member = affinity.roster.find((r) => r.id === eligible);
        if (member) {
          const ready = materializeRetryAccount(member, (path) => readFileSync(path, "utf8"));
          if ("account" in ready) {
            launchEnv = buildRetryEnv(process.env, ready.account);
            accountId = ready.account.id;
            stateFile = ready.account.stateFile;
            state = { accountId, windows: {} };
          }
        }
      }
    }
  }
} catch {
  // A malformed configuration or pin must leave this launch on the pool pick.
  affinity = undefined;
}
delete launchEnv[SESSION_AFFINITY_ENV];
// Resume handover: a pooled launch may resume a session another member wrote.
// Make the transcript present in THIS account's config dir before the CLI
// looks for it. See session-handover.ts.
{
  const note = handoverForLaunch(childArgs, launchEnv);
  if (note) process.stderr.write(`[multi-clawd shim] ${note}\n`);
}
// ── in-turn retry arming (#19) ──────────────────────────────────────────────
// Decided before a byte exists, because whether the preamble must be held back
// is a property of the launch, not of what the stream turns out to contain.
const retryRoster = affinity && launchEnv !== process.env
  ? affinity.roster.filter((r) => r.id !== accountId)
  : parseRetryRoster(process.env[RETRY_ROSTER_ENV]);
// The roster is the shim's business only. The claude child — and every tool
// process it starts — gets no view of which siblings exist or where their
// credentials live (retry-plan.ts #2).
delete process.env[RETRY_ROSTER_ENV];
// #221: where every enabled pool member keeps its state, for the hold check
// before an in-turn hop. Paths only, and the shim's business like the roster.
const poolStateFiles = parsePoolStateFiles(process.env[POOL_STATE_FILES_ENV]);
delete process.env[POOL_STATE_FILES_ENV];
delete launchEnv[POOL_STATE_FILES_ENV];
// #24: a resumed launch can be retried only if its conversation can follow it.
// Snapshot the transcript NOW — after the ordinary handover, before the child
// exists — because the child writes to it before it is ever refused. Pool
// launches only: without the member-dir list this is not a launch whose
// session the pool is responsible for moving.
const resumeSnapshot =
  retryRoster.length > 0 && parseSessionDirs(launchEnv[SESSION_DIRS_ENV]).length > 0
    ? snapshotResumeTranscript(childArgs, launchEnv)
    : undefined;
const arming = retryArming(childArgs, retryRoster, { resumeReady: resumeSnapshot !== undefined });
let retryArmed = arming.armed;
if (!retryArmed && retryRoster.length > 0 && arming.reason) {
  // Only worth a line when a roster was actually supplied: otherwise every
  // launch on a single-account pool would narrate a feature it never had.
  process.stderr.write(`[multi-clawd shim] in-turn retry unavailable: ${arming.reason}\n`);
}

let child = spawn(command, childArgs, {
  stdio: ["pipe", "pipe", "inherit"],
  env: launchEnv,
  ...(claudeArgv0 ? { argv0: claudeArgv0 } : {}),
});
child.once("spawn", () => recordHistory(stateFile, { at: new Date().toISOString(),
  kind: "served", accountId, modelId: effectiveModelId() }));
// stdin must be REPLAYABLE while a retry is possible: the prompt was written
// to the first child and the second one needs the same bytes. Capped, because
// a reseeded history prompt can be large and an un-retryable turn must not pay
// for a buffer it will never use.
const STDIN_REPLAY_CAP_BYTES = 8 * 1024 * 1024;
let stdinReplay: Buffer[] = [];
let stdinReplayBytes = 0;
let stdinEnded = false;

/**
 * Forward into the CURRENT child's stdin, skipping a sink that is already
 * destroyed or ended. A child that gave up stdin before reading its prompt (a
 * refusal, a failed --resume, a startup crash) is not a reason to stop the
 * shim (#147): when a retry is armed the chunk is already in stdinReplay for
 * the sibling, and otherwise the child's own exit is about to be handed on.
 */
function writeChildStdin(chunk: Buffer): void {
  const sink = child.stdin;
  if (sink.destroyed || sink.writableEnded) return;
  sink.write(chunk);
}

function endChildStdin(): void {
  const sink = child.stdin;
  if (sink.destroyed || sink.writableEnded) return;
  sink.end();
}

if (retryArmed) {
  process.stdin.on("data", (chunk: Buffer) => {
    if (retryArmed) {
      stdinReplayBytes += chunk.length;
      if (stdinReplayBytes > STDIN_REPLAY_CAP_BYTES) {
        // Too big to replay honestly — disarm rather than retry with a
        // truncated prompt, which would silently change what the user asked.
        retryArmed = false;
        stdinReplay = [];
        releaseHeldOutput();
      } else {
        stdinReplay.push(chunk);
      }
    }
    writeChildStdin(chunk);
  });
  process.stdin.on("end", () => {
    stdinEnded = true;
    endChildStdin();
  });
} else {
  // pipe() unpipes on a destination error and only rethrows when the
  // destination has no other 'error' listener; attachChildHandlers gives it
  // one, so a child that closed its stdin early ends the pump, not the shim.
  process.stdin.pipe(child.stdin);
}

/** The model THIS launch actually runs (post-degradation argv, canonical). */
function effectiveModelId(): string | undefined {
  const idx = childArgs.indexOf("--model");
  if (idx < 0 || idx + 1 >= childArgs.length) return undefined;
  const raw = childArgs[idx + 1];
  return canonicalModelId(raw) ?? raw;
}

/**
 * Best-effort reset time for a reactive model-limit hit: Anthropic's model
 * caps are weekly, so if this account already has a fresh weekly window with
 * a future reset, reuse it; otherwise leave unset and let the reader's TTL
 * govern.
 */
function guessLimitResetsAt(): number | undefined {
  const nowS = Date.now() / 1000;
  for (const [key, w] of Object.entries(state.windows)) {
    if (key.includes("seven_day") && typeof w.resetsAt === "number" && w.resetsAt > nowS) {
      return w.resetsAt;
    }
  }
  return undefined;
}

/**
 * Whether this launch produced a definitive auth failure (#8). Drives both the
 * recorded exclusion and the decision NOT to write a success-clear at exit.
 */
let sawAuthFailure = false;
// When this shim started (#221): a success only lifts an organisation denial
// that was recorded BEFORE the launch that succeeded.
const shimStartedAt = Date.now();

/**
 * Whether this launch was refused for billing (#126). Drives the recorded
 * cooldown, the in-turn hop, and the decision NOT to write a success-clear.
 */
let sawBillingRefusal = false;

/**
 * Whether this launch was refused on a model limit, and whether it ended in a
 * result that was not an error (#26). Together they decide if the turn counts
 * as evidence that the model is being served: a refusal never does, and
 * neither does a launch whose outcome the shim could not read.
 */
let sawModelLimit = false;
let sawSuccessResult = false;
/** Display name of the last limit refusal recorded for this child (see observeLine). */
let recordedLimitDisplayName: string | undefined;

/** Telemetry for one stream line. Runs whether or not the line is forwarded. */
function observeLine(line: string): void {
  try {
    if (parseSuccessResult(line)) sawSuccessResult = true;
    const event = parseRateLimitEvent(line);
    if (event) {
      state = updateHealthState(state, event, Date.now(), effectiveModelId());
      persistState();
    }
    // v0.3.6: a reactive 429 model-limit error IS telemetry — record it
    // model-scoped so the next launch for this model rotates accounts even
    // when no proactive weekly window was ever captured. Recording happens
    // BEFORE any retry decision on purpose: the retry re-reads state, and the
    // account that just refused must already be excluded when it does.
    const limitHit = parseModelLimitError(line);
    // The CLI reports one refusal twice — its `<synthetic>` assistant notice,
    // then the error result — and both now parse as the limit (#68). Record
    // each distinct wording (the result may name the family where the typed
    // notice did not) but not the same one twice.
    if (limitHit && limitHit.displayName !== recordedLimitDisplayName) {
      recordedLimitDisplayName = limitHit.displayName;
      sawModelLimit = true;
      const model = effectiveModelId();
      if (model) {
        // A refusal that names the family, not a version, covers the family.
        const family = limitFamilyFor(limitHit.displayName, model);
        state = recordModelLimit(state, model, Date.now(), guessLimitResetsAt(), family);
        persistState();
        process.stderr.write(
          `[multi-clawd shim] model limit hit recorded: ${model} (reported as "${limitHit.displayName}"` +
            `${family ? `, applies to every ${family} model` : ""})\n`,
        );
      }
    }
    // #8: a definitive auth failure (session_expired / rejected credential) is
    // telemetry too, and of a DIFFERENT kind from a quota event — record it on
    // the credential dimension so the next pooled launch excludes this account
    // instead of burning every fallback rung on the same dead login.
    const authFailure = parseAuthFailure(line);
    if (authFailure && !sawAuthFailure) {
      sawAuthFailure = true;
      state = recordCredentialFailure(state, authFailure.reason, Date.now(), authFailure.cause);
      persistState();
      process.stderr.write(
        `[multi-clawd shim] auth failure recorded for ${accountId}: ${authFailure.reason}\n`,
      );
    }
    // #126: a billing refusal is a third kind of telemetry — the account
    // authenticates and has quota, but the provider will not bill it. Recorded
    // on its own dimension, account-wide, so the next pooled launch skips it
    // for the cooldown instead of re-electing the account that cannot pay.
    const billing = parseBillingRefusal(line);
    if (billing && !sawBillingRefusal) {
      sawBillingRefusal = true;
      state = recordBillingRefusal(state, billing, Date.now());
      persistState();
      process.stderr.write(
        `[multi-clawd shim] billing refusal recorded for ${accountId}: ${billing.reason}\n`,
      );
    }
  } catch {
    // capture must never interfere with the stream
  }
}

const scanner = createLineScanner(observeLine);

// Every byte bound for the host goes through here (#97): unchanged, except a
// terminal model-limit error the shim is not retrying, which gets the
// rate-limit marker so the host's stock classifier fails the turn over.
const forward = createForwardWriter(
  (bytes) => process.stdout.write(bytes),
  () =>
    process.stderr.write(
      `[multi-clawd shim] model limit on ${accountId} forwarded to the host marked as a rate limit\n`,
    ),
);

// ── held preamble (#19) ─────────────────────────────────────────────────────
// Only records that carry nothing for the user are ever held: `system` (the
// init handshake) and `rate_limit_event` (telemetry the gateway ignores).
// Anything else — assistant content, a result, a line we cannot parse — ends
// the hold immediately, in arrival order, and the shim is a passthrough for
// the rest of the launch.
const HOLD_CAP_BYTES = 256 * 1024;
/**
 * How long the preamble may be held before it is released regardless. A hard
 * model limit is a pre-flight refusal and arrives in well under a second, so
 * this never costs a real retry — it exists so that a CLI which sends its init
 * record and then thinks for a long time cannot have that record sat on. The
 * gateway's own no-output watchdog floor is 180s (index.ts), an order of
 * magnitude above this, so the hold can never be what trips it.
 */
const HOLD_MAX_MS = Number(process.env.MULTI_CLAWD_HOLD_MAX_MS ?? 10_000);
/**
 * Ceiling on the hold when the CLI itself reports that it is retrying (#68):
 * each `system`/`api_retry` record names the sleep before the next attempt,
 * and sitting on the init record for that long costs the user nothing they
 * would otherwise have. Bounded well under the gateway's 180s no-output
 * floor (index.ts) so an extended hold can never be what trips it.
 */
const HOLD_RETRY_MAX_MS = Math.min(
  Number(process.env.MULTI_CLAWD_HOLD_RETRY_MAX_MS ?? 120_000),
  150_000,
);
/** Grace added to a reported retry delay, for the attempt itself. */
const HOLD_RETRY_GRACE_MS = 5_000;
let held: string[] = [];
let heldBytes = 0;
let holdTail = "";
let retryUsed = false;
let pendingRetryCause: RetryCause | undefined;
let sawTerminalFailure = false;

function isPreambleRecord(line: string): boolean {
  if (line.length === 0) return true;
  try {
    const record = JSON.parse(line) as { type?: unknown; message?: { model?: unknown } };
    if (record.type === "system" || record.type === "rate_limit_event") return true;
    // Captured from the real CLI (2.1.268) refusing a capped model: the limit
    // arrives as `rate_limit_event` → an `assistant` record whose model is
    // `<synthetic>` and whose text IS the refusal → the `is_error` result. The
    // synthetic record is the CLI's own notice, not model output — nothing was
    // generated and the user is owed none of it — so holding it is what lets
    // the retry see the error that follows. Without this the hold released one
    // record too early and the fix never fired in production, only in tests.
    if (record.type === "assistant" && record.message?.model === "<synthetic>") return true;
    return false;
  } catch {
    // Unclassifiable bytes are not ours to sit on.
    return false;
  }
}

/** Flush everything held, in order, and become a plain passthrough. */
function releaseHeldOutput(): void {
  if (held.length > 0) {
    forward.push(Buffer.from(held.join(""), "utf8"));
    held = [];
    heldBytes = 0;
  }
  if (holdTail.length > 0) {
    forward.push(Buffer.from(holdTail, "utf8"));
    // Lines completed inside the tail have not been observed yet — hand them
    // to the scanner so releasing the hold never costs us telemetry.
    scanner.push(holdTail);
    holdTail = "";
  }
  retryArmed = false;
  stdinReplay = [];
}

function readSiblingState(file: string) {
  return readHealthStateFile(file);
}

/**
 * Re-spawn this turn on a healthy sibling only from the original child's
 * close handler. Returns true when the completed attempt has been replaced;
 * its held failure must then not be forwarded downstream.
 */
/** Why the shim is retrying: a spent window, a provider-side transient (#68), or a billing refusal (#126). */
type RetryCause =
  | { kind: "model_limit" }
  | { kind: "transient"; detail: TransientApiError }
  | { kind: "billing"; detail: BillingRefusal };

function describeCause(cause: RetryCause): string {
  if (cause.kind === "model_limit") return "model limit";
  if (cause.kind === "billing") {
    return `billing refusal (${cause.detail.kind}${cause.detail.status !== undefined ? ` ${cause.detail.status}` : ""})`;
  }
  const d = cause.detail;
  return `transient provider error (${d.kind}${d.status !== undefined ? ` ${d.status}` : ""})`;
}

function attemptRetry(cause: RetryCause): boolean {
  if (!retryArmed || retryUsed) return false;
  // #221: the pool is held while a member's organisation has disabled
  // subscription access, and a hop is the automatic move to another account
  // that the hold refuses at launch. The refusal this turn met is passed
  // through as it is; nothing is killed and no session is moved.
  const heldBy = orgDeniedPoolMembers(poolStateFiles, readSiblingState, Date.now());
  if (heldBy.length > 0) {
    process.stderr.write(
      `[multi-clawd shim] ${describeCause(cause)} on ${accountId}, and the pool is stopped ` +
        `(${heldBy.join(", ")} refused by ${heldBy.length === 1 ? "its" : "their"} organization) — ` +
        `not retrying on another account; passing the failure through to the host's chain\n`,
    );
    return false;
  }
  const model = effectiveModelId();
  const target = chooseLaunchableRetryAccount({
    roster: retryRoster,
    readState: readSiblingState,
    modelId: model,
    nowMs: Date.now(),
    // A transient leaves THIS account unspent, so a sibling the pool believes
    // is spent is not worth a launch; only an idle sibling takes the hop. A
    // limit or a billing refusal (#126) means this account is OUT, so a
    // sibling overdue a re-probe is the same trade either way (#26).
    allowOverdueProbe: cause.kind !== "transient",
    // A token-file sibling's token is read here, at the moment of the retry,
    // and goes only into the retried child's env (retry-plan.ts #2).
    materialize: (account) => materializeRetryAccount(account, (path) => readFileSync(path, "utf8")),
    onSkip: (id, reason) =>
      process.stderr.write(
        `[multi-clawd shim] not retrying onto ${id}: its declared credential did not resolve (${reason})\n`,
      ),
  });
  // Declining leaves the release to the caller, which still holds the line
  // that caused this and must emit it in order (#68 review: releasing here
  // wrote the bytes AFTER that line first and then stranded the line itself).
  if (!target) {
    process.stderr.write(
      `[multi-clawd shim] ${describeCause(cause)} on ${accountId} with no healthy sibling to retry onto — ` +
        `passing the failure through to the host's chain\n`,
    );
    return false;
  }
  // A resumed turn takes its conversation with it, as it stood before the
  // refused attempt wrote to it. If that cannot be done the retry is off: a
  // sibling launched without the transcript would answer a different question.
  if (resumeSnapshot) {
    try {
      handoverSnapshotTo(resumeSnapshot, effectiveConfigDir(target.env));
    } catch (err) {
      process.stderr.write(
        `[multi-clawd shim] ${describeCause(cause)} on ${accountId}, but session ` +
          `${resumeSnapshot.sessionId.slice(0, 8)} could not be handed to ${target.id} ` +
          `(${err instanceof Error ? err.message : String(err)}) — ` +
          `passing the failure through to the host's chain\n`,
      );
      return false;
    }
  }
  retryUsed = true;
  retryArmed = false;
  const reason: HistoryReason =
    cause.kind === "model_limit" ? "model_limit" : cause.kind === "billing" ? "billing" : "transient";
  recordHistory(stateFile, { at: new Date().toISOString(), kind: "retry", accountId,
    toAccountId: target.id, modelId: model, reason });
  // A rotation is a confirmed hop to a different account. Retry selection is
  // unchanged; only the journal decides whether this retry counts as one.
  if (target.id !== accountId) recordHistory(stateFile, { at: new Date().toISOString(),
    kind: "rotation", accountId, toAccountId: target.id, modelId: model, reason });
  process.stderr.write(
    `[multi-clawd shim] ${describeCause(cause)} on ${accountId}${model ? ` for ${model}` : ""} — ` +
      `retrying this turn on ${target.id}${
        resumeSnapshot ? `, session ${resumeSnapshot.sessionId.slice(0, 8)} handed over` : ""
      } (nothing forwarded downstream yet)\n`,
  );
  // The failed attempt is never shown: its preamble described a session the
  // user will never see, and its error is the bug.
  held = [];
  heldBytes = 0;
  holdTail = "";
  // Identity swap: every byte and every state write from here belongs to the
  // sibling, including the credential-recovery clear at exit.
  accountId = target.id;
  stateFile = target.stateFile;
  state = { accountId, windows: {} };
  sawAuthFailure = false;
  sawBillingRefusal = false;
  // The refusal belonged to the account that was left; what the sibling does
  // from here is judged on its own.
  sawModelLimit = false;
  recordedLimitDisplayName = undefined;
  sawSuccessResult = false;
  child = spawn(command, childArgs, {
    stdio: ["pipe", "pipe", "inherit"],
    env: buildRetryEnv(launchEnv, target),
    ...(claudeArgv0 ? { argv0: claudeArgv0 } : {}),
  });
  child.once("spawn", () => recordHistory(stateFile, { at: new Date().toISOString(),
    kind: "served", accountId, modelId: effectiveModelId() }));
  attachChildHandlers();
  for (const chunk of stdinReplay) writeChildStdin(chunk);
  if (stdinEnded) endChildStdin();
  stdinReplay = [];
  return true;
}

function onArmedChunk(chunk: Buffer): void {
  holdTail += chunk.toString("utf8");
  while (retryArmed) {
    const idx = holdTail.indexOf("\n");
    if (idx < 0) break;
    const raw = holdTail.slice(0, idx + 1);
    holdTail = holdTail.slice(idx + 1);
    const line = raw.trim();
    // Preserve #77's lock around refusal observations. The sibling read has
    // its own decision window at natural close; never hold a lock while waiting.
    // No state file means nothing is persisted to coordinate on. The lock
    // helper rejects relative paths before creating anything.
    const releaseDecision = stateFile &&
      (parseModelLimitError(line) || parseBillingRefusal(line) || parseTransientApiError(line))
      ? acquireShimLock(`${stateFile}.retry`)
      : undefined;
    try {
      observeLine(line);
      let cause: RetryCause | undefined;
      if (parseModelLimitError(line)) {
        cause = { kind: "model_limit" };
      } else if (!sawModelLimit && !sawAuthFailure) {
        // #126: a billing refusal takes the same single hop as a limit — the
        // account is out, for every model — and observeLine has already
        // recorded the cooldown against it.
        const billing = parseBillingRefusal(line);
        if (billing) {
          cause = { kind: "billing", detail: billing };
        } else if (!sawBillingRefusal) {
          // #68: a provider error that survived the CLI's own retries gets the
          // same single hop, but records nothing against this account. A spent
          // window, dead login or billing refusal earlier in the stream keeps
          // it off this path.
          const transient = parseTransientApiError(line);
          if (transient) cause = { kind: "transient", detail: transient };
        }
      }
      // Notices are not terminal: preserve the original until natural close.
      if (cause && (!pendingRetryCause || cause.kind === "model_limit")) {
        pendingRetryCause = cause;
      }
      let terminalFailure = false;
      try {
        const record = JSON.parse(line);
        terminalFailure = record.type === "result" && record.is_error === true;
      } catch { /* Non-JSON releases the hold below. */ }
      if (terminalFailure) sawTerminalFailure = true;
      const retryNotice = parseApiRetryNotice(line);
      if (retryNotice) extendHold(retryNotice.retryDelayMs + HOLD_RETRY_GRACE_MS);
      held.push(raw);
      heldBytes += Buffer.byteLength(raw);
      if ((!isPreambleRecord(line) && !(terminalFailure && pendingRetryCause && !sawAuthFailure)) || heldBytes > HOLD_CAP_BYTES) {
        releaseHeldOutput();
        return;
      }
    } finally {
      releaseDecision?.();
    }
  }
  if (retryArmed && heldBytes + Buffer.byteLength(holdTail) > HOLD_CAP_BYTES) {
    releaseHeldOutput();
  }
  if (!retryArmed && holdTail.length > 0) {
    // Disarmed while this chunk was being drained: the remainder is ordinary
    // stream now.
    const rest = holdTail;
    holdTail = "";
    forward.push(Buffer.from(rest, "utf8"));
    scanner.push(rest);
  }
}

let holdTimer: NodeJS.Timeout | undefined;
const holdStartedAt = Date.now();
let holdDeadline = holdStartedAt + HOLD_MAX_MS;

function armHoldTimer(): void {
  if (holdTimer) clearTimeout(holdTimer);
  holdTimer = setTimeout(() => {
    if (!retryArmed) return;
    process.stderr.write(
      `[multi-clawd shim] in-turn retry window closed after ${Date.now() - holdStartedAt}ms — releasing the stream\n`,
    );
    releaseHeldOutput();
  }, Math.max(0, holdDeadline - Date.now()));
  holdTimer.unref?.();
}

/** Push the hold deadline out by `ms`, never past HOLD_RETRY_MAX_MS from launch (#68). */
function extendHold(ms: number): void {
  if (!retryArmed) return;
  const wanted = Date.now() + ms;
  const ceiling = holdStartedAt + HOLD_RETRY_MAX_MS;
  const next = Math.min(wanted, ceiling);
  if (next <= holdDeadline) return;
  holdDeadline = next;
  armHoldTimer();
}

if (retryArmed) armHoldTimer();

function onPassthroughChunk(chunk: Buffer): void {
  forward.push(chunk); // passthrough first, always (a held result line excepted, #97)
  scanner.push(chunk.toString("utf8"));
}

function attachChildHandlers(): void {
  const armedForThisChild = retryArmed;
  child.stdout.on("data", (chunk: Buffer) => {
    if (armedForThisChild && retryArmed) onArmedChunk(chunk);
    else onPassthroughChunk(chunk);
  });
  child.stdout.on("end", () => {
    // Release an incomplete attempt, but keep a complete retryable failure.
    // EOF is not process completion: cleanup may still be running.
    if (retryArmed && (!sawTerminalFailure || holdTail.length > 0)) releaseHeldOutput();
    if (!retryArmed) forward.flush();
    scanner.flush();
  });
  child.on("close", onChildClose);
  child.on("error", onChildError);
  child.stdin.on("error", onChildStdinError);
}

/**
 * `child.stdin` had no error listener, so the EPIPE from forwarding into a
 * child that had already closed its read end became an unhandled 'error'
 * event and killed the shim — before onChildClose could hop the turn to a
 * sibling or hand the child's exit code downstream (#147). A broken or
 * finished pipe is ordinary lifecycle and says nothing the child's own close
 * will not; anything else is reported once and is still never fatal.
 */
function onChildStdinError(err: Error): void {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ERR_STREAM_WRITE_AFTER_END") return;
  process.stderr.write(`[multi-clawd shim] stdin to claude failed: ${String(err)}\n`);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    child.kill(signal);
  });
}

/**
 * A clean exit with no auth failure in the stream proves this account's login
 * works right now, so any recorded credential failure is stale and must be
 * cleared — otherwise an account that has since been re-authenticated stays
 * benched, and then reported unproven, until something else clears it (#8,
 * "clear on a successful execution"). Conditional on a failure actually being on disk so the common
 * path adds no write at all.
 */
function clearRecordedAuthFailureOnSuccess(): void {
  if (!stateFile || sawAuthFailure) return;
  try {
    const recorded = readPersistedState()?.credential;
    if (recorded?.status !== "failed") return;
    // #221: an organisation denial holds the whole pool, so the evidence
    // that lifts it is stricter than for a dead login. A clean exit is not
    // enough — the CLI can exit 0 having delivered a refusal as its result —
    // and neither is a launch that was already running when the denial was
    // recorded, whose answer may predate it. It takes a real, non-error
    // result from a launch started after the denial.
    // The denial's OWN time is compared: a later ordinary failure re-stamps
    // `seenAt` without ending the denial, and must not block the lift.
    if (isOrgAccessDenial(recorded) && (!sawSuccessResult || (orgDenialSeenAt(recorded) ?? recorded.seenAt) > shimStartedAt)) return;
    state = clearCredentialFailure(state, Date.now());
    persistState();
    process.stderr.write(
      `[multi-clawd shim] auth recovered for ${accountId} — credential exclusion cleared\n`,
    );
  } catch {
    // Best-effort. A failed clear leaves the record standing (it no longer
    // expires), and while a proven sibling serves this account is not picked
    // again; `multi-clawd login <id>` or `doctor --probe` clears it then.
  }
}

/**
 * A turn that ended in a real result proves the provider is billing this
 * account again (#126), so a recorded refusal is stale: clear it rather than
 * wait out the cooldown. A clean exit alone is NOT that proof — the CLI can
 * exit 0 having delivered a refusal (a model limit, say) as its result, and
 * clearing on that would end a live cooldown and report a recovery that never
 * happened. Three conditions, as for a model rejection: a clean exit, a
 * non-error result actually seen in the stream, and no billing refusal in the
 * same launch. Conditional on a refusal being on disk, so the common path
 * adds no write.
 */
function clearRecordedBillingRefusalOnSuccess(): void {
  if (!stateFile || !sawSuccessResult || sawBillingRefusal) return;
  try {
    if (readPersistedState()?.billing?.status !== "refused") return;
    state = clearBillingRefusal(state, Date.now());
    persistState();
    process.stderr.write(
      `[multi-clawd shim] billing recovered for ${accountId} — billing cooldown cleared\n`,
    );
  } catch {
    // Best-effort: the cooldown's own TTL is the backstop.
  }
}

/**
 * A turn that ended in a real result proves this account is serving this model
 * right now, so any rejection recorded against the model is stale (#26). Until
 * this existed nothing a successful launch wrote could displace a model
 * rejection — it stood until the reset it had quoted, and an account the
 * provider had un-limited early stayed benched for days.
 *
 * Three conditions, all required: a clean exit, a non-error result actually
 * seen in the stream, and no limit refusal in the same launch. Conditional on
 * a rejection being on disk, so the common path adds no write.
 */
function clearRecordedModelRejectionOnSuccess(): void {
  if (!stateFile || !sawSuccessResult || sawModelLimit) return;
  try {
    const model = effectiveModelId();
    if (!model) return;
    const disk = readPersistedState();
    if (!disk) return;
    const now = Date.now();
    const cleared = clearModelRejection(disk, model, now);
    if (!cleared.changed) return;
    // Carry only the rewritten records into the live state and let the normal
    // read-merge-write persist them: newest-seenAt-wins is what makes the
    // clear stick, and everything else on disk is left to the merge.
    const windows = { ...state.windows };
    for (const [key, w] of Object.entries(cleared.state.windows)) {
      if (disk.windows[key] !== w) windows[key] = w;
    }
    state = { ...state, updatedAt: now, windows };
    persistState();
    process.stderr.write(
      `[multi-clawd shim] ${model} served by ${accountId} — model rejection cleared\n`,
    );
  } catch {
    // clearing is best-effort; the rejection's own reset is the backstop
  }
}

function onChildClose(code: number | null, signal: NodeJS.Signals | null): void {
  // Sole replay boundary: close confirms completion and drained stdio.
  // Re-read sibling state under #77's decision lock at this later boundary.
  if (!signal && retryArmed && sawTerminalFailure && !sawSuccessResult &&
      !sawAuthFailure && pendingRetryCause) {
    const releaseDecision = stateFile ? acquireShimLock(`${stateFile}.retry`) : undefined;
    try {
      if (attemptRetry(pendingRetryCause)) return;
    } finally {
      releaseDecision?.();
    }
  }
  if (retryArmed) releaseHeldOutput();
  forward.flush();
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  // flush() on stdout 'end' already ran for a normal close; this only covers
  // the state write, which must happen before we hand over the exit code.
  if ((code ?? 0) === 0) {
    clearRecordedAuthFailureOnSuccess();
    clearRecordedBillingRefusalOnSuccess();
    clearRecordedModelRejectionOnSuccess();
    if (affinity && sessionId && sawSuccessResult && !sawAuthFailure && !sawModelLimit && !sawBillingRefusal) {
      recordSessionPin(affinity.file, sessionId, accountId, Date.now(), affinity.ttlMs);
    }
  }
  process.exit(code ?? 0);
}

function onChildError(err: Error): void {
  process.stderr.write(`[multi-clawd shim] failed to spawn claude: ${String(err)}\n`);
  process.exit(127);
}

attachChildHandlers();
