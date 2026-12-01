/**
 * multi-clawd
 * Register additional Claude Code logins as first-class OpenClaw CLI backends,
 * so failover can pool multiple Claude accounts before dropping a model tier —
 * with the full skills/MCP harness intact on every account.
 *
 * How it works (verified against OpenClaw 2026.8.1):
 * - `api.registerCliBackend(...)` mirrors the bundled `claude-cli` backend
 *   (same argv, jsonl stream parsing, `bundleMcp` claude-config-file bridge,
 *   always-on native tools, native compaction) but scoped to one account id.
 * - `registerCliBackend` does NOT contribute a model catalog. The bundled
 *   Anthropic plugin makes `claude-cli/*` resolvable through its manifest
 *   `modelCatalog.providers` static rows — but the resolver only reads
 *   manifest static rows from plugins with origin "bundled"
 *   (model.static-catalog listBundledStaticCatalogPlugins), so an installed
 *   extension cannot use that path. Instead we register a minimal
 *   `ProviderPlugin` per account that implements `resolveDynamicModel` —
 *   the plugin dynamic-model hook the resolver consults on every lookup
 *   (resolvePluginDynamicModelWithRegistry → runProviderDynamicModel). This
 *   is what makes `claw2/claude-fable-5` resolvable without any
 *   `baseUrl`/API key. `augmentModelCatalog` additionally feeds the model
 *   catalog list (`openclaw models list`).
 * - `hostOwnedTools: ["exec", "process"]` mirrors the bundled backend on
 *   OpenClaw >= 2026.10.10: core routes shell commands through its own `exec`
 *   tool for normal turns and `resolveExecutionArgs` disables native Bash
 *   (tool-cap.ts, #136); older gateways ignore the field.
 * - `prepareExecution(ctx)` injects the account's own login into the child
 *   process env (`CLAUDE_CONFIG_DIR` + `CLAUDE_CODE_OAUTH_TOKEN`). The runner
 *   applies `clearEnv` to the host env first and merges prepared env after,
 *   so stripping the main account's ambient Claude vars is safe.
 * - `resolveSyntheticAuth` mirrors the bundled backend's synthetic auth so
 *   status/failover surfaces treat the backend as authenticated without an
 *   OpenClaw auth profile: a token account reports its token (mode "token");
 *   a CLI-login account reports the host's non-secret `oauth:<provider>`
 *   marker when its stored login is usable (runtime-auth.ts, #39), which is
 *   what OpenClaw >= 2026.10 needs to list the models as available.
 */
import {
  definePluginEntry,
  type OpenClawPluginApi,
  type ProviderPlugin,
  type ProviderRuntimeModel,
} from "openclaw/plugin-sdk/plugin-entry";
import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import { homedir } from "node:os";
import { multiClawdStateDir, openclawConfigPath } from "./openclaw-paths.js";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MODEL_ALIASES,
  buildCatalogEntries,
  canonicalModelId,
  isModernClaudeModelId,
  resolveModelSpec,
} from "./models.js";
import { decideDegradation, matchesPin } from "./degrade.js";
import { resolveExecMode, permissionModeArgs } from "./exec-policy.js";
import { resolveBaseModelIds } from "./catalog-source.js";
import {
  allCredentialFailed,
  billingRefusalFor,
  classifyAccountHealth,
  credentialFailureFor,
  lastAuthSuccessAt,
  orgAccessDeniedMembers,
  overdueProbeAccount,
  pickPoolAccountForLaunch,
  poolStrategy,
  sevenDayReset,
  type PoolStrategy,
} from "./health.js";
import { decideStickySelection, type StickyEntry } from "./sticky.js";
import { HISTORY_FILE, readHistory, recordHistory } from "./history.js";
import { spreadStatsFromHistory, spreadWindowMs, withSpreadStats } from "./spread.js";
import {
  DEFAULT_SESSION_AFFINITY_TTL_MS, launchSessionId, readSessionPin, SESSION_AFFINITY_ENV,
} from "./session-affinity.js";
import {
  mergeHealthStates,
  parseStoredState,
  recordCredentialFailure,
  type AccountHealthState,
} from "./shim-core.js";
import {
  createTokenRefResolver,
  isSecretRefShape,
  type TokenRefResolver,
} from "./token-resolution.js";
import { resolveSecretRefValues } from "openclaw/plugin-sdk/secret-ref-runtime";
import { POOL_HOST_OWNED_TOOLS, resolvePoolExecutionArgs } from "./tool-cap.js";
import { POOL_STATE_FILES_ENV, RETRY_ROSTER_ENV } from "./retry-plan.js";
import { SESSION_DIRS_ENV } from "./session-handover.js";
import { CLAUDE_MANUAL_COMPACTION, declaresManualCompaction } from "./manual-compaction.js";
import {
  addAlert,
  alertKeysWithPrefix,
  clearAlert,
  pendingAlertText,
  type AlertState,
} from "./alerts.js";
import { healthStateFile, usageStateFile, clearAccountCredentialFailure } from "./credential-state.js";
import { persistHealthState, readHealthStateFile } from "./health-journal.js";
import {
  createUsagePollController,
  effectiveUsagePollInterval,
  effectiveUsageWarnThreshold,
  usageAlertPrefix,
  usagePoolAlertKey,
  type FetchLike,
  type UsagePollConfig,
  type UsagePollMember,
  type UsagePollReport,
} from "./usage-poll.js";
export { healthStateFile, usageStateFile, clearAccountCredentialFailure };
import {
  accountConfigDir,
  AccountCredentialError,
  buildAccountChildEnv,
  credentialFailureText,
  parseSetupTokenFile,
  tokenFileModeWarning,
  validateAccountTokenSources,
} from "./account-env.js";
import {
  diffCatalogModels,
  formatNewModelNotice,
  type KnownModelsState,
} from "./model-currency.js";
import {
  assessAccountCredential,
  createRefProbeTracker,
  type CredentialIo,
  type RefProbeTracker,
} from "./login-health.js";
import { createSystemCredentialIo, readKeychainItemAsync } from "./credential-store.js";
import {
  createLoginAuthCache,
  loginAuthEligible,
  poolRuntimeAuth,
  refuseRuntimeAuthMarker,
  type LoginAuthCache,
  type RuntimeAuthResult,
} from "./runtime-auth.js";
import { collectDirectMembers, type DirectConfig } from "./direct-route.js";
import { createDirectOrderController, isValidAgentId } from "./direct-sync.js";
import { createOpenclawRunner } from "./openclaw-runner.js";
import { materialiseRuntime } from "./runtime-home.js";
import { CLAUDE_ARGV0_ENV, CLAUDE_BIN_ENV, resolveClaudeExecutable } from "./claude-command.js";
import { createShimExecute } from "./shim-transport.js";

// OpenClaw 2026.8.1 accidentally ships these runtime subpaths without their
// declaration files. Derive the backend contract from the stable registration
// API instead; this remains valid on the declared 2026.8.1+ compatibility range.
type CliBackendPlugin = Parameters<OpenClawPluginApi["registerCliBackend"]>[0];
/**
 * The SDK pinned for the build (2026.8.1) predates `hostOwnedTools`; OpenClaw
 * 2026.10.10+ reads it and older gateways ignore the unknown field. Widening
 * the literal's type keeps the declaration next to the contract it belongs to
 * instead of bolting it on afterwards.
 */
export type PoolCliBackend = CliBackendPlugin & { hostOwnedTools?: readonly string[] };
type CliBackendPrepareExecution = NonNullable<CliBackendPlugin["prepareExecution"]>;
type CliBackendPrepareExecutionContext = Parameters<CliBackendPrepareExecution>[0];
type CliBackendPreparedExecution = Awaited<ReturnType<CliBackendPrepareExecution>>;
type CliBackendExecuteFn = NonNullable<NonNullable<CliBackendPreparedExecution>["execute"]>;

const CLI_FRESH_WATCHDOG_DEFAULTS = {
  noOutputTimeoutRatio: 0.8,
  minMs: 180_000,
  maxMs: 600_000,
};
const CLI_RESUME_WATCHDOG_DEFAULTS = {
  noOutputTimeoutRatio: 0.3,
  minMs: 60_000,
  maxMs: 180_000,
};

export interface AccountConfig {
  id: string;
  label?: string;
  /** Exclude from pool, retries, affinity and direct order until re-enabled. */
  disabled?: boolean;
  /**
   * Use the machine's native Claude login (default config dir + OS keychain).
   * No configDir/token: on macOS the keychain is only consulted when
   * CLAUDE_CONFIG_DIR is unset, so a native account must not override it.
   */
  native?: boolean;
  configDir?: string;
  oauthTokenFile?: string;
  oauthTokenRef?: Record<string, unknown>;
  /** Extra model ids to expose for this account beyond the mirrored catalog. */
  models?: string[];
  /** Model used for live probes (openclaw models status). */
  defaultModel?: string;
  /**
   * v1.9: also serve the gateway's direct `anthropic/*` route through an
   * OpenClaw auth profile. Absent = CLI-only, exactly as before.
   */
  direct?: DirectConfig;
}

/** Mirrors the bundled claude-cli backend argv (extensions/anthropic/cli-backend.ts). */
const BASE_ARGS = [
  "-p",
  "--output-format",
  "stream-json",
  "--include-partial-messages",
  "--verbose",
  "--setting-sources",
  "user",
  "--allowedTools",
  "mcp__openclaw__*",
  "--disallowedTools",
  "ScheduleWakeup,CronCreate,Bash(run_in_background:true),Monitor",
];

/**
 * Mirrors CLAUDE_CLI_CLEAR_ENV from OpenClaw 2026.8.1's bundled backend, then
 * keeps CLAUDE_CONFIG_DIR as a multi-account extra: native accounts must not
 * inherit a host-set config dir, or they stop using the default login/keychain.
 * The runner deletes these from the inherited env BEFORE merging the env
 * returned by prepareExecution, so our injected vars survive.
 */
export const CLEAR_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_API_KEY_OLD",
  "ANTHROPIC_API_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_UNIX_SOCKET",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_DISABLE_1M_CONTEXT",
  "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING",
  "MAX_THINKING_TOKENS",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_PLUGIN_CACHE_DIR",
  "CLAUDE_CODE_PLUGIN_SEED_DIR",
  "CLAUDE_CODE_REMOTE",
  "CLAUDE_CODE_USE_COWORK_PLUGINS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_VERTEX",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
  "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
  "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
  "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
  "OTEL_LOGS_EXPORTER",
  "OTEL_METRICS_EXPORTER",
  "OTEL_SDK_DISABLED",
  "OTEL_TRACES_EXPORTER",
];

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return resolve(p);
}

function pluginConfigFromRoot(root: unknown, pluginId: string): Record<string, unknown> | undefined {
  if (typeof root !== "object" || root === null) return undefined;
  const entries = (root as { plugins?: { entries?: Record<string, unknown> } }).plugins?.entries;
  const entry = entries?.[pluginId];
  if (typeof entry !== "object" || entry === null) return undefined;
  const config = (entry as { config?: unknown }).config;
  return typeof config === "object" && config !== null && !Array.isArray(config)
    ? config as Record<string, unknown>
    : undefined;
}

/**
 * Token plumbing (v0.3): tokens come from a plaintext file (`oauthTokenFile`,
 * legacy), a secret reference resolved through the gateway's own configured
 * secret providers (`oauthTokenRef`, preferred — same `{source, provider, id}`
 * shape OpenClaw uses for every other secret in openclaw.json), or nowhere
 * (native / config-dir logins). Values are never logged; they ride only in
 * the child process env.
 *
 * The ref resolver is created per register() pass and bound to the live
 * runtime config so provider changes are picked up on rebuilds. The launch
 * path resolves asynchronously with a short cache; sync-only surfaces
 * (resolveSyntheticAuth) peek the warm cache instead of blocking.
 */
let activeTokenResolver: TokenRefResolver | undefined;

/**
 * Operator-alert state, surfaced via the heartbeat_prompt_contribution hook:
 * the agent's next heartbeat carries pending alerts, so they reach the
 * operator through the normal channel (e.g. Telegram) instead of dying as
 * journal lines. Module-level on purpose — registry rebuilds re-run
 * register(), and alerts must survive them.
 */
let alertState: AlertState = { alerts: [] };
let loginProbeTimer: ReturnType<typeof setInterval> | undefined;
/**
 * Which pool member each live `billing:<pool>:<account>` alert is about, so a
 * heartbeat can re-check the key against the account's current state (#126).
 * Keyed by alert key; module-level for the same reason alertState is.
 */
const billingAlertSources = new Map<string, { poolId: string; accountId: string }>();
const BILLING_ALERT_PREFIX = "billing:";

function billingAlertText(poolId: string, accountId: string, reason: string | undefined): string {
  return `pool ${poolId}: account "${accountId}" is excluded — ${reason ?? "the provider refused it for billing"}`;
}

/**
 * Raise (or refresh) the billing alert for one member from its CURRENT verdict.
 * The TTL is the remainder of the cooldown, so even a heartbeat that never
 * re-derives it cannot show the alert past the moment the verdict ends.
 */
function raiseBillingAlert(
  poolId: string,
  accountId: string,
  health: { reason?: string; resumeAt?: number },
  nowMs: number,
): void {
  const key = `${BILLING_ALERT_PREFIX}${poolId}:${accountId}`;
  billingAlertSources.set(key, { poolId, accountId });
  raiseAlert({
    key,
    severity: "error",
    text: billingAlertText(poolId, accountId, health.reason),
    ttlMs: health.resumeAt !== undefined ? Math.max(0, health.resumeAt - nowMs) : undefined,
  });
}

function clearBillingAlert(key: string): void {
  billingAlertSources.delete(key);
  alertState = clearAlert(alertState, key);
}

/**
 * The registered pool's enabled members, so a heartbeat can check for an
 * organisation denial (#221) without waiting for the next pooled launch.
 * One pool per config; replaced on every registration pass.
 */
let heldPoolSource: { poolId: string; memberIds: string[] } | undefined;
const POOL_HELD_ALERT_PREFIX = "pool-held:";

function poolHeldText(
  poolId: string,
  held: ReadonlyArray<{ id: string; health: { reason?: string } }>,
): string {
  return (
    `pool ${poolId}: stopped — ` +
    held
      .map((v) => `account "${v.id}": ${v.health.reason ?? "its organization has disabled subscription access"}`)
      .join("; ") +
    `. The pool will not route to another account on its own while this stands.`
  );
}

/**
 * Raise the hold alert and retire the alerts it supersedes (#221). While the
 * pool is held no launch reaches the sweeps that normally end them, so
 * without this an earlier "account is unproven — fix with `multi-clawd
 * login`" for the denied account, or an "every account is exhausted" whose
 * windows have since reset, would keep reaching the operator beside the hold
 * and contradict it. Alerts about OTHER members' logins are left alone: they
 * are still true and still need their own fix.
 */
function raisePoolHeldAlert(
  poolId: string,
  held: ReadonlyArray<{ id: string; health: { reason?: string } }>,
): string {
  const text = poolHeldText(poolId, held);
  raiseAlert({ key: `${POOL_HELD_ALERT_PREFIX}${poolId}`, severity: "error", text });
  for (const v of held) alertState = clearAlert(alertState, `credential:${poolId}:${v.id}`);
  alertState = clearAlert(alertState, `pool-credentials:${poolId}`);
  for (const key of alertKeysWithPrefix(alertState, `pool-exhausted:${poolId}:`)) {
    alertState = clearAlert(alertState, key);
  }
  return text;
}

/**
 * The hold alert says what is true NOW (#221), like the billing alert. The
 * denial is recorded by the shim during a turn, and the hold ends on a turn
 * the operator runs outside the pool — neither passes through the pool's
 * prepareExecution — so every surfacing re-reads the members' state: a
 * denial that has just been recorded is announced without waiting for the
 * next launch to be refused, and one that has been resolved stops being
 * announced. Reads state files only; nothing is launched.
 */
function reconcilePoolHeldAlert(nowMs: number): void {
  const source = heldPoolSource;
  for (const key of alertKeysWithPrefix(alertState, POOL_HELD_ALERT_PREFIX)) {
    if (!source || key !== `${POOL_HELD_ALERT_PREFIX}${source.poolId}`) alertState = clearAlert(alertState, key);
  }
  if (!source) return;
  const key = `${POOL_HELD_ALERT_PREFIX}${source.poolId}`;
  const held: Array<{ id: string; health: { reason?: string } }> = [];
  for (const id of source.memberIds) {
    const health = credentialFailureFor(readHealthState(id), nowMs);
    if (health?.orgAccessDenied) held.push({ id, health });
  }
  if (held.length > 0) raisePoolHeldAlert(source.poolId, held);
  else alertState = clearAlert(alertState, key);
}

/**
 * A billing alert must say what is true NOW, not what was true at the last
 * pooled launch (#126 review). The verdict ends on its own after the cooldown
 * and early on a successful turn — and a successful turn can come from a
 * direct launch, a login or a probe, none of which pass through the pool's
 * prepareExecution. So every surfacing re-reads the account's state: expired
 * or recovered means cleared; still refused means refreshed wording.
 */
function reconcileBillingAlerts(nowMs: number): void {
  for (const key of alertKeysWithPrefix(alertState, BILLING_ALERT_PREFIX)) {
    const source = billingAlertSources.get(key);
    if (!source) {
      // Raised by an older build, or the map was lost: nothing to re-check it
      // against, so do not let it outlive a verdict it cannot see.
      alertState = clearAlert(alertState, key);
      continue;
    }
    const health = billingRefusalFor(readHealthState(source.accountId), nowMs);
    if (health) raiseBillingAlert(source.poolId, source.accountId, health, nowMs);
    else clearBillingAlert(key);
  }
}

function raiseAlert(alert: Parameters<typeof addAlert>[1]): void {
  alertState = addAlert(alertState, alert, Date.now());
}

/**
 * Exactly what the operator's next heartbeat would carry — the one thing they
 * actually see of this module's alert state. Exported because a rendered line
 * that no longer matches reality is itself the bug (#15), so it has to be
 * assertable from a test rather than only observable in a live Telegram wake.
 */
export function pendingOperatorAlerts(nowMs: number): string | undefined {
  ingestAlertSpool();
  reconcileBillingAlerts(nowMs);
  reconcilePoolHeldAlert(nowMs);
  return pendingAlertText(alertState, nowMs);
}

/**
 * Out-of-process components (the eviction watchdog) can't reach alertState,
 * so they append alerts to a spool file; each heartbeat ingests and clears it.
 */
function ingestAlertSpool(): void {
  const spool = join(multiClawdStateDir(), "alerts-spool.jsonl");
  let raw: string;
  try {
    raw = readFileSync(spool, "utf8");
  } catch {
    return;
  }
  try {
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const alert = JSON.parse(line) as {
          key?: string;
          severity?: string;
          text?: string;
          at?: number;
        };
        if (typeof alert.key === "string" && typeof alert.text === "string") {
          alertState = addAlert(
            alertState,
            {
              key: alert.key,
              severity: alert.severity === "error" ? "error" : "info",
              text: alert.text,
            },
            alert.at ?? Date.now(),
          );
        }
      } catch {
        // one bad line must not block the rest
      }
    }
    rmSync(spool, { force: true });
  } catch {
    // spool ingest is best-effort
  }
}

const LOGIN_PROBE_INTERVAL_MS = 15 * 60 * 1000;
const LOGIN_PROBE_INITIAL_DELAY_MS = 45 * 1000;

/**
 * Created on first use: the Keychain account it carries is read from the
 * environment, and a probe pass is the first thing that needs it.
 */
let realCredentialIo: CredentialIo | undefined;

/**
 * Login verdicts served to the host's synchronous synthetic-auth surface
 * (#39). The surface only ever reads this cache; the credential source is
 * read asynchronously (warmed at registration, refreshed in the background
 * when stale, fed by the probe), judged by the same rules as the probe with
 * the account's health state as evidence — a recent successful turn proves
 * a refresh, a current `credential_failed` record vetoes outright.
 */
let loginAuthCache: LoginAuthCache | undefined;
let loginAuthWarm: Promise<void> = Promise.resolve();
function loginAuth(): LoginAuthCache {
  return (loginAuthCache ??= createLoginAuthCache({
    io: (realCredentialIo ??= createSystemCredentialIo()),
    readKeychainItemAsync: (service, account) => readKeychainItemAsync(service, account),
    health: (accountId) => {
      const state = readHealthState(accountId);
      return {
        lastSuccessAt: lastAuthSuccessAt(state),
        failed: credentialFailureFor(state, Date.now()) !== undefined,
      };
    },
  }));
}

/**
 * Judge every CLI-login account once, off the registration path, so the
 * host's first catalog discovery finds a verdict instead of a cold cache.
 * Exported with its completion so a test can await what a gateway only waits
 * for in passing.
 */
export function warmLoginAuth(accounts: AccountConfig[]): Promise<void> {
  const cache = loginAuth();
  loginAuthWarm = Promise.all(
    accounts.filter(loginAuthEligible).map((account) => cache.refresh(account)),
  ).then(() => undefined);
  return loginAuthWarm;
}

/** Resolves when the most recent registration's warm-up has finished. */
export function loginAuthWarmed(): Promise<void> {
  return loginAuthWarm;
}

/**
 * Periodic login-health probe: credential *sources* are judged on evidence
 * (an unexpired stored access token, or a successful turn since it expired —
 * never mere presence) so a dead login raises an operator alert instead of
 * silently failing every turn behind a successfully-registered backend.
 * Ref-backed accounts are validated through the async resolver. No quota is
 * spent.
 */
/**
 * Probe state, deliberately at MODULE scope rather than inside
 * startLoginHealthProbe.
 *
 * These were per-call closures, and startLoginHealthProbe is re-called by every
 * register() pass — which the gateway runs on every config rebuild. So each
 * rebuild handed the probe a brand-new tracker and a brand-new "what did I say
 * last time" map. In the 8 Aug case three rebuilds landed inside one resolver
 * outage, and the streak that was supposed to mature after three consecutive
 * failures restarted at zero each time: the account's failure history was
 * erased by an event that has nothing to do with the account.
 *
 * Keyed by account id, pruned when an account leaves the config (below), so
 * history follows the account and not the process's registration cycle.
 */
const refProbeTrackers = new Map<string, RefProbeTracker>();
const lastProbeStatus = new Map<string, string>();

/**
 * Record a probe-observed credential failure so the NEXT pooled launch excludes
 * this account (#8 case 2, gap a). The probe used to log and alert and stop
 * there: selection read quota files only, so a login the probe had already
 * declared dead kept winning every rung for hours.
 *
 * Written on EVERY credential-broken observation, not just the transition into
 * it: the hard exclusion is bounded (CREDENTIAL_FAILED_TTL_MS, 15m, after which
 * the account is only `credential_unverified`) and the probe runs on the same
 * 15m cadence, so a transition-only write would let the exclusion soften under
 * a login that is still dead.
 *
 * Best-effort, like every other health write: no state file is worth a turn.
 */
function recordAccountCredentialFailure(
  accountId: string,
  reason: string,
  nowMs: number,
): void {
  const file = healthStateFile(accountId);
  const state = readHealthStateFile(file) ?? { accountId, windows: {} };
  persistHealthState(file, recordCredentialFailure(state, reason, nowMs));
}

/**
 * One probe pass over the given accounts. Exported (and dependency-injected)
 * so the wiring between a verdict and account selection is testable without
 * waiting out a 15-minute timer.
 */
export async function runLoginHealthProbe(
  accounts: AccountConfig[],
  logger: { error: (m: string) => void; info: (m: string) => void },
  deps: {
    resolver?: TokenRefResolver;
    io?: CredentialIo;
    nowMs?: number;
    /** Account health state, for proof of a recent successful turn. */
    readHealth?: (accountId: string) => AccountHealthState | undefined;
  } = {},
): Promise<void> {
  const now = deps.nowMs ?? Date.now();
  const resolver = deps.resolver ?? activeTokenResolver;
  const io = deps.io ?? (realCredentialIo ??= createSystemCredentialIo());
  const readHealth = deps.readHealth ?? readHealthState;
  for (const account of accounts) {
    let status: string;
    let reason: string | undefined;
    // Which evidence broke it — only `credential` may move selection. See
    // RefProbeStatus.cause; the sync source check leaves this unset.
    let cause: "credential" | "provider" | undefined;
    if (isSecretRefShape(account.oauthTokenRef) && !account.oauthTokenFile && !account.native) {
      let tracker = refProbeTrackers.get(account.id);
      if (!tracker) {
        tracker = createRefProbeTracker();
        refProbeTrackers.set(account.id, tracker);
      }
      // A missing resolver counts as transient (degrade+retry), never a
      // credential problem — resolveDetailed classifies the real outcomes.
      const result = (await resolver?.resolveDetailed(account.oauthTokenRef)) ?? {
        failure: "provider_error" as const,
      };
      const outcome = tracker.observe(result, now);
      status = outcome.status;
      reason = outcome.reason;
      cause = outcome.cause;
    } else {
      const check = assessAccountCredential(account, io, {
        proof: { lastSuccessAt: lastAuthSuccessAt(readHealth(account.id)) },
        nowMs: now,
      });
      // The same verdict feeds the host's availability surface on this cadence.
      if (!deps.io) loginAuth().record(account.id, check, now);
      status = check.status;
      reason = check.status === "ok" ? check.detail : check.reason;
    }
    const previous = lastProbeStatus.get(account.id);
    lastProbeStatus.set(account.id, status);
    if (status === "broken" && cause === "credential") {
      // Positive evidence against this account: the resolver ran and the
      // credential itself is wrong. Bench it.
      recordAccountCredentialFailure(account.id, reason ?? "login probe found no credential", now);
      if (previous !== "broken") {
        const text = `account "${account.id}" login looks dead (${reason ?? "unknown"}) — excluded from pool selection until it is fixed`;
        logger.error(`[multi-clawd] ${text}`);
        raiseAlert({ key: `login:${account.id}`, severity: "error", text });
      }
    } else if (status === "broken" && cause === "provider") {
      // Evidence about the HOST, not the account (#8 case 2, gap c). The 8 Aug
      // outage failed every account's resolver at once: benching on this would
      // have rotated away from a healthy login, or — with every member equally
      // "broken" — refused the launch outright with an auth error naming a
      // re-authentication that would have fixed nothing. Alert, and leave
      // selection alone; the network is the thing to fix.
      if (previous !== "broken") {
        const text =
          `account "${account.id}" credential resolver is unreachable (${reason ?? "unknown"}) — ` +
          `this looks like a host or network problem rather than a broken login, so account ` +
          `selection is unchanged. Check connectivity to the secret provider.`;
        logger.error(`[multi-clawd] ${text}`);
        raiseAlert({ key: `login-resolver:${account.id}`, severity: "error", text });
      }
    } else if (status === "broken" && previous !== "broken") {
      // Source check (file shape / keychain / credentials.json). Operator-
      // visible, but selection-neutral: it reports on the credential SOURCE,
      // and #8 is precisely the case where a present source is still a rejected
      // session. Only the reactive in-stream auth failure and a resolver that
      // came back empty are treated as proof against the account.
      const text = `account "${account.id}" login looks dead (${reason ?? "unknown"}) — turns on it will fail until fixed`;
      logger.error(`[multi-clawd] ${text}`);
      raiseAlert({ key: `login:${account.id}`, severity: "error", text });
    } else if (status === "unverified" && previous !== "unverified") {
      // Stored, but its access token has expired and nothing since proves the
      // refresh works. Routine for an idle account, and also exactly what a
      // login with a dead refresh token looks like at rest — so it is said,
      // once per transition, and it is never reported as alive. Selection-
      // neutral and no alert: a turn that fails records the failure itself.
      logger.info(`[multi-clawd] account "${account.id}" login unverified: ${reason ?? "unproven"}`);
    } else if (status === "unknown" && previous !== "unknown" && reason) {
      // e.g. a locked Keychain: said once per transition, so it is not silent.
      logger.info(`[multi-clawd] account "${account.id}" login could not be checked: ${reason}`);
    } else if (status === "degraded" && previous !== "degraded") {
      // Transient — one operator-visible info line per transition, no alert.
      logger.info(`[multi-clawd] account "${account.id}" login degraded: ${reason ?? "resolver error"}`);
    } else if (status === "ok" && previous === "unverified") {
      logger.info(`[multi-clawd] account "${account.id}" login verified: ${reason ?? "ok"}`);
    } else if (status === "ok" && (previous === "broken" || previous === "degraded")) {
      logger.info(`[multi-clawd] account "${account.id}" login recovered`);
      alertState = clearAlert(alertState, `login:${account.id}`);
      alertState = clearAlert(alertState, `login-resolver:${account.id}`);
      // NOT cleared here: any credential record this account carries. A probe
      // "ok" means the credential SOURCE resolves, which is not proof the
      // session is accepted — clearing on presence would un-bench a dead login
      // on the next tick and restore #8. Only a successful turn through the
      // shim, or `multi-clawd login <id>`, ends the record.
    }
    // The source alerts describe what the probe SEES, so they end whenever it
    // stops seeing a missing source — whatever the status in between was (an
    // `unverified` or `unknown` pass must not latch them), and whatever this
    // process remembers (a restart forgets `previous`; the alert outlives it).
    // Recorded credential failures keep their own alert, ended only by success.
    if (status === "ok") {
      alertState = clearAlert(alertState, `login:${account.id}`);
      alertState = clearAlert(alertState, `login-resolver:${account.id}`);
    } else if ((status === "unverified" || status === "unknown") && cause === undefined) {
      alertState = clearAlert(alertState, `login:${account.id}`);
    }
  }
}

export function startLoginHealthProbe(
  accounts: AccountConfig[],
  logger: { error: (m: string) => void; info: (m: string) => void },
): void {
  if (loginProbeTimer) clearInterval(loginProbeTimer);
  // Drop history for accounts that have left the config; everything else
  // survives this re-registration on purpose (see refProbeTrackers).
  const live = new Set(accounts.map((a) => a.id));
  for (const id of [...refProbeTrackers.keys()]) {
    if (!live.has(id)) refProbeTrackers.delete(id);
  }
  for (const id of [...lastProbeStatus.keys()]) {
    if (!live.has(id)) lastProbeStatus.delete(id);
  }
  const probe = () => void runLoginHealthProbe(accounts, logger).catch(() => {});
  const initial = setTimeout(probe, LOGIN_PROBE_INITIAL_DELAY_MS);
  initial.unref?.();
  loginProbeTimer = setInterval(probe, LOGIN_PROBE_INTERVAL_MS);
  loginProbeTimer.unref?.();
}

/**
 * Paths already warned about this process, so a loose-permission token file
 * logs once at first use rather than on every single launch.
 */
const warnedTokenFileModes = new Set<string>();

/** Advisory permission check on a plaintext token file — never blocks the read. */
function warnIfTokenFileExposed(path: string): void {
  if (warnedTokenFileModes.has(path)) return;
  warnedTokenFileModes.add(path);
  try {
    const warning = tokenFileModeWarning(path, statSync(path).mode);
    if (warning) console.warn(`[multi-clawd] ${warning}`);
  } catch {
    // stat failed (races, odd filesystems) — the read below reports the real
    // problem; a hygiene check must never be the thing that breaks a launch.
  }
}

/** Sync token access: file reads and warm ref-cache hits only. */
function peekToken(account: AccountConfig): string | undefined {
  if (account.native) return undefined;
  if (account.oauthTokenFile) {
    const path = expandHome(account.oauthTokenFile);
    warnIfTokenFileExposed(path);
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      throw new AccountCredentialError(
        `[multi-clawd] account "${account.id}": token file ${account.oauthTokenFile} unreadable` +
          (typeof code === "string" ? ` (${code})` : ""),
      );
    }
    const read = parseSetupTokenFile(raw, `token file ${account.oauthTokenFile}`);
    if ("error" in read) {
      throw new AccountCredentialError(`[multi-clawd] account "${account.id}": ${read.error}`);
    }
    return read.token;
  }
  if (isSecretRefShape(account.oauthTokenRef)) {
    return activeTokenResolver?.peek(account.oauthTokenRef);
  }
  if (account.configDir) return undefined;
  throw new Error(
    `[multi-clawd] account "${account.id}" needs oauthTokenFile, oauthTokenRef, or configDir`,
  );
}

/**
 * What this account proves to the host's synthetic-auth surface: a token
 * account its setup token; a CLI-login account the non-secret marker when its
 * stored login is judged usable (#39). Throws like peekToken for an
 * unreadable token file; the provider hook catches.
 */
function resolveAccountRuntimeAuth(account: AccountConfig): RuntimeAuthResult | undefined {
  const token = peekToken(account);
  if (token) return { apiKey: token, source: `multi-clawd ${account.id} token`, mode: "token" };
  // A ref whose cache is cold answers nothing until the launch path warms it.
  if (account.oauthTokenFile || isSecretRefShape(account.oauthTokenRef)) return undefined;
  // Cache only: the credential source is never read on this synchronous path.
  return loginAuth().peek(account, account.id);
}

/** Launch-path token access: resolves refs via the gateway's secret providers. */
async function resolveTokenAsync(
  account: AccountConfig,
  resolver?: TokenRefResolver,
): Promise<string | undefined> {
  if (isSecretRefShape(account.oauthTokenRef) && !account.native && !account.oauthTokenFile) {
    return (resolver ?? activeTokenResolver)?.resolve(account.oauthTokenRef);
  }
  return peekToken(account);
}

/**
 * Runtime model record for the resolver's plugin dynamic-model hook.
 * Mirrors the bundled anthropic plugin's forward-compat model shape
 * (buildAnthropicForwardCompatModel): anthropic-messages transport against
 * api.anthropic.com. Full agent turns never use that transport — the run
 * executor routes this provider through the CLI-backend registry
 * (isCliProvider) and drives the Claude Code subprocess — but the local
 * simple-completion transport (`openclaw infer model run`) calls the
 * Anthropic API directly with this account's setup token (sk-ant-oat…
 * tokens get the OAuth beta headers automatically).
 */
function buildRuntimeModel(
  account: AccountConfig,
  modelId: string,
): ProviderRuntimeModel | undefined {
  const id = canonicalModelId(modelId);
  if (!id) return undefined;
  const label = account.label ?? account.id;
  const spec = resolveModelSpec(id);
  return {
    id,
    name: `${spec.name} (${label})`,
    provider: account.id,
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: spec.contextWindow,
    maxTokens: spec.maxTokens,
    ...(id === "claude-fable-5" || id === "claude-mythos-5"
      ? { thinkingLevelMap: { xhigh: "xhigh", max: "max" } }
      : {}),
    mediaInput: {
      image: {
        maxSidePx: spec.imageMaxSidePx,
        preferredSidePx: spec.imageMaxSidePx,
        tokenMode: "provider",
      },
    },
  };
}

/**
 * The backend shim, copied to a stable content-addressed dir (issue #31).
 * The load path (import.meta.url) can be OpenClaw's ephemeral plugin-capture
 * copy, which gets pruned while the registered backend still points at it.
 */
const SHIM_RUNTIME = materialiseRuntime(
  dirname(fileURLToPath(import.meta.url)),
  multiClawdStateDir(),
);
if (!SHIM_RUNTIME.stable) {
  console.error(
    `[multi-clawd] could not copy the shim to a stable dir (${SHIM_RUNTIME.error}); ` +
      `using the load path, which dies if OpenClaw prunes its plugin capture (issue #31)`,
  );
}
const SHIM_PATH = SHIM_RUNTIME.shimPath;

/**
 * The runtime artifact the bundled `claude-cli` backend declares, verbatim.
 * OpenClaw 2026.10 binds a verified setup owner (the dashboard custodian) only
 * to a command whose package tree it can hash; this names Claude Code's own
 * package and its native executable basenames. Never ours, never `node`.
 */
export const CLAUDE_RUNTIME_ARTIFACT = Object.freeze({
  kind: "bundled-package-tree" as const,
  packageName: "@anthropic-ai/claude-code",
  entrypoint: "command" as const,
  nativeExecutableNames: Object.freeze(["claude", "claude.exe"]),
});

/**
 * How a backend launches Claude Code.
 *
 * - `verified` (OpenClaw >= 2026.8.1 with `claude` resolvable): the backend's
 *   command IS the claude executable, declared with Claude Code's runtime
 *   artifact so the host can verify it. Side-question turns (setup probe,
 *   /btw) run it directly; agent turns run through the shim via the execute
 *   transport, which keeps failover, rate-limit capture, handover and degrade.
 * - `legacy`: node + shim exactly as every release before this one. Used when
 *   claude cannot be resolved or the host cannot run plugin transports; the
 *   host's verified-owner check then fails exactly as it did before.
 */
export type BackendLaunch =
  | {
      kind: "verified";
      claudeCommand: string;
      shimPath: string;
      /** Where the claude path came from: PATH lookup or an operator override. */
      claudeSource?: "path" | "override";
      log?: (line: string) => void;
    }
  | { kind: "legacy"; shimPath: string; reason?: string };

/**
 * Whether this host's CLI runner honours a prepared `execute` transport.
 *
 * The transport itself is invisible from the plugin API, and a version string
 * cannot be trusted to be present, so this probes a positive capability that
 * shipped in the SAME release as the transport (OpenClaw 2026.8.1 final; it is
 * absent from 2026.8.1-beta.3, 2026.7.x and 2026.6.x, all of which also lack
 * the transport): `runtime.agent.runCommandFromIngress` and
 * `runtime.hooks.dispatchHookAgentTurn`. BOTH must be present: a false
 * positive would register bare claude on a host that ignores the transport
 * and silently lose the shim, while a false negative only keeps today's
 * legacy launch. (The runner's own target selection is checked against an
 * installed OpenClaw dist in tests/host-execute-target.test.ts.)
 *
 * Reads are guarded: in metadata registration modes the runtime is a Proxy
 * that throws on any property access.
 */
export function hostRunsExecuteTransports(runtime: unknown): boolean {
  try {
    const rt = runtime as {
      agent?: { runCommandFromIngress?: unknown };
      hooks?: { dispatchHookAgentTurn?: unknown };
    } | undefined;
    return (
      typeof rt?.agent?.runCommandFromIngress === "function" &&
      typeof rt?.hooks?.dispatchHookAgentTurn === "function"
    );
  } catch {
    return false;
  }
}

/**
 * Decide the launch mode once per registration. A host without the execute
 * transport keeps the legacy launch: it would ignore the transport and run
 * claude bare, losing the shim (failover, capture, handover) on every turn.
 */
export function resolveBackendLaunch(params: {
  hostSupportsExecute: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  shimPath?: string;
  log?: (line: string) => void;
}): BackendLaunch {
  const shimPath = params.shimPath ?? SHIM_PATH;
  if (!params.hostSupportsExecute) {
    return {
      kind: "legacy",
      shimPath,
      reason:
        "this OpenClaw does not expose runtime.agent.runCommandFromIngress and " +
        "runtime.hooks.dispatchHookAgentTurn, so it is treated as not running plugin execute " +
        "transports (needs >= 2026.8.1)",
    };
  }
  const claude = resolveClaudeExecutable(params.env ?? process.env, params.platform ?? process.platform);
  if (!claude.ok) return { kind: "legacy", shimPath, reason: claude.reason };
  return {
    kind: "verified",
    claudeCommand: claude.command,
    claudeSource: claude.source,
    shimPath,
    ...(params.log ? { log: params.log } : {}),
  };
}

/** Shim-only steering vars: meaningless (and the roster private) to a bare claude. */
const SHIM_ONLY_ENV = [
  RETRY_ROSTER_ENV,
  POOL_STATE_FILES_ENV,
  SESSION_DIRS_ENV,
  SESSION_AFFINITY_ENV,
  "MULTI_CLAWD_MODEL_OVERRIDE",
  CLAUDE_BIN_ENV,
  CLAUDE_ARGV0_ENV,
];

/**
 * The prepared execution for one launch. Legacy: env only, as always.
 * Verified side-question turns: env only, minus the shim's steering vars —
 * OpenClaw runs (and verifies) the claude command itself, on the account the
 * pool already chose. Verified agent turns: env plus the shim transport.
 */
function preparedForLaunch(
  launch: BackendLaunch,
  ctx: CliBackendPrepareExecutionContext,
  env: Record<string, string>,
  transport: CliBackendExecuteFn | undefined,
): CliBackendPreparedExecution {
  if (launch.kind === "legacy") return { env };
  if (ctx.executionMode === "side-question") {
    for (const key of SHIM_ONLY_ENV) delete env[key];
    return { env };
  }
  if (!transport) throw new Error("[multi-clawd] verified launch is missing its shim transport");
  return { env, execute: transport };
}


/** Catalog ids observed on previous runs — the baseline for "this model is new". */
function knownModelsFile(): string {
  return join(multiClawdStateDir(), "known-models.json");
}

/**
 * Model refs in the operator's default chain, read from disk. Read here rather
 * than threaded through registration: this is a courtesy check off the hot
 * path, and it must not add a parameter to the launch-critical signatures.
 */
function readChainRefs(): string[] {
  try {
    const cfg = JSON.parse(
      readFileSync(openclawConfigPath(), "utf8"),
    ) as { agents?: { defaults?: { model?: { primary?: unknown; fallbacks?: unknown } } } };
    const m = cfg?.agents?.defaults?.model;
    const refs: string[] = [];
    if (typeof m?.primary === "string") refs.push(m.primary);
    if (Array.isArray(m?.fallbacks)) {
      for (const f of m.fallbacks) if (typeof f === "string") refs.push(f);
    }
    return refs;
  } catch {
    return [];
  }
}

/**
 * Notice the operator when the provider ships a Claude model their chain does
 * not mention — and do nothing else about it. Which model belongs where is a
 * cost/quality decision that is theirs, so this offers and stops. Rides the
 * existing alert path, so it surfaces in their normal channel at the next
 * heartbeat rather than dying in the journal.
 *
 * Fully best-effort: any failure here must never affect registration.
 */
function checkModelCurrency(catalogIds: readonly string[], chainRefs: readonly string[], poolId: string): void {
  try {
    const file = knownModelsFile();
    let stored: KnownModelsState | undefined;
    try {
      stored = JSON.parse(readFileSync(file, "utf8")) as KnownModelsState;
    } catch {
      /* first run, or unreadable — diff treats both as "no baseline" */
    }
    const result = diffCatalogModels(stored, catalogIds, chainRefs, Date.now());

    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(result.nextState, null, 2), { mode: 0o600 });
    renameSync(tmp, file);

    const notice = formatNewModelNotice(result.unusedNewIds, poolId);
    if (notice) {
      // `key` is stable per model set, so re-registration during one gateway
      // lifetime cannot spam the same notice repeatedly.
      raiseAlert({
        key: `new-models:${result.unusedNewIds.join(",")}`,
        severity: "info",
        text: notice,
        ttlMs: 24 * 60 * 60 * 1000,
      });
    }
  } catch {
    /* never let a courtesy notice break a launch */
  }
}

export function buildBackend(
  account: AccountConfig,
  execMode?: string,
  launch: BackendLaunch = { kind: "legacy", shimPath: SHIM_PATH },
  options: { pooled?: boolean } = {},
): CliBackendPlugin {
  const verified = launch.kind === "verified";
  // Plain claude argv: the shim (when one runs) is the transport's business.
  const shimPrefix = verified ? [] : [launch.shimPath];
  const transport = verified
    ? (createShimExecute({
        configuredCommand: launch.claudeCommand,
        shimPath: launch.shimPath,
        ...(launch.log ? { log: launch.log } : {}),
      }) satisfies CliBackendExecuteFn)
    : undefined;
  const backend: PoolCliBackend = {
    id: account.id,
    liveTest: {
      defaultModelRef: `${account.id}/${account.defaultModel ?? "claude-fable-5"}`,
      defaultImageProbe: true,
      defaultMcpProbe: true,
      docker: {
        npmPackage: "@anthropic-ai/claude-code",
        binaryName: "claude",
      },
    },
    // Full harness — mirror the bundled claude-cli backend.
    ...(verified ? { runtimeArtifact: CLAUDE_RUNTIME_ARTIFACT } : {}),
    bundleMcp: true,
    bundleMcpMode: "claude-config-file",
    // `selectable` + an enforcement strategy is what lets OpenClaw 2026.8.2 hand
    // this backend a run with an exact tool policy (every cron job). With the
    // old `always-on` the gateway failed closed before launch — "cannot enforce
    // this run's tool cap" — and rung 1 of every cron chain died (3 Sep 2026).
    // Chat turns carry no cap and are untouched. See tool-cap.ts.
    nativeToolMode: "selectable",
    toolAvailabilityEnforcement: "execution-args",
    resolveExecutionArgs: resolvePoolExecutionArgs,
    // OpenClaw 2026.10.10+: the bundled claude-cli backend declares exec and
    // process as host-owned, so a normal chat turn runs shell commands through
    // OpenClaw's exec tool (its approval/allowlist policy) and the resolver
    // above disables Claude Code's native Bash. Without this the pool silently
    // kept native Bash under the permission mode alone (#136). 2026.8.x
    // gateways ignore the field and never pass it to the resolver.
    hostOwnedTools: POOL_HOST_OWNED_TOOLS,
    // Core trusts this and injects no empty cap for side-questions; the
    // resolver above makes it true by projecting side-question argv to the
    // bundled tool-free, single-turn tail (#142).
    sideQuestionToolMode: "disabled",
    ownsNativeCompaction: true,
    // Manual `/compact` (#159). The host runs this control operation as a
    // plain `config.command` process, never through the execute transport,
    // and prepares it without a session id. That is exactly right for one
    // account on a verified launch (claude itself, on the only login that can
    // hold the session) and wrong for the pool, which must stay undeclared so
    // the host keeps refusing. See manual-compaction.ts.
    ...(declaresManualCompaction({ launch, pooled: options.pooled === true })
      ? { manualCompaction: CLAUDE_MANUAL_COMPACTION }
      : {}),
    config: {
      // Verified: the real claude executable, so the host can bind it as a
      // setup owner; agent turns still run through the shim via the execute
      // transport (shim-transport.ts). Legacy: node (the gateway's own, always
      // present) running our transparent shim, which spawns `claude`.
      command: verified ? launch.claudeCommand : process.execPath,
      args: [...shimPrefix, ...BASE_ARGS, ...permissionModeArgs(execMode)],
      resumeArgs: [...shimPrefix, ...BASE_ARGS, ...permissionModeArgs(execMode), "--resume", "{sessionId}"],
      forkArg: "--fork-session",
      resumeAtArg: "--resume-session-at",
      output: "jsonl",
      liveSession: "claude-stdio",
      input: "stdin",
      // The bundled claude-cli backend is recognised as a Claude stream-json
      // source by its provider id alone. A plugin-registered backend has a
      // different id (claw2), so core's isClaudeStreamJson checks
      // (supportsCliJsonlToolEvents / shouldUseClaudeLiveSession) fall through
      // and the batch parser dumps the RAW stream — SessionStart hook events
      // and all — straight to the channel. Declaring the dialect explicitly is
      // the supported non-id path (same mechanism gemini-cli uses) and makes
      // the parser strip the envelope down to assistant text. Without it every
      // live chat turn on this backend leaks raw JSONL. See DESIGN.md.
      jsonlDialect: "claude-stream-json",
      modelArg: "--model",
      modelAliases: { ...MODEL_ALIASES },
      imageArg: "@",
      imagePathScope: "workspace",
      sessionArgs: ["--session-id", "{sessionId}"],
      sessionMode: "always",
      freshSessionRecovery: "invalidated-only",
      // MUST stay true (parity with the bundled claude-cli backend). When a
      // pool rotation lands mid-conversation, the Claude CLI session being
      // resumed lives in the PREVIOUS account's config dir, so the resume
      // fails with session_expired. The gateway's fresh-session retry — the
      // only thing that keeps the turn on this backend instead of cascading
      // down the model-fallback chain to another provider — requires a
      // pre-built history prompt, and the gateway only builds one for a
      // resumable session when this flag is set. It was briefly false
      // (ce63bc9) because pre-jsonlDialect turns stored raw stream JSON in
      // the session history and reseeding replayed the garbage; the dialect
      // declaration above fixed the pollution at the source, and the reseed
      // reads OpenClaw's sanitized session store bounded by the auto history
      // char limit, so re-enabling is safe. Observed live 2026-07-21 07:37Z:
      // with false, a claw1→claw2 rotation "expired" four pooled Claude
      // rungs in 8s and the turn leaked to OpenAI.
      reseedFromRawTranscriptWhenUncompacted: true,
      sessionIdFields: ["session_id", "sessionId", "conversation_id", "conversationId"],
      systemPromptFileArg: "--append-system-prompt-file",
      systemPromptMode: "append",
      systemPromptWhen: "always",
      clearEnv: [...CLEAR_ENV],
      reliability: {
        watchdog: {
          fresh: { ...CLI_FRESH_WATCHDOG_DEFAULTS },
          resume: { ...CLI_RESUME_WATCHDOG_DEFAULTS },
        },
      },
      serialize: true,
    },
    // The crux: point this backend's Claude Code process at its own login.
    async prepareExecution(
      ctx: CliBackendPrepareExecutionContext,
    ): Promise<CliBackendPreparedExecution> {
      return preparedForLaunch(launch, ctx, await buildAccountEnv(account), transport);
    },
  };
  launchTransports.set(backend, { launch, transport });
  // Older OpenClaw gateways still read `sessionArg`. 2026.8.1 types dropped it
  // in favour of `sessionArgs`; unknown fields are ignored.
  Object.assign(backend.config, { sessionArg: "--session-id" });
  return backend;
}

/**
 * The siblings the shim may re-spawn onto when a model limit lands mid-launch
 * (#19), in the pool's own preference order.
 *
 * Paths only, never secret values, and that is a security decision rather
 * than an implementation limit: the roster rides in every pooled launch's env
 * (the shim's — it strips it before starting claude), so a sibling's token
 * VALUE there would distribute every account's credential to every launch. A
 * `native` or `configDir` account is switched to with a path; a token-file
 * account is offered by the PATH of its token file, which the shim reads only
 * when it actually retries onto that account (a same-user process could read
 * that path from the plugin config anyway — handing it over grants nothing).
 * A secret-reference account has no path to offer, so it keeps next-launch
 * rotation. See retry-plan.ts #2.
 */
/** Per-backend launch + transport, so the pool's own prepareExecution can reuse them. */
const launchTransports = new WeakMap<
  CliBackendPlugin,
  { launch: BackendLaunch; transport: CliBackendExecuteFn | undefined }
>();

export function buildRetryRoster(
  members: AccountConfig[],
  launchedId: string,
): Array<{ id: string; stateFile: string; env: Record<string, string>; tokenFile?: string }> {
  const roster: Array<{ id: string; stateFile: string; env: Record<string, string>; tokenFile?: string }> = [];
  for (const member of members) {
    if (member.disabled === true) continue;
    if (member.id === launchedId) continue;
    // Native wins over any declared token (validateAccountTokenSources), and a
    // file wins over a ref — the same precedence the launch path applies.
    const tokenFile = !member.native && member.oauthTokenFile ? expandHome(member.oauthTokenFile) : undefined;
    if (!member.native && !tokenFile && member.oauthTokenRef) continue;
    // No credential source at all: the launch path refuses it, and an empty
    // env here would retry on the machine's default login.
    if (!member.native && !tokenFile && !member.configDir) continue;
    const stateFile = healthStateFile(member.id);
    // No token resolved here, so this never touches the secret provider or a
    // token file — a launch-path read per sibling would be a real cost for a
    // contingency that usually does not happen. The credential half is built
    // without the token source; the shim adds the token at retry time.
    const env = buildAccountChildEnv(
      { ...member, oauthTokenFile: undefined, oauthTokenRef: undefined },
      undefined,
      stateFile,
    );
    // The shim gets the credential half only; its own identity vars are set
    // at retry time from the roster entry.
    delete env.MULTI_CLAWD_ACCOUNT_ID;
    delete env.MULTI_CLAWD_STATE_FILE;
    roster.push({ id: member.id, stateFile, env, ...(tokenFile ? { tokenFile } : {}) });
  }
  return roster;
}

/** Child env for one account: tested contract lives in account-env.ts. */
async function buildAccountEnv(
  account: AccountConfig,
  resolver?: TokenRefResolver,
): Promise<Record<string, string>> {
  const token = await resolveTokenAsync(account, resolver);
  return buildAccountChildEnv(account, token, healthStateFile(account.id));
}

/**
 * OpenClaw >= 2026.9 loads plugins in named registration modes. In
 * `"cli-metadata"` and `"setup-only"` the runtime facade is intentionally
 * unavailable (a throwing Proxy), and a plugin with no root CLI commands has
 * nothing to register. Older cores have no `registrationMode` at all; treat
 * that (and every runtime-bearing mode) as a normal registration.
 */
export function isRuntimelessRegistration(api: unknown): boolean {
  const mode = (api as { registrationMode?: unknown } | null)?.registrationMode;
  return mode === "cli-metadata" || mode === "setup-only";
}

/**
 * Minimal provider registration whose only jobs are (a) contributing the
 * model catalog rows for this account's provider id and (b) synthetic auth
 * so status surfaces show the backend as authenticated. Model runs never
 * route through an API transport: the run executor checks the CLI-backend
 * registry first (isCliProvider) and drives the Claude Code subprocess.
 */
function buildCatalogProvider(account: AccountConfig, members?: AccountConfig[]): ProviderPlugin {
  return {
    id: account.id,
    label: account.label ?? `Claude Code (${account.id})`,
    auth: [],
    resolveSyntheticAuth: () => {
      try {
        // Sync surface: warm ref-cache, token-file read or cached login
        // verdict only — never blocks. A pool is signed in when any member is.
        return members
          ? poolRuntimeAuth(
              account.id,
              members.map((member) => () => resolveAccountRuntimeAuth(member)),
            )
          : resolveAccountRuntimeAuth(account);
      } catch {
        return undefined;
      }
    },
    // The direct API transport (`infer model run`, side completions) asks
    // here before building a request. A CLI-login account's marker is not a
    // bearer: refuse it so that path fails closed, exactly as before #39.
    prepareRuntimeAuth: async (ctx) => {
      refuseRuntimeAuthMarker(ctx);
      return undefined;
    },
    // Async on purpose: mirrors the bundled claude-cli catalog at catalog-build
    // time (falling back to the built-in list), so new subscription models
    // shipped by OpenClaw appear on this account automatically.
    augmentModelCatalog: async () =>
      buildCatalogEntries(
        account,
        await resolveBaseModelIds(),
      ) as unknown as ModelCatalogEntry[],
    // The hook the model resolver actually consults for provider-owned model
    // ids that are absent from models.json / generated catalogs. Manifest
    // modelCatalog static rows only resolve for bundled plugins, so an
    // installed extension must answer here (resolvePluginDynamicModelWithRegistry
    // → runProviderDynamicModel → this hook).
    resolveDynamicModel: (ctx) => buildRuntimeModel(account, ctx.modelId),
  };
}

export default definePluginEntry({
  id: "multi-clawd",
  name: "multi-clawd",
  description:
    "Register additional Claude Code logins as first-class OpenClaw CLI backends for cross-account failover.",
  register(api) {
    // OpenClaw 2026.9.x runs register() in several modes (api.registrationMode).
    // In "cli-metadata" (root help / plugin scan) and "setup-only" the runtime
    // is a proxy that throws on ANY property read, so even `api.runtime?.config`
    // fails the whole registration. This plugin owns no CLI commands, so there
    // is nothing to contribute in those modes: return before touching runtime.
    if (isRuntimelessRegistration(api)) return;

    // Resolve this plugin's config defensively across OpenClaw versions.
    //
    // `api.pluginConfig` has been observed arriving empty on some registration
    // passes even though plugins.entries["multi-clawd"].config is present and
    // schema-valid. OpenClaw 2026.7.x also builds some registration APIs with
    // `api.config` empty while exposing the live config behind
    // `api.runtime.config.current()`. Reading only one source can therefore
    // silently no-op the plugin.
    //
    // OpenClaw 2.0 deprecates the broad plugin-config-runtime facade. Read the
    // root snapshots locally and keep api.pluginConfig as the stable boundary:
    //   1. live runtime config via api.runtime.config.current()
    //   2. the static api.config snapshot
    //   3. the injected startup pluginConfig
    const runtimeConfigLoader = api.runtime?.config?.current
      ? () => api.runtime.config.current()
      : undefined;
    const candidates: Array<Record<string, unknown> | undefined> = [
      pluginConfigFromRoot(runtimeConfigLoader?.(), "multi-clawd"),
      pluginConfigFromRoot(api.config, "multi-clawd"),
      api.pluginConfig,
    ];
    const hasAccounts = (c: Record<string, unknown> | undefined): boolean =>
      Array.isArray((c as { accounts?: unknown } | undefined)?.accounts) &&
      ((c as { accounts?: unknown[] }).accounts?.length ?? 0) > 0;
    const cfg = (candidates.find(hasAccounts) ?? {}) as {
      accounts?: AccountConfig[];
      pool?: PoolConfig;
      directRoute?: DirectRouteConfig;
    };
    const accounts = Array.isArray(cfg.accounts) ? cfg.accounts : [];
    const sourceNames = [
      "runtime-live",
      "static-api-config",
      "startup-pluginConfig",
    ];
    if (accounts.length === 0) {
      // A full pass with no accounts ends any direct-route loop a previous
      // config started; discovery-style passes must not touch it.
      const mode = (api as { registrationMode?: unknown }).registrationMode;
      if (mode === undefined || mode === "full") stopDirectOrderSync();
      api.logger.warn(
        `[multi-clawd] no accounts configured — nothing to register (sources: ${candidates
          .map(
            (c, i) =>
              `${sourceNames[i]}=${hasAccounts(c) ? "ok" : c ? "empty" : "absent"}`,
          )
          .join(", ")})`,
      );
      return;
    }
    api.logger.info(
      `[multi-clawd] register() pass — config source: ${
        sourceNames[candidates.findIndex(hasAccounts)] ?? "unknown"
      }, accounts: ${accounts.length}`,
    );
    // oauthTokenRef resolution rides the gateway's own secret providers.
    // Bound to the live config accessor so provider changes apply on rebuild;
    // logger captured now because `api` goes inert after register() returns.
    {
      const logger = api.logger;
      const currentConfig = api.runtime?.config?.current;
      activeTokenResolver = createTokenRefResolver({
        resolveRefs: (refs) =>
          resolveSecretRefValues(refs as Parameters<typeof resolveSecretRefValues>[0], {
            config: (currentConfig ? currentConfig() : api.config) as Parameters<
              typeof resolveSecretRefValues
            >[1]["config"],
          }),
        // Redacted: fixed reason code + error class only. No token values, no
        // ref metadata (provider/id can be sensitive), no provider text.
        redact: true,
        onError: (_ref, error) => logger.error(`[multi-clawd] ${String(error)}`),
      });
    }
    // Mirror core's permission-mode injection: core adds
    // --permission-mode bypassPermissions for the BUNDLED claude-cli backend
    // under a `full` exec policy (by provider id); a plugin backend gets no
    // flag and headless tool calls lock out. Derive it from the live policy so
    // a host on a stricter mode is never silently forced into bypass.
    const execMode = resolveExecMode(runtimeConfigLoader?.() ?? api.config);
    api.logger.info(
      `[multi-clawd] exec policy: ${execMode ?? "unknown"} → permission-mode ${
        permissionModeArgs(execMode).length ? "bypassPermissions" : "default (no override)"
      }`,
    );
    const launchLogger = api.logger;
    const launch = resolveBackendLaunch({
      hostSupportsExecute: hostRunsExecuteTransports(api.runtime),
      log: (line) => launchLogger.info(line),
    });
    if (launch.kind === "verified") {
      api.logger.info(
        `[multi-clawd] launch mode: verified — claude ${launch.claudeCommand} (from ${
          launch.claudeSource === "override" ? "MULTI_CLAWD_CLAUDE_BIN" : "PATH"
        }) is the backend command; host runs execute transports ` +
          `(runtime.agent.runCommandFromIngress + runtime.hooks.dispatchHookAgentTurn present), ` +
          `so agent turns run through shim ${launch.shimPath} and side-questions run claude directly`,
      );
    } else {
      api.logger.warn(
        `[multi-clawd] launch mode: legacy node+shim — ${launch.reason ?? "unknown reason"}; ` +
          `failover is unchanged, but OpenClaw cannot verify this backend as a setup owner`,
      );
    }
    const seen = new Set<string>();
    // Account → credential-source mapping may change between registration
    // passes; login verdicts are re-judged from a fresh cache each time.
    loginAuthCache = undefined;
    for (const account of accounts) {
      const id = account?.id?.trim();
      if (!id) {
        api.logger.warn("[multi-clawd] skipping account without id");
        continue;
      }
      for (const warning of validateAccountTokenSources(account)) {
        api.logger.warn(`[multi-clawd] ${warning}`);
      }
      if (id === "claude-cli" || seen.has(id)) {
        api.logger.warn(
          `[multi-clawd] skipping account "${id}" — id collides with an existing backend`,
        );
        continue;
      }
      seen.add(id);
      const normalized = { ...account, id };
      api.registerCliBackend(buildBackend(normalized, execMode, launch));
      api.registerProvider(buildCatalogProvider(normalized));
    }
    registerPoolBackend(api, cfg.pool, accounts, seen, execMode, { launch });
    void warmLoginAuth(accounts.filter((a) => seen.has(a.id.trim()))).catch(() => {});

    // Operator alerts ride the agent's heartbeat prompt; login probe fills them.
    {
      const logger = api.logger;
      try {
        api.on("heartbeat_prompt_contribution", () => {
          const text = pendingOperatorAlerts(Date.now());
          return text ? { appendContext: text } : undefined;
        });
      } catch (err) {
        logger.warn(`[multi-clawd] heartbeat alert hook unavailable: ${String(err)}`);
      }
      startLoginHealthProbe(
        accounts.filter((a) => seen.has(a.id.trim())),
        logger,
      );
      startDirectOrderSync({
        accounts: accounts.filter((a) => seen.has(a.id.trim())),
        pool: cfg.pool,
        directRoute: cfg.directRoute,
        registrationMode: (api as { registrationMode?: unknown }).registrationMode,
        configOrder: () => {
          const root = (runtimeConfigLoader?.() ?? api.config) as
            | { auth?: { order?: Record<string, unknown> } }
            | undefined;
          const order = root?.auth?.order?.anthropic;
          return Array.isArray(order) ? order.filter((v): v is string => typeof v === "string") : undefined;
        },
        logger,
      });
      startUsagePoll({
        accounts: accounts.filter((a) => seen.has(a.id.trim())),
        pool: cfg.pool,
        registrationMode: (api as { registrationMode?: unknown }).registrationMode,
        logger,
      });
    }

    api.logger.info(
      `[multi-clawd] registered ${seen.size} backend(s)+provider(s): ${[...seen].join(", ")}`,
    );
  },
});

interface PoolConfig {
  /** Backend id for the pooled backend (e.g. "clawd"). */
  id?: string;
  label?: string;
  /** Account ids in preference order; the first is the home account. */
  accounts?: string[];
  /** Healthy-member preference; ordered preserves the original pool order. */
  strategy?: PoolStrategy;
  /** Spread strategy (#92): served launches inside this window count. Default 1h. */
  spreadWindowMs?: number;
  utilizationThreshold?: number;
  weeklyUtilizationThreshold?: number;
  staleAfterMs?: number;
  /**
   * Rotate on `seven_day_overage_included` utilization — spending against
   * purchased spill-over rather than quota. Off by default: the pool asks
   * rather than deciding how the operator's money is spent (#14).
   */
  rotateOnOverage?: boolean;
  /** Minimum ms to stay on a rotated-to account before returning home. Default 600000. */
  minDwellMs?: number;
  /** Pin CLI sessions to the account that served their last successful turn. Off by default. */
  sessionAffinity?: boolean;
  /** How long a successful session pin remains valid. Default 30 days. */
  sessionAffinityTtlMs?: number;
  /**
   * v1.10: poll each pooled account's live usage from the provider on a timer
   * and warn when a window nears its limit. On by default; `{ "enabled": false }` disables.
   */
  usagePoll?: UsagePollConfig;
  models?: string[];
  defaultModel?: string;
  /** Tier-aware degradation (v0.3.5): step down a model tier when the whole pool is exhausted. */
  degrade?: {
    /** Same-provider models to fall back to, best first (e.g. ["claude-opus-4-8"]). */
    ladder?: string[];
    /** Never-degrade lanes: launches matching any pin keep their requested model. */
    pins?: Array<{ agentDirIncludes?: string; workspaceDirIncludes?: string }>;
  };
}

function readHealthState(accountId: string): AccountHealthState | undefined {
  return mergeStoredHealth(
    readHealthStateFile(healthStateFile(accountId)),
    readStateFileLenient(usageStateFile(accountId)),
  );
}

function readStateFileLenient(file: string): AccountHealthState | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as AccountHealthState;
  } catch {
    return undefined;
  }
}

/**
 * The reader's half of v1.10.1: the shim's health file and the poll's usage
 * file, merged newest-wins per key. With only one side present the state is
 * returned untouched, so a fleet that never polls reads exactly as before.
 * No `now` is passed: expiring windows stays the classifier's job.
 */
function mergeStoredHealth(
  shim: AccountHealthState | undefined,
  usage: AccountHealthState | undefined,
): AccountHealthState | undefined {
  if (!shim) return usage;
  if (!usage) return shim;
  return mergeHealthStates(shim, usage);
}

/**
 * End a recorded credential failure for one account (#8) — the explicit
 * re-authentication path (`multi-clawd login <id>`) and any surface that has
 * PROVEN the login works again. Exported so those out-of-band flows can
 * un-bench an account immediately: a recorded failure no longer expires on its
 * own (past CREDENTIAL_FAILED_TTL_MS it reads `credential_unverified`).
 *
 * Deliberately NOT wired to the periodic login probe: that probe checks
 * credential SOURCES (keychain item present, token file well-formed, ref
 * resolves), and the whole point of #8 is that a present credential can still
 * be a rejected session. Clearing on presence would un-bench the dead account
 * on the next probe tick and restore the bug. A LIVE probe (`multi-clawd
 * doctor --probe`) needs no wiring here: it spends a real turn, which runs
 * through the shim, which clears on success like any other successful turn.
 *
 * Returns whether anything was cleared. Best-effort: a failure to write is
 * reported by the return value, never thrown — no state file is worth a turn.
 */

/**
 * The shim's served-launch journal (#70): one file beside the per-account
 * health state, so every member's launches are in it. Spread (#92) ranks
 * from it; a missing or unreadable journal reads as nobody served.
 */
function poolHistoryFile(): string {
  return join(multiClawdStateDir(), HISTORY_FILE);
}

function readStickyEntry(file: string): StickyEntry | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as StickyEntry;
    if (typeof parsed?.account === "string" && typeof parsed?.since === "number") {
      return parsed;
    }
  } catch {
    // absent or corrupt — treated as no sticky
  }
  return undefined;
}

function writeStickyEntry(
  file: string,
  entry: StickyEntry | undefined,
  logger: { warn: (msg: string) => void },
): void {
  try {
    if (!entry) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    logger.warn(`[multi-clawd] sticky state write failed: ${String(err)}`);
  }
}

/**
 * The pooled backend: one backend id (default "clawd") that fronts several
 * Claude accounts. Every launch, prepareExecution reads the health state the
 * shim captured for each pooled account (rate_limit_event: status,
 * utilization, resetsAt) and injects the login of the first account that is
 * not nearly maxed out. The home account naturally reclaims the pool when its
 * window resets (its "rejected" verdict un-binds once resetsAt passes).
 *
 * This deliberately does NOT use plugin hooks: on OpenClaw 2026.7.1 the
 * before_model_resolve hook never fires for gateway RPC turns and
 * before_agent_start's overrides are ignored on the prompt path (verified
 * 2026-07-15). prepareExecution runs on every subprocess launch on every
 * turn path, so account choice lives here instead.
 *
 * When the whole pool is exhausted the home account is used anyway — the
 * launch fails with a real limit error and OpenClaw's reactive chain drops
 * to the next provider (e.g. OpenAI → xAI), exactly as configured.
 *
 * Switching accounts mid-conversation would lose the Claude CLI session (it
 * lives in the previous account's config dir) — and because OpenClaw keeps
 * one binding per backend id, it was lost on EVERY later turn, not once. The
 * shim's resume handover (session-handover.ts) copies the transcript into the
 * launched account's dir first; MULTI_CLAWD_SESSION_DIRS tells it where to look.
 */
export function registerPoolBackend(
  api: Parameters<Parameters<typeof definePluginEntry>[0]["register"]>[0],
  pool: PoolConfig | undefined,
  accounts: AccountConfig[],
  registeredIds: Set<string>,
  execMode?: string,
  deps?: { resolver?: TokenRefResolver; launch?: BackendLaunch },
): void {
  const logger = api.logger;
  // Until this pass registers a pool there is none to hold (#221).
  heldPoolSource = undefined;
  if (!pool) return;
  const poolId = pool.id?.trim() || "clawd";
  const memberIds = (pool.accounts ?? []).filter((id) => registeredIds.has(id));
  const configuredMembers = memberIds
    .map((id) => accounts.find((a) => a.id.trim() === id))
    .filter((a): a is AccountConfig => a !== undefined);
  const members = configuredMembers.filter((a) => a.disabled !== true);
  const ladder = (pool.degrade?.ladder ?? []).filter((m) => {
    if (isModernClaudeModelId(m)) return true;
    logger.warn(`[multi-clawd] pool "${poolId}": ignoring invalid degrade ladder entry "${m}"`);
    return false;
  });
  const pins = pool.degrade?.pins ?? [];
  // A single-account pool is meaningful with a degrade ladder: the pool then
  // exists purely to step tiers on that one account (single-account hosts).
  if (members.length === 0 && memberIds.length > 0) {
    logger.error(`[multi-clawd] pool "${poolId}": every member has pool.accounts[].disabled: true`);
  }
  if (members.length < 2 && !(members.length === 0 && memberIds.length > 0) && !(members.length === 1 && (ladder.length > 0 || memberIds.length > 1))) {
    logger.warn(
      `[multi-clawd] pool "${poolId}" has ${members.length} registered account(s) — need at least 2 (or 1 with a degrade ladder); pool not registered`,
    );
    return;
  }
  if (poolId === "claude-cli" || registeredIds.has(poolId)) {
    logger.warn(
      `[multi-clawd] pool id "${poolId}" collides with an existing backend — pool not registered`,
    );
    return;
  }
  const options = {
    utilizationThreshold: pool.utilizationThreshold,
    weeklyUtilizationThreshold: pool.weeklyUtilizationThreshold,
    staleAfterMs: pool.staleAfterMs,
    rotateOnOverage: pool.rotateOnOverage,
  };
  const poolAccount: AccountConfig = {
    id: poolId,
    label: pool.label ?? `Claude pool (${memberIds.join("+")})`,
    models: pool.models,
    defaultModel: pool.defaultModel,
  };
  const minDwellMs = pool.minDwellMs;
  const strategy = poolStrategy(pool.strategy);
  // Spread (#92) is a NEW-session placement: a conversation must keep the
  // account that started it, and session affinity is the memory that makes
  // that true. So spread switches affinity on for the pool; an explicit
  // `false` would move every turn of every conversation and is overridden,
  // with a warning rather than silently.
  const affinityOn = pool.sessionAffinity === true || strategy === "spread";
  if (strategy === "spread" && pool.sessionAffinity === false) {
    logger.warn(
      `[multi-clawd] pool "${poolId}": strategy "spread" keeps each session on the account that first served it — sessionAffinity: false is ignored`,
    );
  }
  const stickyFile = join(multiClawdStateDir(), `pool-${poolId}.sticky.json`);
  const backend = buildBackend(poolAccount, execMode, deps?.launch, { pooled: true });
  heldPoolSource = { poolId, memberIds: members.map((a) => a.id) };
  const { launch, transport } = launchTransports.get(backend)!;
  backend.prepareExecution = async (ctx: CliBackendPrepareExecutionContext) => {
    if (members.length === 0) throw new Error(`[multi-clawd] pool "${poolId}": every member has pool.accounts[].disabled: true`);
    const now = Date.now();
    // Model-aware (v0.3.6): a model-scoped rejected window (reactive 429
    // capture) exhausts an account only for the model this launch requests.
    const requestedModel = canonicalModelId(ctx.modelId) ?? ctx.modelId;
    // Read each account's state ONCE: the stale-alert sweep below re-classifies
    // the same state against other models, and two reads at different instants
    // could disagree with each other.
    const states = members.map((a) => ({ id: a.id, state: readHealthState(a.id) }));
    const verdicts = states.map(({ id, state }) => ({
      id,
      health: classifyAccountHealth(state, options, now, requestedModel),
    }));
    // #221: a member's organisation has disabled Claude subscription access
    // for Claude Code. That can be an administrator's decision, and the pool
    // cannot tell: the siblings may sit in another organisation (routing to
    // them works around the restriction) or in the same one (each loses a
    // turn before it is benched as well). So the pool does not choose. It
    // stops, on this launch and on every later one, and tells the operator.
    // Checked before anything else and before any state is written: no
    // sticky entry is moved, no rotation is journalled, no account is
    // re-tested, and a session already running is not touched — this only
    // declines to start a new launch. (A turn already in flight is not
    // hopped to a sibling either: retry-plan.ts `chooseRetryAccount`.) It ends when a turn the operator runs
    // on that account succeeds (`doctor --probe`), or when the operator takes
    // the account out of the pool (`pool.accounts[].disabled`); never with
    // time, and never because of `multi-clawd login`.
    const heldKey = `${POOL_HELD_ALERT_PREFIX}${poolId}`;
    const held = orgAccessDeniedMembers(verdicts);
    if (held.length > 0) {
      const text = raisePoolHeldAlert(poolId, held);
      logger.error(`[multi-clawd] ${text}`);
      throw new Error(`[multi-clawd] ${text}`);
    }
    alertState = clearAlert(alertState, heldKey);
    // Every member's login is known-broken (#8): a dead native account used to
    // win all four clawd/* fallback rungs of a run because quota still said
    // `allowed`. There is no account to rotate to and no tier to degrade into
    // — an auth failure is not a quota failure — so fail ONCE, loudly, naming
    // the fix, instead of relaunching the same rejected session per rung.
    if (allCredentialFailed(verdicts.map((v) => ({ id: v.id, verdict: v.health.verdict })))) {
      const detail = verdicts
        .map((v) => `${v.id} (${v.health.reason ?? "credential rejected"})`)
        .join("; ");
      const text =
        `pool ${poolId}: every account's login is rejected by the Claude CLI — ` +
        `re-authenticate with \`multi-clawd login <account>\`. ${detail}`;
      logger.error(`[multi-clawd] ${text}`);
      raiseAlert({ key: `pool-credentials:${poolId}`, severity: "error", text });
      // Sticky state describes quota rotation; a credential outage must not
      // leave a stale pin behind for whichever account recovers first.
      writeStickyEntry(stickyFile, undefined, logger);
      throw new Error(`[multi-clawd] ${text}`);
    }
    const previousSticky = readStickyEntry(stickyFile);
    const rawVerdicts = verdicts.map((v) => ({
      id: v.id,
      verdict: v.health.verdict,
      observedAt: v.health.observedAt,
      // #93: among near-limit members the one with the most headroom serves.
      utilization: v.health.utilization,
      sevenDayResetsAt: strategy === "reset-aware"
        ? sevenDayReset(states.find((s) => s.id === v.id)?.state, options, now)
        : undefined,
    }));
    // Spread (#92): read the served-launch journal once per launch.
    const poolVerdicts = strategy === "spread"
      ? withSpreadStats(rawVerdicts, spreadStatsFromHistory(readHistory(poolHistoryFile()), now, spreadWindowMs(pool.spreadWindowMs)))
      : rawVerdicts;
    const decision = decideStickySelection({
      verdicts: poolVerdicts,
      sticky: previousSticky,
      nowMs: now,
      minDwellMs,
      strategy,
    });
    const chosen = members.find((a) => a.id === decision.account) ?? members[0];
    const previousAccount = previousSticky?.account ?? members[0].id;
    // A wholly exhausted pool launching somewhere other than home is a
    // re-probe of an overdue rejection (#26), not a rotation: say which
    // account and how old the evidence is, and raise no rotation alert — if
    // the probe fails nothing has moved, and if it succeeds the next launch
    // reports the rotation itself.
    const probing =
      overdueProbeAccount(poolVerdicts, now) === decision.account &&
      poolVerdicts.every((v) => v.verdict === "exhausted" || v.verdict === "credential_failed");
    if (probing) {
      const observedAt = poolVerdicts.find((v) => v.id === decision.account)?.observedAt ?? now;
      logger.info(
        `[multi-clawd] pool ${poolId}: every account is exhausted for ${requestedModel} — ` +
          `launching on ${decision.account} to re-test a rejection last seen ` +
          `${Math.round((now - observedAt) / 3600000)}h ago`,
      );
    } else if (
      poolVerdicts.find((v) => v.id === decision.account)?.verdict === "credential_unverified"
    ) {
      // Nothing proven can serve, so the launch re-tests a login whose last
      // evidence is a rejection. A question, not a rotation: no rotation alert.
      logger.info(
        `[multi-clawd] pool ${poolId}: no proven account can serve ${requestedModel} — ` +
          `launching on ${decision.account} to re-test a login last rejected by the Claude CLI`,
      );
    } else if (strategy !== "spread" && decision.account !== previousAccount) {
      // Under spread a launch landing off home is a placement, not a
      // rotation: nothing moved and nothing is coming back, so no alert.
      recordHistory(join(multiClawdStateDir(), `${previousAccount}.json`),
        { at: new Date(now).toISOString(), kind: "rotation", accountId: previousAccount,
          toAccountId: decision.account, modelId: requestedModel, reason: "pool_selection" });
      const home = verdicts[0];
      const line =
        decision.account === members[0].id
          ? `pool ${poolId}: returning home to ${decision.account}`
          : `pool ${poolId}: rotated to ${decision.account} from ${previousAccount} (${home.health.reason ?? home.health.verdict})`;
      logger.info(`[multi-clawd] ${line}`);
      raiseAlert({ key: `rotation:${poolId}`, severity: "info", text: line });
    }
    // Quota exhaustion and credential failure are different operator problems
    // with different fixes (wait / re-authenticate), so they stay separate
    // alerts with separate keys — never collapsed into one "pool is unhappy".
    // An exhaustion alert is a claim with the same shelf life as the rejection
    // under it (#13), and nothing used to end it: the key was raised and never
    // cleared, so a 6h error TTL kept injecting "every account is exhausted"
    // into heartbeat prompts long after the windows reset. The alert reaches
    // the operator ONLY through the heartbeat hook, so interactive turns kept
    // working normally while every wake reported an outage that was over —
    // one box declared four models exhausted at 11:20Z off gravestones
    // written during a real 09:20Z outage (#15).
    //
    // Sweep the whole family, not just this launch's model, and re-check each
    // against the state we just read: an alert survives only while its own
    // condition still holds.
    const exhaustionPrefix = `pool-exhausted:${poolId}:`;
    for (const key of alertKeysWithPrefix(alertState, exhaustionPrefix)) {
      const alertedModel = key.slice(exhaustionPrefix.length);
      const stillExhausted = states.every(
        ({ state }) =>
          classifyAccountHealth(state, options, now, alertedModel).verdict === "exhausted",
      );
      if (!stillExhausted) alertState = clearAlert(alertState, key);
    }
    if (verdicts.every((v) => v.health.verdict === "exhausted")) {
      raiseAlert({
        key: `${exhaustionPrefix}${requestedModel}`,
        severity: "error",
        text: `pool ${poolId}: every account is exhausted for ${requestedModel} — turns are degrading or falling through the chain`,
      });
    }
    // A member benched for a rejected login is invisible otherwise: the pool
    // quietly succeeds on the remaining account until that one runs out too.
    // Paid spill-over nearly spent while real quota is fine: the pool has
    // deliberately not rotated, because whether to burn overage is the owner's
    // call, not a routing heuristic's (#14). Say so once per account, and stop
    // saying it the moment the condition clears.
    for (const v of verdicts) {
      const key = `overage:${poolId}:${v.id}`;
      if (v.health.overageAdvisory) {
        raiseAlert({
          key,
          // info, not error: nothing is broken and nothing is degraded — the
          // pool is serving normally. This is a question, and an error-severity
          // question would outlive its own answer by hours.
          severity: "info",
          text: `pool ${poolId}: account "${v.id}" — ${v.health.overageAdvisory}`,
        });
      } else {
        alertState = clearAlert(alertState, key);
      }
    }
    for (const v of verdicts) {
      const key = `credential:${poolId}:${v.id}`;
      if (v.health.verdict === "credential_failed") {
        raiseAlert({
          key,
          severity: "error",
          text: `pool ${poolId}: account "${v.id}" is excluded — ${
            v.health.reason ?? "its login was rejected by the Claude CLI"
          }. Fix with \`multi-clawd login ${v.id}\`.`,
        });
      } else if (v.health.verdict === "credential_unverified") {
        // Same key, same latch: past the hard exclusion is not recovery. The
        // alert ends only when the verdict does, i.e. on observed success.
        raiseAlert({
          key,
          severity: "error",
          text: `pool ${poolId}: account "${v.id}" is unproven — ${
            v.health.reason ?? "its login was last rejected by the Claude CLI"
          }. Fix with \`multi-clawd login ${v.id}\`.`,
        });
      } else {
        alertState = clearAlert(alertState, key);
      }
    }
    // A member benched for a billing refusal (#126) is invisible otherwise,
    // exactly as a rejected login was. Its own key, because the fix is a third
    // thing (pay); it ends with the cooldown or on an observed success, i.e.
    // exactly when the verdict does — the TTL is the cooldown's remainder and
    // every heartbeat re-derives it (reconcileBillingAlerts), so neither
    // expiry nor an early recovery waits for the next pooled launch.
    for (const v of verdicts) {
      const key = `${BILLING_ALERT_PREFIX}${poolId}:${v.id}`;
      if (v.health.verdict === "billing_refused") {
        raiseBillingAlert(poolId, v.id, v.health, now);
      } else {
        clearBillingAlert(key);
      }
    }
    // Reaching here at all means at least one login still works, so the
    // pool-wide auth outage (if one was raised) is over.
    alertState = clearAlert(alertState, `pool-credentials:${poolId}`);
    writeStickyEntry(stickyFile, decision.sticky, logger);
    // An account whose credential will not resolve is skipped, not benched and
    // not launched. Two rules meet here and neither may be dropped: a resolver
    // outage is a HOST problem, so it must never mark the account's login
    // broken (#8); and an unresolvable credential must never launch, because
    // the child would fall through to the box's default login and spend a
    // different account's quota under this one's name (1.7.3). Skipping
    // satisfies both — the pool routes around the gap and the account comes
    // straight back the moment the secret provider does. Only when NO member
    // resolves does the launch fail, and then loudly, so OpenClaw's chain
    // drops to the next provider rather than a wrong Claude account.
    const order = [chosen, ...members.filter((m) => m.id !== chosen.id)];
    let env: Record<string, string> | undefined;
    let launched: AccountConfig | undefined;
    const unresolved: string[] = [];
    for (const candidate of order) {
      try {
        env = await buildAccountEnv(candidate, deps?.resolver);
        launched = candidate;
        alertState = clearAlert(alertState, `credential-unresolved:${candidate.id}`);
        if (candidate.id !== chosen.id) {
          logger.warn(
            `[multi-clawd] pool ${poolId}: ${chosen.id}'s credential did not resolve — ` +
              `launching on ${candidate.id} instead (account not benched; secret provider may be down)`,
          );
        }
        break;
      } catch (err) {
        const why = credentialFailureText(err);
        unresolved.push(`${candidate.id} (${why})`);
        // Skipped, never launched on another login — and said so, because a
        // pool that quietly routes around a broken token file looks healthy
        // right up to the day the sibling runs out too.
        raiseAlert({
          key: `credential-unresolved:${candidate.id}`,
          severity: "error",
          text:
            `pool ${poolId}: account "${candidate.id}" was skipped — its declared credential did ` +
            `not resolve, so it will not launch on any other login (${why})`,
        });
      }
    }
    if (!env) {
      const text =
        `pool ${poolId}: no account's credential could be resolved — ` +
        `the secret provider is unreachable or every reference is empty. ${unresolved.join("; ")}`;
      logger.error(`[multi-clawd] ${text}`);
      raiseAlert({ key: `pool-unresolvable:${poolId}`, severity: "error", text });
      throw new Error(`[multi-clawd] ${text}`);
    }
    alertState = clearAlert(alertState, `pool-unresolvable:${poolId}`);
    // #19: hand the shim the siblings it may re-spawn onto if a model limit
    // lands DURING this launch. Selection here is proactive and reads only
    // what is already on disk, so a limit discovered mid-turn can never reach
    // it — without this the turn is surrendered to the next rung of the host's
    // chain (routinely another provider) while a healthy account sits idle,
    // and the rotation arrives one turn late. Roster order is the pool's own
    // preference order, minus the account actually launched.
    {
      const roster = buildRetryRoster(members, (launched ?? chosen).id);
      if (roster.length > 0) env[RETRY_ROSTER_ENV] = JSON.stringify(roster);
      // #221: every enabled member's state file, so the shim can see a hold
      // that began after this launch, whichever member it is on. Set whether
      // or not this launch has a roster: a session pin can move the launch to
      // another member and build a roster of its own from this environment.
      env[POOL_STATE_FILES_ENV] = JSON.stringify(members.map((m) => healthStateFile(m.id)));
    }
    // Resume handover: the stored CLI session for this backend may have been
    // written by a different member. The shim sees the session id (argv) and
    // copies the newest transcript into the launched account's dir. Paths only.
    env[SESSION_DIRS_ENV] = JSON.stringify([...new Set(configuredMembers.map(accountConfigDir))]);
    if (affinityOn) {
      env[SESSION_AFFINITY_ENV] = JSON.stringify({
        file: join(multiClawdStateDir(), `pool-${poolId}.sessions.json`),
        ttlMs: typeof pool.sessionAffinityTtlMs === "number" &&
          Number.isFinite(pool.sessionAffinityTtlMs) && pool.sessionAffinityTtlMs > 0
          ? pool.sessionAffinityTtlMs : DEFAULT_SESSION_AFFINITY_TTL_MS,
        verdicts: poolVerdicts.map((v) => ({ id: v.id, verdict: v.verdict })),
        roster: buildRetryRoster(members, ""),
      });
    }
    // Tier degradation: only when the whole pool is exhausted and the launch
    // is not a pinned (contractual) lane. The shim enforces the swap.
    if (ladder.length > 0) {
      const pinned = matchesPin(pins, {
        agentDir: ctx.agentDir ?? "",
        workspaceDir: ctx.workspaceDir,
      });
      const degradation = pinned
        ? undefined
        : decideDegradation({
            verdicts: verdicts.map((v) => ({ id: v.id, verdict: v.health.verdict })),
            requestedModel: ctx.modelId,
            ladder,
          });
      // A verified side-question (setup probe, /btw) is run by OpenClaw
      // itself, without the shim — and the shim is the only thing that can
      // swap the model: OpenClaw appends `--model <requested>` after every
      // hook-provided argv, and prepareExecution has no supported way to
      // change it. The account choice above already avoids any account
      // limited for this model while one is not; only a wholly exhausted pool
      // reaches here, and that is said plainly rather than claimed as a degrade.
      const runsWithoutShim = launch.kind === "verified" && ctx.executionMode === "side-question";
      if (degradation && runsWithoutShim) {
        logger.warn(
          `[multi-clawd] pool ${poolId}: side-question runs ${ctx.modelId} undegraded on ${
            (launched ?? chosen).id
          } — every account is limited for it, and the degrade ladder (${degradation.model}) ` +
            `can only be applied by the shim, which OpenClaw does not run for side-questions`,
        );
      } else if (degradation) {
        env.MULTI_CLAWD_MODEL_OVERRIDE = degradation.model;
        const line = `pool ${poolId}: degrading ${ctx.modelId} → ${degradation.model} on ${chosen.id} (${degradation.reason})`;
        logger.info(`[multi-clawd] ${line}`);
        raiseAlert({ key: `degrade:${poolId}`, severity: "info", text: line });
      } else if (pinned && verdicts.every((v) => v.health.verdict === "exhausted")) {
        logger.info(
          `[multi-clawd] pool ${poolId}: pinned lane keeps ${ctx.modelId} despite exhausted pool (will fail over via the chain)`,
        );
      }
    }
    // Secret-reference credentials cannot ride in the shim's roster. On the
    // verified execute path, argv is visible before the shim is spawned and
    // the gateway can resolve that account's reference for this launch only.
    // The shim still owns pin recording after the actual child succeeds.
    const affinityTransport: CliBackendExecuteFn | undefined =
      affinityOn && transport && launch.kind === "verified"
        ? async function* (execution) {
            const id = launchSessionId(execution.args);
            const pin = id ? readSessionPin(
              join(multiClawdStateDir(), `pool-${poolId}.sessions.json`),
              id, Date.now(),
              typeof pool.sessionAffinityTtlMs === "number" && pool.sessionAffinityTtlMs > 0
                ? pool.sessionAffinityTtlMs : DEFAULT_SESSION_AFFINITY_TTL_MS,
            ) : undefined;
            const member = members.find((m) => m.id === pin?.account && m.oauthTokenRef);
            if (member && member.id !== execution.env.MULTI_CLAWD_ACCOUNT_ID &&
                poolVerdicts.some((v) => v.id === member.id &&
                  (v.verdict === "ok" || v.verdict === "no_data"))) {
              let accountEnv: Record<string, string> | undefined;
              try {
                accountEnv = await buildAccountEnv(member, deps?.resolver);
              } catch {
                // The prepared account remains the safe fallback.
              }
              if (accountEnv) {
                const selectedEnv = { ...execution.env };
                delete selectedEnv.CLAUDE_CODE_OAUTH_TOKEN;
                delete selectedEnv.CLAUDE_CONFIG_DIR;
                // The retry roster was built minus the prepared account; rebuild
                // it minus the account this launch now runs on, so an in-turn
                // retry never targets the pinned account itself.
                const pinnedRoster = buildRetryRoster(members, member.id);
                if (pinnedRoster.length > 0) selectedEnv[RETRY_ROSTER_ENV] = JSON.stringify(pinnedRoster);
                else delete selectedEnv[RETRY_ROSTER_ENV];
                yield* transport({ ...execution, env: { ...selectedEnv, ...accountEnv } });
                return;
              }
            }
            yield* transport(execution);
          }
        : transport;
    return preparedForLaunch(launch, ctx, env, affinityTransport);
  };
  api.registerCliBackend(backend);
  api.registerProvider(buildCatalogProvider(poolAccount, members));
  registeredIds.add(poolId);
  logger.info(
    `[multi-clawd] pool "${poolId}" active — accounts: ${memberIds.join(" → ")}, threshold: ${
      options.utilizationThreshold ?? 0.85
    }`,
  );

  // Courtesy check, fire-and-forget: has the provider shipped a Claude model
  // this chain has never heard of? Detached from the registration path so a
  // slow catalog read can never delay backends coming up.
  void (async () => {
    try {
      checkModelCurrency(await resolveBaseModelIds(), readChainRefs(), poolId);
    } catch {
      /* best-effort only */
    }
  })();
}


interface DirectRouteConfig {
  /** Agents whose anthropic order the plugin keeps. Default ["main"]. */
  agents?: string[];
  /** Keep auth order in pool-health order. Default true. */
  manageOrder?: boolean;
  /** Order-sync tick. Default 60000; minimum 15000. */
  intervalMs?: number;
  /** The OpenClaw CLI to invoke. Default "openclaw" on PATH. */
  openclawCommand?: string;
}

/**
 * The direct route's order loop (v1.9). Module scope for the same reason as
 * the login probe: register() re-runs on every config rebuild, and a rebuild
 * must neither stack timers nor forget what was already applied. The
 * controller is only rebuilt when its inputs change.
 */
let directTimer: ReturnType<typeof setInterval> | undefined;
let directInitial: ReturnType<typeof setTimeout> | undefined;
let directController: { signature: string; tick: () => Promise<unknown> } | undefined;

export function stopDirectOrderSync(): void {
  if (directTimer) clearInterval(directTimer);
  if (directInitial) clearTimeout(directInitial);
  directTimer = undefined;
  directInitial = undefined;
  directController = undefined;
}

/**
 * Start (or keep) the loop that holds `auth.order.anthropic` in pool-health
 * order. A no-op — no timer, no CLI calls, no store reads — unless at least
 * one account opted in with `direct`. That is the compatibility contract.
 *
 * Runs only in a full registration: discovery/setup passes and CLI metadata
 * scans must not spawn writers. The timer is unref'd with a delayed first
 * tick, so a short-lived CLI process that happens to load the full runtime
 * exits long before it would ever tick.
 */
export function startDirectOrderSync(params: {
  accounts: AccountConfig[];
  pool?: PoolConfig;
  directRoute?: DirectRouteConfig;
  registrationMode?: unknown;
  configOrder: () => readonly string[] | undefined;
  logger: { info: (m: string) => void; warn: (m: string) => void };
}): { active: boolean; members: string[] } {
  const { logger } = params;
  const mode = params.registrationMode;
  if (mode !== undefined && mode !== "full") return { active: false, members: [] };
  const { members, problems } = collectDirectMembers(params.accounts, params.pool?.accounts ?? []);
  for (const p of problems) {
    logger.warn(`[multi-clawd] direct route: account "${p.accountId}" skipped — ${p.reason}`);
  }
  if (members.length === 0 || params.directRoute?.manageOrder === false) {
    stopDirectOrderSync();
    return { active: false, members: members.map((m) => m.accountId) };
  }
  if (members.every((m) => m.disabled)) {
    stopDirectOrderSync();
    logger.warn("[multi-clawd] direct route: pool.accounts[].disabled: every direct member is disabled");
    return { active: false, members: [] };
  }
  const requested = params.directRoute?.agents?.length ? params.directRoute.agents : ["main"];
  const agents = requested.filter((a) => {
    if (isValidAgentId(a)) return true;
    logger.warn(
      `[multi-clawd] direct route: ignoring agent id ${JSON.stringify(a)} in directRoute.agents — letters, digits, "_" and "-" only`,
    );
    return false;
  });
  if (agents.length === 0) {
    stopDirectOrderSync();
    return { active: false, members: members.map((m) => m.accountId) };
  }
  const intervalMs = Math.max(15_000, params.directRoute?.intervalMs ?? 60_000);
  const healthOptions = {
    utilizationThreshold: params.pool?.utilizationThreshold,
    weeklyUtilizationThreshold: params.pool?.weeklyUtilizationThreshold,
    staleAfterMs: params.pool?.staleAfterMs,
    rotateOnOverage: params.pool?.rotateOnOverage,
  };
  const signature = JSON.stringify({
    members: members.map(({ accountId, profileId, source, disabled }) => ({ accountId, profileId, source, disabled })),
    agents,
    intervalMs,
    healthOptions,
    minDwellMs: params.pool?.minDwellMs,
    strategy: params.pool?.strategy,
    spreadWindowMs: params.pool?.spreadWindowMs,
    command: params.directRoute?.openclawCommand,
  });
  if (directController?.signature === signature && directTimer) {
    return { active: true, members: members.map((m) => m.accountId) };
  }
  stopDirectOrderSync();
  const stickyFile = join(multiClawdStateDir(), "direct-order.sticky.json");
  const controller = createDirectOrderController({
    members,
    agents,
    runner: createOpenclawRunner(params.directRoute?.openclawCommand ?? "openclaw"),
    readHealth: (id) => readHealthState(id),
    healthOptions,
    minDwellMs: params.pool?.minDwellMs,
    strategy: params.pool?.strategy,
    readHistory: () => readHistory(poolHistoryFile()),
    spreadWindowMs: params.pool?.spreadWindowMs,
    configOrder: params.configOrder,
    readSticky: () => readStickyEntry(stickyFile),
    writeSticky: (entry) => writeStickyEntry(stickyFile, entry, logger),
    logger,
  });
  directController = { signature, tick: controller.tick };
  const tick = () => void controller.tick().catch((err) => logger.warn(`[multi-clawd] direct route tick failed: ${String(err)}`));
  directInitial = setTimeout(tick, Math.min(30_000, intervalMs));
  directInitial.unref?.();
  directTimer = setInterval(tick, intervalMs);
  directTimer.unref?.();
  logger.info(
    `[multi-clawd] direct route: keeping anthropic order for agent(s) ${agents.join(", ")} in pool-health order — ${members
      .map((m) => `${m.accountId}=${m.profileId}`)
      .join(", ")}`,
  );
  return { active: true, members: members.map((m) => m.accountId) };
}

/**
 * Run the direct-route order loop once, now. For `multi-clawd` diagnostics and
 * tests of the real wire; the gateway itself runs it on its timer. Resolves
 * undefined when the loop is not active.
 */
export async function runDirectOrderTickNow(): Promise<unknown> {
  return directController?.tick();
}

/**
 * Live usage polling (v1.10) — see usage-poll.ts for the why. Module scope
 * like the other two loops: register() re-runs on every config rebuild, and a
 * rebuild must neither stack timers nor restart the transition log.
 */
let usageTimer: ReturnType<typeof setInterval> | undefined;
let usageInitial: ReturnType<typeof setTimeout> | undefined;
let usageController:
  | { signature: string; fetchImpl: FetchLike | undefined; tick: () => Promise<UsagePollReport> }
  | undefined;

export function stopUsagePoll(): void {
  if (usageTimer) clearInterval(usageTimer);
  if (usageInitial) clearTimeout(usageInitial);
  usageTimer = undefined;
  usageInitial = undefined;
  usageController = undefined;
}

/** Why a setup-token account is never usage-polled (doctor and `usage` repeat it). */
export const USAGE_TOKEN_ACCOUNT_REASON =
  "setup-token login — the usage endpoint needs the user:profile scope and setup-tokens carry only " +
  "user:inference, so usage comes from stream telemetry only";

/**
 * The `.credentials.json` the poll may read for an account, or the reason it
 * may not. Only a login the CLI keeps in a config dir of its own is readable
 * AND attributable. A token-based account (`oauthTokenFile` / `oauthTokenRef`)
 * is not polled at all:
 *   - any `.credentials.json` in its dir is not the credential it runs on, so
 *     must not be read as this account; and
 *   - its own setup-token cannot be used instead. `claude setup-token` grants
 *     only the `user:inference` scope and the usage endpoint requires
 *     `user:profile`: it answers 403 `oauth_scope_insufficient` (verified
 *     against the live endpoint, Oct 2026; upstream anthropics/claude-code
 *     #11985, still open). Polling would be a guaranteed failure per tick.
 * Such accounts are steered by the shim's stream telemetry, which the
 * selection rules already handle on their own (USAGE_TOKEN_ACCOUNT_REASON).
 */
export function usagePollCredentialsFile(account: AccountConfig): { file: string } | { reason: string } {
  if (account.oauthTokenFile || account.oauthTokenRef) {
    return { reason: USAGE_TOKEN_ACCOUNT_REASON };
  }
  if (!account.native && !account.configDir) {
    return { reason: "no login dir to read credentials from" };
  }
  return { file: join(accountConfigDir(account), ".credentials.json") };
}

export function startUsagePoll(params: {
  accounts: AccountConfig[];
  pool?: PoolConfig;
  registrationMode?: unknown;
  logger: { info: (m: string) => void; warn: (m: string) => void };
  /** Test seam; defaults to the global fetch. */
  fetchImpl?: FetchLike;
}): { active: boolean; members: string[] } {
  const { logger, pool } = params;
  const mode = params.registrationMode;
  if (mode !== undefined && mode !== "full") return { active: false, members: [] };
  if (!pool || pool.usagePoll?.enabled === false) {
    stopUsagePoll();
    return { active: false, members: [] };
  }
  const poolId = pool.id?.trim() || "clawd";
  const members: UsagePollMember[] = [];
  const skipped: string[] = [];
  for (const id of pool.accounts ?? []) {
    const account = params.accounts.find((a) => a.id.trim() === id);
    if (!account) continue;
    const source = usagePollCredentialsFile(account);
    if ("file" in source) members.push({ id: account.id.trim(), credentialsFile: source.file });
    else skipped.push(`${account.id.trim()} (${source.reason})`);
  }
  if (members.length === 0) {
    stopUsagePoll();
    if (skipped.length > 0) logger.info(`[multi-clawd] usage poll: no pollable account — ${skipped.join("; ")}`);
    return { active: false, members: [] };
  }
  const intervalMs = effectiveUsagePollInterval(pool.usagePoll);
  const warnThreshold = effectiveUsageWarnThreshold(pool.usagePoll);
  const healthOptions = {
    utilizationThreshold: pool.utilizationThreshold,
    weeklyUtilizationThreshold: pool.weeklyUtilizationThreshold,
    staleAfterMs: pool.staleAfterMs,
    rotateOnOverage: pool.rotateOnOverage,
  };
  const signature = JSON.stringify({ poolId, members, intervalMs, warnThreshold, healthOptions });
  if (usageController?.signature === signature && usageController.fetchImpl === params.fetchImpl && usageTimer) {
    return { active: true, members: members.map((m) => m.id) };
  }
  stopUsagePoll();
  const fetchImpl: FetchLike = params.fetchImpl ?? ((url, init) => fetch(url, init));
  const controller = createUsagePollController({
    poolId,
    members,
    healthOptions,
    warnThreshold,
    io: {
      readFile: (path) => {
        try {
          return readFileSync(path, "utf8");
        } catch (err) {
          if ((err as { code?: string }).code === "ENOENT") return undefined;
          throw err;
        }
      },
      readHealth: (id) => {
        const shim = readHealthStateFile(healthStateFile(id), { strictSnapshot: true });
        // The poll's own file: absent or unusable both read as "no usage yet".
        // Nothing is at stake — the next tick rewrites it in full.
        let usage: AccountHealthState | undefined;
        try {
          usage = parseStoredState(readFileSync(usageStateFile(id), "utf8"));
        } catch {
          usage = undefined;
        }
        return mergeStoredHealth(shim, usage);
      },
      writeUsage: (id, state) => {
        const file = usageStateFile(id);
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.tmp-${process.pid}`;
        writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
        renameSync(tmp, file);
      },
      fetchImpl,
      raiseAlert: (alert) => raiseAlert(alert),
      clearAlert: (key) => {
        alertState = clearAlert(alertState, key);
      },
      alertKeysWithPrefix: (prefix) => alertKeysWithPrefix(alertState, prefix),
      logger,
    },
  });
  usageController = { signature, fetchImpl: params.fetchImpl, tick: controller.tick };
  const tick = () => void controller.tick().catch((err) => logger.warn(`[multi-clawd] usage poll tick failed: ${String(err)}`));
  usageInitial = setTimeout(tick, Math.min(20_000, intervalMs));
  usageInitial.unref?.();
  usageTimer = setInterval(tick, intervalMs);
  usageTimer.unref?.();
  logger.info(
    `[multi-clawd] usage poll: reading live usage for ${members.map((m) => m.id).join(", ")} every ${Math.round(
      intervalMs / 1000,
    )}s — rotate at ${Math.round((pool.utilizationThreshold ?? 0.85) * 100)}%${pool.weeklyUtilizationThreshold !== undefined ? ` (weekly ${Math.round(pool.weeklyUtilizationThreshold * 100)}%)` : ""}, warn at ${Math.round(warnThreshold * 100)}%${
      skipped.length > 0 ? `; not polled: ${skipped.join("; ")}` : ""
    }`,
  );
  return { active: true, members: members.map((m) => m.id) };
}

/** Run the usage poll once, now (diagnostics and tests). Undefined when inactive. */
export async function runUsagePollTickNow(): Promise<UsagePollReport | undefined> {
  return usageController?.tick();
}

export { usageAlertPrefix, usagePoolAlertKey };
