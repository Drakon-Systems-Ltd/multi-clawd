# DESIGN — multi-clawd

Multi-account Claude Code failover for OpenClaw.

## Problem

OpenClaw's bundled `claude-cli` backend drives one Claude Code subprocess, which
authenticates with a **single** native login. When that account hits a usage
limit (e.g. a "You've reached your Fable 5 limit" quota error), OpenClaw's
failover engine cannot re-drive the running subprocess onto a second Claude
account — it can only step to the **next model** in the chain (e.g. Opus).

So an operator who owns two Claude Max accounts cannot pool them: the second
account's Fable/Opus capacity sits idle while the failover drops a model tier.

### Why the obvious fixes don't work

Investigated and ruled out on 2026-07-13:

1. **`auth.order.claude-cli`** — the CLI subprocess doesn't consult OpenClaw's
   auth-profile rotation mid-run; it uses its own native login only. Inert.
2. **Registering the 2nd account as a `claude-cli` token profile**
   (`models auth paste-token --provider claude-cli`) — necessary but not
   sufficient; the backend still won't hot-swap logins mid-run. On a limit it
   still jumps to the next model, never the second account.
3. **A second CLI backend via plain `agents.defaults.cliBackends` config** —
   OpenClaw's model catalog treats a user-defined provider as an **API**
   provider: without `baseUrl` it refuses to load; with `baseUrl` it demands an
   API key instead of routing through the CLI wrapper. The `baseUrl` exemption
   is **plugin-owned** — only bundled/plugin-registered providers get it.

### The correct approach

A **plugin** that registers additional Claude backends via
`api.registerCliBackend(...)`. Plugin-registered backends get the same
first-class treatment as the bundled `claude-cli`: catalog exemption, the
loopback MCP tool bridge (`bundleMcp`), always-on native tools, and native
compaction ownership. Each backend points at its own isolated Claude login.

Result — a failover chain that pools accounts before dropping a tier:

```
claude-cli/claude-fable-5   (native login, main account)
  → claw2/claude-fable-5   (second login, this plugin)
    → anthropic/claude-opus-4-8
      → …
```

Both Fable backends are full Claude Code subprocesses, so the skills/hooks/MCP
harness is intact on both. No runtime swap, no harness loss.

## How OpenClaw CLI-backend plugins work

Three contracts (see OpenClaw docs `plugins/cli-backend-plugins`):

| Contract | File | Purpose |
| --- | --- | --- |
| Package entry | `package.json` (`openclaw.extensions` / `runtimeExtensions`) | Points at the runtime module |
| Manifest ownership | `openclaw.plugin.json` (`id`, `activation.onStartup`, `configSchema`) | Declares the plugin + config before runtime loads |
| Runtime registration | `src/index.ts` → `definePluginEntry({ register(api) { api.registerCliBackend(...) } })` | Registers each backend |

Key `CliBackendPlugin` fields we mirror from the bundled `claude-cli`:

- `config`: `command: "claude"`, args
  `["-p","--output-format","stream-json","--include-partial-messages","--verbose","--setting-sources","user","--allowedTools","mcp__openclaw__*","--disallowedTools","ScheduleWakeup,CronCreate,Bash(run_in_background:true),Monitor"]`,
  `resumeArgs` = same + `["--resume","{sessionId}"]`, `output: "jsonl"`,
  `input: "stdin"`, `modelArg: "--model"`, `sessionMode: "always"`, `serialize: true`.
- `bundleMcp: true`, `bundleMcpMode: "claude-config-file"` — the OpenClaw tool bridge.
- `nativeToolMode: "always-on"` — Claude Code's own tools.
- `ownsNativeCompaction: true` — Claude Code compacts internally.
- **`prepareExecution(ctx)`** — the crux: inject this account's login into the
  child env before launch:
  - `CLAUDE_CONFIG_DIR` = the account's isolated config dir
  - `CLAUDE_CODE_OAUTH_TOKEN` = the account's setup-token (from `oauthTokenFile`
    or resolved `oauthTokenRef`)
- `liveTest.defaultModelRef` for `openclaw models status --probe`.

### Model catalog (resolved 2026-07-13, openclaw 2026.6.11)

Because the backend id is not `claude-cli`, OpenClaw needs a model catalog for
the new provider id (otherwise "Unknown model …"). Verified against the real
SDK (`dist/registry-*.js`, `dist/model-catalog-*.js`,
`dist/providers-*.js`) and the bundled Anthropic plugin
(`register.runtime-*.js`):

- **`registerCliBackend` does NOT auto-contribute a catalog.** It only records
  the backend in the CLI-backend registry (which makes `isCliProvider` true and
  routes runs through the CLI runner with the full `bundleMcp`/native-tools
  harness — that's the plugin-owned `baseUrl` exemption).
- The bundled plugin publishes the `claude-cli/*` rows through its
  **ProviderPlugin's `augmentModelCatalog` hook**
  (`augmentModelCatalog: () => buildClaudeCliCatalogEntries()` on the
  `anthropic` provider). Catalog entries carry `provider: "claude-cli"` even
  though no provider with that id is registered — entry provider ids are
  independent of the registered provider id.
- We mirror that: per account, `api.registerProvider({ id, label, auth: [],
  augmentModelCatalog, resolveSyntheticAuth })`. `augmentModelCatalog` returns
  the Claude CLI rows under the account's provider id (fable-5 ctx 1,000,000;
  opus-4-8/4-7/4-6 + sonnet-4-6 ctx 1,048,576; sonnet-5/haiku-4-5 ctx 200,000;
  `reasoning: true`, `input: ["text","image"]`, `mediaInput.image` maxSidePx
  2576 for opus-4-8/4-7 else 1568). `resolveSyntheticAuth` returns the account
  token (mode `"token"`) so status/failover surfaces treat the backend as
  authenticated, mirroring `resolveClaudeCliSyntheticAuth`.
- **Manifest gate:** `resolveCatalogHookProviderPluginIds` only calls
  `augmentModelCatalog` for plugins whose manifest declares a non-empty
  `providers` list AND `modelCatalog.runtimeAugment: true` (the latter is
  implied for non-bundled plugins with providers, but we declare it
  explicitly). Hence `openclaw.plugin.json` carries
  `"providers": ["claw2"]`, `"cliBackends": ["claw2"]`,
  `"modelCatalog": {"runtimeAugment": true}`. The gate is plugin-level, so
  accounts with ids other than the manifest defaults still get catalog rows.
- **Env ordering is safe:** the runner applies the backend `clearEnv` to the
  inherited host env first, then merges the env returned by
  `prepareExecution`, so mirroring the bundled `CLAUDE_CLI_CLEAR_ENV` (which
  strips `CLAUDE_CONFIG_DIR`/`CLAUDE_CODE_OAUTH_TOKEN` from the host) does not
  clobber our injected per-account login.
- **Agent allowlist:** `agents.defaults.models` acts as a per-agent model
  allowlist; `claw2/claude-fable-5` must be added there (empty object
  is enough) or the gateway rejects the override. This is separate from the
  failover chain (`agents.defaults.model.primary`/`fallbacks`).

## The pool (v0.2): proactive near-limit rotation

The design requirement: roll to the second account when the first is **nearly**
maxed out (not after it hard-fails), and when both accounts / Anthropic are
down, let the chain drop to OpenAI then xAI. Reactive failover alone can't do
"nearly" — it needs a usage signal and a pre-error decision point.

### The usage signal

The Claude CLI's stream-json output emits an undocumented top-level
`rate_limit_event` record after each turn (verified live 2026-07-15,
cross-checked with independent 13-Jul captures):

```json
{"type":"rate_limit_event","rate_limit_info":{
  "status":"allowed_warning",       // allowed | allowed_warning | rejected
  "resetsAt":1784595600,            // epoch seconds
  "rateLimitType":"seven_day",      // five_hour | seven_day | ...
  "utilization":0.3,                // 0..1 (absent on some windows)
  "isUsingOverage":false}}
```

Fields vary by account/window (some samples carry `overageStatus`, others
`utilization`) — hence the tolerant parser in `shim-core.ts`: unknown
statuses/windows pass through, missing fields are fine, junk is ignored.

**OpenClaw never parses this record** (verified against 2026.7.1 internals:
the CLI runner extracts only token usage and error text). So the plugin
captures it itself: the backend spawns `dist/shim.js` (a transparent wrapper)
instead of `claude` directly. The shim passes stdin/stdout/stderr/argv/exit
through untouched — passthrough always wins over capture — and folds each
event into `~/.openclaw/state/multi-clawd/<account>.json`.

### The decision point: prepareExecution, not hooks

Plugin lifecycle hooks were the obvious mechanism and they do not work
(verified empirically on 2026.7.1, gateway RPC turns):

- `before_model_resolve` (returns `providerOverride`/`modelOverride`) is a
  **conversation hook**: non-bundled plugins need
  `plugins.entries.<id>.hooks.allowConversationAccess=true` — and even with
  that granted, the hook **never fires** for gateway RPC turns; the
  `resolveHookModelSelection` path that consults it is not reached
  (`session_start` from the same plugin fires fine).
- `before_agent_start` (legacy, same override fields) fires — but from the
  **prompt-build** call site (`agent-harness-runtime`), which ignores
  override fields. Its model-resolve call site never ran.

So rotation lives where the plugin has guaranteed, every-turn control:
`prepareExecution` on a dedicated **pool backend** (`pool.id`, default
`clawd`). Per launch it classifies each pooled account from its health file
and injects the login env of the first usable one:

- `rejected` + future `resetsAt` → **exhausted**, skipped (auto-unbinds when
  the reset passes — the home account reclaims the pool with no timer).
- any window `utilization >= utilizationThreshold` (default 0.85) →
  **near_limit**, skipped while a healthier account exists. When only
  near-limit accounts remain, the one with the most headroom serves (#93):
  each verdict carries the highest fresh utilization across its windows,
  taking the newer of the stream and usage-poll records per window; the lowest
  figure wins, equal figures keep pool order, a figure outranks no figure.
  Used to be the first near-limit account in pool order, which could run the
  account at 99% out while a sibling at 86% sat idle.
- `allowed_warning` alone does NOT rotate: the seven-day window warns at 0.3
  utilization in practice; only the utilization number is trusted.
- missing/stale health (default > 6 h) → **no_data**, treated as healthy:
  rotate only on positive evidence.
- whole pool exhausted → home account anyway, so the launch fails with a
  real limit error and OpenClaw's reactive chain drops provider
  (OpenAI → xAI), exactly as configured.

Trade-off: `CliBackendPrepareExecutionContext` has no session id, so
selection is stateless per session. A mid-conversation rotation used to lose
the Claude CLI's native session (it lives in the previous account's config
dir); the resume handover below now carries it across.

### Resume handover

OpenClaw keeps ONE CLI session binding per backend id, and the pool is one
backend id over several config dirs. When a session written by claw2 (during
a rotation) is resumed after the pool returns home to claw1, the CLI answers
"No conversation found with session ID", the gateway classifies it
`session_expired` and moves the turn to the next chain rung. It does NOT run a
fresh-session retry on the pool, so the pool never succeeds on that session,
the binding is never replaced, and the failure repeats on EVERY turn — not once
per rotation. Observed 22–27 Sep 2026: 60–90 failures a day, ~10 s each, every
turn pushed off the home account, until the chat was reset.

Fix: the shim (which sees `--resume <id>` in argv; `prepareExecution` does
not) copies the newest `<id>.jsonl` found across every member's
`projects/*/` into the launched account's config dir before spawning. The pool
passes the member dirs in `MULTI_CLAWD_SESSION_DIRS` (paths only, never
credentials). Verified live before shipping: a claw2-written session with a
signed thinking block resumed correctly under claw1 after the copy, and
failed with the exact production error without it.

Options weighed:
- **Pin selection to the account that owns the session** — impossible without
  the session id in `prepareExecution`, and it would contradict HEALTH BEATS
  STICKINESS: the owner is often the account that just hit its limit.
- **Key the stored binding per account** — the binding is OpenClaw core
  state keyed by provider id; a plugin cannot re-key it, and writing the
  session store from a plugin is off-limits.
- **Clear the binding after one `session_expired`** — also core state; it
  would also discard the Claude-side conversation (a reseeded fresh session
  replays a bounded, sanitized history, not the native transcript).
- **Hand the transcript over (chosen)** — keeps the pool's health choice,
  keeps the native session, and needs no core change.

Trade-offs of the handover: each account ends up with its own copy of a
rotated conversation (disk, not quota; one 8 MB copy per rotation, not per
turn); newest-mtime wins, which is sound because the backend serializes turns
so a conversation is linear; only the `.jsonl` moves — the sibling `<id>/`
sidecar dir (subagent and tool-result files) stays put and is still read by
absolute path. The handover is best-effort: any failure leaves the launch as
it was before, so the worst case is the old behaviour.

The in-turn retry (#19) is armed for `--resume` launches too (#24), with one
difference from the ordinary handover: it copies a PREFIX, not the newest
file. The CLI appends the incoming user message to the transcript before it
makes the request and appends the refusal after, so once a limit is known the
refusing account's copy already contains both. The shim records the
transcript's length before spawning and gives the sibling exactly that many
bytes. The refusing account's copy keeps the stray tail until the next launch
there, when the ordinary handover replaces it with the sibling's newer copy.

### Manual compaction (#159)

The backends declare `ownsNativeCompaction`, so OpenClaw refuses a manual
`/compact` unless the backend also declares the public `manualCompaction`
contract. What the host does with a declaration (`compactNativeCliSession`,
`resolveCliExecutionTarget`; read from the dist of 2026.8.1, 2026.11.1 and
2026.11.2 and from the tagged source of 2026.10.10):

1. `prepareExecution` runs with the ordinary context: no session id, no
   control-operation marker.
2. `resolveExecutionArgs` runs on `resumeArgs`; from 2026.11.2 its context
   carries `controlOperation: "compact"`.
3. The host spawns `config.command` itself with `/compact [instructions]` as
   an argument. A prepared `execute` transport is not used for this run. On
   a verified launch that command is claude; on a legacy launch it is node
   with the shim.
4. Success requires `validateOutput` to confirm it: a `compact_boundary`
   system event or `compact_result: "success"`.

The run is queued in the same lane as that session's turns: the host computes
one lane key per OpenClaw session for a backend with a live-session mode
(`resolveCliRunQueueKey`) and both launch targets run inside it, so a turn and
a compaction of one session do not overlap.

Decision:

- **Single-account backend, verified launch: declared.** The command is
  claude, the env is that account's login, and the session can only be in
  that account's config dir. Our shim does not run, so the request is not a
  served launch and writes no state. The contract is a port of the bundled
  one, and the resolver drops the `bypassPermissions` mode for the control
  run (any other mode is kept), as the bundled resolver declines to inject it
  on 2026.11.2. The match is by value: the backend's argv takes no
  operator-supplied flags, so the exec-policy injection is its only source. Established with a fixture claude driven by the rules above, not
  by a live `/compact` on a running gateway.
- **Pooled backend: not declared; the host's refusal stands.** The handover
  above is what makes a pooled session resumable on the launched account, and
  it lives in the shim, which step 3 skips; step 1 cannot replace it without
  the session id. After a rotation the selected account can hold a stale
  prefix of the conversation. Claude would compact that prefix and report
  success, the rewritten file would become the newest copy, and the next
  handover would install it over the real conversation.
  `tests/issue-159-manual-compaction.test.ts` reproduces the rewrite and the
  planner's choice with a fixture claude; it is a reproduction from the rules
  above, not a run of the host.
- **Single-account backend, legacy launch: not declared.** The host would run
  the shim, which records every spawn as a served launch.

Options weighed for the pool:
- **Carry the session from `prepareExecution` to `resolveExecutionArgs` in
  module state and hand over there** — neither hook is given the session, and
  the ordering between them is not part of the contract.
- **Hand over every session on every prepare** — unbounded work per launch,
  and wrong under session affinity, which picks the account inside the
  transport.
- **Detect the bad run in `validateOutput`** — it runs after claude has
  already rewritten the transcript.
- **Move, not copy, on handover so no stale prefix exists** — deleting
  transcripts to make a later refusal safe trades one data-loss risk for
  another, and the control run would still fail whenever selection and the
  session's holder differ.

What would unblock the pool: the host passing the resumed session id to
`prepareExecution` for a control operation, or routing control operations
through the prepared `execute` transport.

### Native accounts

`"native": true` pools the machine's main login without copying credentials.
Crucial macOS detail: the OS keychain is only consulted when
`CLAUDE_CONFIG_DIR` is **unset** — pointing it at `~/.claude` explicitly
switches the CLI to file-based credentials and fails with "Not logged in".
Native accounts therefore set neither the config dir nor a token.

### Future-proof model resolution

Nothing is gated on a hardcoded model list (the flagship subscription model
is expected to change, e.g. Fable 5 → Opus 5):

- `resolveDynamicModel` accepts **any** modern lowercase `claude-*` id
  (mirroring core's own Anthropic forward-compat resolver); known ids get
  real specs, unknown ones conservative defaults (200k ctx / 64k out).
- `augmentModelCatalog` mirrors the bundled Claude catalog **live** at
  catalog-build time from the installed OpenClaw's public artifacts, resolved
  by file path since the exports map hides them: the legacy builder
  (`dist/extensions/anthropic/cli-catalog.js`, OpenClaw <= 2026.8) where it
  still ships, otherwise the bundled Anthropic extension manifest
  (`dist/extensions/anthropic/openclaw.plugin.json`, `modelCatalog`; the
  `claude-cli` list when non-empty, else the `anthropic` list, since OpenClaw
  >= 2026.9 discovers the CLI menu at runtime and the manifest is the only
  static declaration). Falls back to a built-in list when neither is
  readable; the built-in list is kept a superset of the manifest's ids. No
  CLI is spawned and no credential is read. New models OpenClaw ships appear
  on our backends automatically.
- Per-account `models` / `defaultModel` config provides operator overrides.

### Eviction (openclaw#107408): why there is no in-process fix

Verified against the 2026.7.1 loader: `register()` runs once, synchronously,
during registry build; `registerCliBackend`/`registerProvider` are **not**
late-callable (the guarded api proxy silently no-ops them after close);
there is no registry-rebuilt event, no timer hook, and no plugin API that
forces a rebuild. The eviction is a *narrower registry snapshot becoming
active*, not a removal — recovery is a full-scope rebuild (gateway restart
re-runs `register()`). Hence `scripts/eviction-watchdog.mjs` (log-signature →
restart, once per event) on affected OpenClaw ≤ 2026.7.1 runtimes. OpenClaw
2026.8.1 carries the registry-preservation fix from openclaw#108110.

## v0.3: hardening (field-feedback release)

Built from the 15-Jul field feedback round. Everything below is unit-tested;
base includes 7089c88 (shim
window-persistence fix — a five_hour-only turn no longer erases the last
seven_day utilization; windows merge and expire individually, 24h default).

### oauthTokenRef — no plaintext tokens

`accounts[].oauthTokenRef` takes the same `{source, provider, id}` shape as
every other secret in openclaw.json and resolves through the gateway's own
configured secret providers (`resolveSecretRefValues` from the plugin SDK).
Launch path resolves async with an in-memory TTL cache (5 min — provider
rotation is picked up on expiry); sync surfaces (resolveSyntheticAuth) peek
the warm cache. Failures degrade only that account, are never thrown, never
cached, and are logged with a fixed reason code
(`credential_resolution_failed (ErrorClass)`) — no token values, no ref
metadata, no provider text (three leak classes, all tested). Token
sources are mutually exclusive per account; violations warn loudly with
deterministic precedence (native > file > ref).

### Sticky pool selection

Once the pool rotates away from home, it stays on the rotated-to account for
`pool.minDwellMs` (default 10 min) before returning home — so turns don't
flap across the utilization threshold and mid-conversation session loss
happens at most once per rotation event. HEALTH BEATS STICKINESS: dwell only
delays the benign direction (returning home); a sticky account that degrades
is abandoned immediately. Sticky state persists at
`state/multi-clawd/pool-<id>.sticky.json` and survives gateway restarts.

### Operator alerts + login-health probes

- Alerts ride the agent's own heartbeat (`heartbeat_prompt_contribution`
  hook, prompt-injection class — not conversation-gated), so they reach the
  operator via the normal channel (e.g. Telegram) instead of dying as
  journal lines. Errors persist 6h, info 30min, deduped by key.
- A 15-min login-health probe checks each account's credential *source*
  (token-file shape / stored OAuth credential / ref resolution) without
  spending quota, and raises an alert on the ok→broken transition —
  registration success no longer masks dead logins (a native
  silent-login-death class).
- **Proof, not presence.** A stored OAuth credential (macOS Keychain item,
  else `.credentials.json`, in the CLI's own order) is `ok` only when its
  access token is unexpired, or expired but followed by a successful turn
  (a shim telemetry window, or an explicit ok record, within 24h) proving the
  refresh works — the shim's evidence only, never the usage poll's, which
  rides the credentials file and so may be a different copy. Expired and
  unproven is `unverified`: one info line per
  transition, no alert, selection-neutral — it is routine for an idle account
  and also exactly what a dead refresh token looks like at rest, so it is
  reported as neither alive nor dead. The Keychain is always read under an
  explicit `acct` (the CLI's `$USER` → OS user → `claude-code-user` rule):
  `find-generic-password -s` alone returns whichever same-service item it
  finds first. Token strings are reduced to metadata where they are read.
- **Ref-backed probe failure classification (v0.3.x).** A `oauthTokenRef`
  probe no longer declares a login dead on the first empty resolve: a
  transient provider outage (op timeout, ENETUNREACH — `resolveDetailed`
  returns `provider_error`) marks the account **degraded** (one info line,
  no alert) and retries, and is only declared broken after **3 consecutive
  provider-error probes AND ≥10 min** since the streak's first failure (both,
  so a fast burst can't trip a false alert). A resolver that *ran* and
  returned nothing/non-string (`empty_result`) is a credential problem and
  breaks immediately. Success resets the streak and clears degraded; recovery
  clears the alert from either degraded or broken. The tracker
  (`createRefProbeTracker`) is pure and tested; gate-2 redaction is preserved
  end-to-end (only error *class* names ever reach a log line).
- **Probe verdicts reach selection — but only the credential ones.** A broken
  verdict now names its evidence (`RefProbeStatus.cause`), and the two kinds
  are acted on differently, because conflating them is how a probe can make an
  outage worse:
  - `credential` (the resolver ran and came back empty) is positive evidence
    against that ACCOUNT. It writes the same credential-failure record the
    shim writes reactively, so the next pooled launch excludes the account.
    Written on every broken observation, not only the transition into it: the
    record is TTL-bounded (15 min) and the probe runs on the same cadence, so
    a transition-only write would let the exclusion lapse under a login that
    is still dead. Before this, a probe could declare an account dead and
    selection would never hear about it — the verdict was inert, and turns
    kept launching on the condemned account.
  - `provider` (the resolver never answered) is evidence about the HOST, and
    is deliberately **selection-neutral**: it alerts, naming connectivity, and
    changes nothing else. A host-level network fault fails every account's
    probe at once, so benching on it would rotate away from a healthy login —
    or, with every member equally unreachable, refuse the launch outright with
    an auth error naming a re-authentication that would fix nothing.
  - A probe `ok` still clears nothing. A credential *source* that resolves is
    not proof the session is accepted; clearing on presence would un-bench a
    dead login on the next tick.
  - The source check (file shape / keychain / credentials.json) stays
    alert-only for the same reason: it reports on the source, and a present
    credential being a rejected session is the whole failure class.
- **Probe history survives `register()`.** The failure streak and last-status
  maps are per-account module state, not per-registration closures. `register()`
  re-runs on every config rebuild, and when those maps were rebuilt with it, a
  rebuild landing mid-outage reset the streak to zero — a resolver failing
  continuously never reached its 3-consecutive threshold. History is pruned
  only when an account leaves the config.
- Pool rotations, return-home events, and whole-pool exhaustion raise alerts
  too; the out-of-process watchdog appends to
  `state/multi-clawd/alerts-spool.jsonl`, ingested at each heartbeat.

### Turn-safe eviction watchdog (lane-guard pattern)

`scripts/eviction-watchdog.mjs` now defers restarts while work is in flight,
detected two ways: any agent session transcript written within 180s (all
agents, not just main), or a live pid in the opt-in
`$MULTI_CLAWD_WORKER_PID_DIR` (catches long tool calls whose transcripts go
quiet). Pending evictions persist in `watchdog.json` (survive log rotation);
MAX_DEFER 15 min forces the restart anyway — the backends are already
broken, endless deferral protects nothing; RESTART_COOLDOWN 10 min sits on
top of once-per-eviction dedupe; missing evidence never restarts; every
restart is operator-notified via the alert spool. Decision core is pure and
tested (`src/watchdog-core.ts`).

### Doctor + installer sanity

- `npm run doctor` (`scripts/doctor.mjs`): one command that says whether a
  box is actually ready — manifest/config key agreement (prints the exact
  strip plan for the --force trap; `--preflight`), dist freshness, claude
  CLI presence, per-account credential health judged on expiry and proof
  (values never printed), a credential split-store check (more than one copy
  of a login's OAuth credential — rotating refresh tokens let the copies
  diverge silently, leaving all but one unable to refresh), native identity
  resolved with any inherited `CLAUDE_CONFIG_DIR` ignored,
  telemetry state ages, pool membership + sticky, watchdog presence, and an
  optional `--probe` end-to-end turn.
- `npm install` now triggers `prepare` → build, killing the
  stale-gitignored-dist failure class after every pull.

### Known v0.3 limitations (on the record)

- Same-account **concurrent** shim writes are not synchronized: the
  window-persistence fix is read-merge-atomic-rename, which closes the
  sequential-overwrite defect but is not concurrency coverage. The
  corrupt-state preservation below does not change this: two truly concurrent
  shims for the same account still race read→write, **last-rename-wins** drops
  whichever event lost the race. Full concurrency coverage is v0.4 work.
- **Corrupt state-file preservation (v0.3.x).** `readPersistedState` used to
  swallow *all* read/parse failures and start fresh, so a corrupt or
  unreadable state file silently erased the last seven_day observation with
  zero trace (the disappearance-autopsy gap). It now distinguishes ENOENT
  (benign — silent fresh start) from exists-but-unreadable/unparseable via the
  pure `classifyStateReadFailure`: on the bad path it writes an operator note
  to stderr and best-effort preserves the original bytes to a
  `<state>.corrupt-<ts>` sidecar (mode 0600) for autopsy, swallowing any error
  in the preserve step itself, then starts fresh. The invariant stands — a
  broken state file must never break a live turn.
- **Unknown / unrecognized window kinds (v0.3.x).** The CLI has been observed
  emitting a `rate_limit_event` with no usable `rateLimitType` (missing or
  non-string); it lands under the fallback window key `"unknown"`. This is
  handled **conservatively by construction**, not by special-casing the key:
  - A `rejected` status with no *future* `resetsAt` never rotates the pool —
    so an unknown-kind rejection with no reset cannot trigger a spurious
    rotation.
  - `utilization >= threshold` DOES count as `near_limit` even for unknown
    kinds — positive evidence of pressure is honoured regardless of the window
    key. A real limit we can't name still steers us away.
  This asymmetry (ignore ambiguous negatives, honour concrete positives) is
  deliberate. Two v0.3.x diagnostics support autopsy without changing this
  behaviour: `parseRateLimitEvent` captures the raw `rate_limit_info` as
  compact JSON (`rawInfo`, capped 512 chars) whenever the kind is unusable, and
  it rides through to the persisted window entry; and `mergeHealthStates`
  prunes any window whose newest observation predates `PRUNE_AFTER_MS`
  (default 14 days), run *after* the merge so a window is aged by its freshest
  `seenAt` — this stops junk `"unknown"` buckets from accreting in the file
  forever.
- Five-hour windows never carry a utilization number (observed
  across deployments), so proactive rotation can only fire on weekly windows; a
  locally-derived 5h signal (per-account turn counting) is v0.4 design work.
- Sticky selection is per-pool, not per-session — OpenClaw's
  `prepareExecution` context has no session id. The shim's resume handover
  moves the session to the chosen account instead. (Historical v0.3-era
  limit: since 2.4.0 the opt-in `pool.sessionAffinity` pins shimmed Claude CLI
  launches that carry a session id; see the README. Sticky selection itself
  stays per-pool, and launches without a session id, direct Anthropic and
  side-question launches are unchanged. Per-session affinity for non-shim
  runtimes remains part of the v0.4 standalone-proxy track.)
- **CLI-served turns are extension-tool-mute.** When a turn is served through
  a CLI backend (reseeded CLI harness rather than the native runtime), host
  extension and MCP tools are absent for the duration. The mute is
  **one-directional**: host tool calls are unavailable, but exec and file writes
  survive, so file-based status JSON keeps reporting. Consequences:
  - A fallback served through this class may be unable to send a host-tool-based
    security alert or refusal. Operators should account for that before relying
    on CLI fallback for critical notification paths.
  - The bounded mitigation is a **gateway-side queued-outbox flush** —
    plugin-local and testable. Full extension-tool bridging into the reseeded
    CLI harness requires an upstream OpenClaw change; this plugin does not grow
    into a shim of the whole tool system.
  - The telemetry plane stays file-based and never host-tool-dependent. The
    degraded CLI-served state is precisely when reporting must keep working.

## v0.3.5: tier-aware degradation + pinned lanes

The tier-degradation features. When the WHOLE pool is exhausted, a launch
steps down the configured same-provider ladder (e.g. Fable 5 → Opus 4.8) on
the least-bad account instead of hard-failing to the next provider. Rules:

- While ANY pooled account can still serve the requested tier, rotation wins
  — degradation is strictly the last step before provider drop.
- Requests already at/below the ladder never degrade further.
- Pinned lanes (agent-dir / workspace-dir substring matchers) never degrade:
  contractual "always this model" lanes fail over via the chain instead.
- Single-account pools are allowed when a ladder is configured — the pool
  then exists purely for tier policy on that one account, which replaces
  bespoke "switch to Opus at 95%" watchers on single-account hosts.

Mechanics: the decision lives in the pool's `prepareExecution` (it has the
requested `modelId` + pool health); the swap is enforced by the shim
rewriting `--model` in its own argv (`MULTI_CLAWD_MODEL_OVERRIDE`).
`resolveExecutionArgs` was investigated and rejected: the runner appends
`--model <requested>` AFTER hook-provided argv, and last-wins parsing would
override any injected model. The shim is the process we own, so the rewrite
is race-free there and works on resume launches too. Degraded launches log
and raise an operator alert (`degrade:<poolId>`), and turns keep full session
continuity — same account, same config dir, different tier.

Note the chain-level dual: successive fallbacks `clawd/claude-fable-5 →
clawd/claude-opus-4-8` (as a fallback-primary host runs) achieve tier degradation for
multi-account pools reactively. Pool-internal degradation adds the
single-account case, pin exemptions, and one fewer failed launch.

## v0.3.6: reactive model-limit capture + model-aware health

Root cause fix for the weekly max-out failure mode (a maxed Fable weekly did
not flip accounts). The gap: weekly windows are only written
when turns run on an account near its limit, so a quiet home account has NO
weekly telemetry — proactive rotation is blind, and the reactive 429 steps
the chain PAST the pool with no second chance on the other account.

Fix, two halves:

- **The 429 IS telemetry.** The shim recognises the reactive limit error
  ("You've reached your Fable 5 limit…" on a genuine error record — quoted
  text in successful results does not trigger) and records a
  **model-scoped** rejected window (`model:<canonical-id>`, keyed by the
  shim's own effective argv model, which is authoritative even under
  degradation rewrites). Reset time reuses the account's fresh weekly
  window when present; otherwise a 60-min TTL governs at read time.
- **Health is model-aware.** `classifyAccountHealth` takes the requested
  model: `model:*` windows gate only matching requests — exhausted-for-Fable
  does not stop the account serving Opus. Account-level windows behave as
  before.

Result: even with zero prior telemetry, the FIRST 429 teaches the pool, and
the next launch for that model rotates to the other account. The turn that
hit the 429 itself still escapes to the chain (OpenClaw offers no in-turn
retry of the same chain entry) — one degraded turn per limit event is the
accepted cost; every subsequent turn account-flips.

## Credential health: runtime auth failures feed selection

Quota was the pool's entire vocabulary, so it could only answer "how much of
this account is left" — never "can this account authenticate at all". When the
Claude CLI rejects an account's OAuth session (HTTP 410 `session_expired`),
every quota window still reads `allowed`, selection sees nothing wrong, and the
same dead login wins every `clawd/*` fallback rung of a run in seconds. The
outer chain eventually leaves the pool for another provider, so agents survive
— but cross-account failover, the entire point of the pool, never happens.

The shape mirrors the v0.3.6 fix (an error IS telemetry), on a second
dimension:

- **Auth failures are a distinct event class.** The shim recognises definitive
  CLI auth errors on genuine error records — `parseAuthFailure`, matching
  auth-specific wording only. A bare "session expired" deliberately does NOT
  match: a rotation that resumes a CLI session living in the previous account's
  config dir fails that way, and benching the account just rotated *to* would
  be exactly backwards.
- **Disabled subscription access stops the pool (#221).** The CLI's
  "Your organization has disabled Claude subscription access for Claude Code"
  (wording from the public 2.1.333 build) is matched by wording, with the
  organisation as the subject, because the typed kind on the notice
  (`oauth_org_not_allowed`) is also used with other texts and the terminal
  result carries no kind. If a later build rewords it, the refusal is
  forwarded unrecorded, as it was before. The wording is that build's default
  text for the kind, printed whenever the plan is not known to be Pro or Max,
  so it does not prove an administrator's decision — and it cannot rule one
  out. The pool therefore does not work around it:
  - *Recorded with its cause.* The shim stores the credential failure with
    `cause: "org_access_disabled"`, decided on the CLI's full text. Readers
    use the stored cause, not the capped `reason` excerpt, so a long prefix
    cannot turn the record into an ordinary dead login. A later failure on
    the same account (an expired session, the login probe's re-stamp) keeps
    the cause, with the denial's own time in `causeSeenAt`, whichever order
    two processes' writes are merged in; only an observed success ends it.
    A failed record that replaces an "ok" keeps the time of that success
    (`lastOkAt`), and a denial stands only while it is newer than the last
    success, so a copy of an ended denial still held in a long-lived
    process's memory, or a delta that lands late, cannot bring it back.
  - *No expiry.* The record has no hard-exclusion window and never becomes
    `credential_unverified`, so the pool never spends a launch re-testing
    the account on its own.
  - *The pool stops.* While any enabled member carries the cause, the pool's
    `prepareExecution` raises the `pool-held:<pool>` error alert and throws
    before it selects: no sibling is chosen, no sticky entry or rotation is
    written, on the launch after the refusal and on every later one. The
    refused turn itself is forwarded to the host unchanged and is not
    retried in-turn, as for any auth failure. Sessions already running are
    not touched, and a turn in flight on another account that then meets a
    limit is passed through rather than hopped to a sibling (the shim is
    given every enabled member's state-file path, `MULTI_CLAWD_POOL_STATE_FILES`,
    because the retry roster leaves out the launched account and
    secret-reference members). The
    direct-route loop likewise leaves the `anthropic` profile order as it
    is, and `multi-clawd direct sync` writes none. The heartbeat re-reads
    member state, so the alert appears without waiting for a refused launch
    and ends when the cause does; earlier alerts about the denied account's
    login are retired with it.
  - *What lifts it.* A real, non-error result from a launch on that account
    started after the denial was recorded — in practice
    `multi-clawd doctor --probe`, once the organisation's admin has enabled
    access. The probe runs the account's own backend, so where
    `agents.defaults.modelPolicy.allow` is set it needs `<account>/*` in it. `multi-clawd login` does not: a sign-in succeeding says nothing
    about the organisation's setting. Time does not. The operator can also
    take the account out of the pool (`pool.accounts[].disabled: true`),
    which is their decision to make and not one the pool makes for them.
    Disabling the denied member releases the hold: `registerPoolBackend`
    builds the roster it classifies with `disabled !== true`, so a member
    set `disabled: true` is absent from the hold check and from selection,
    and the pool launches on the members that remain (covered by
    `tests/issue-221-pool-wiring.test.ts`). The stored denial is not
    deleted; putting the member back in the pool brings the hold back.
  - *What it does not cover.* An account's own backend (`<account>/…` in the
    host's chain) is an explicit route the operator configured and is not
    held. Only the past-due *wording* under the same kind is left
    unclassified, not every past-due account.
  `explain`, `doctor`, `login` and the alert all say that logging in again
  does not lift it and name the admin and `doctor --probe`.
- **Credential health persists beside the windows**, in the same per-account
  state file, with the same newer-`seenAt`-wins merge. Clearing writes an
  explicit `ok` record rather than deleting the field — a deletion would lose
  the read-merge-write race against the stale `failed` still on disk and
  resurrect the exclusion it was meant to end.
- **Classification checks credentials before quota.** A rejected login cannot
  serve any model at any utilization, so `credential_failed` outranks every
  window rule. It is also unusable in a stronger sense than `exhausted`: an
  exhausted account still authenticates, so it can serve a degraded tier or
  produce a real quota error; a rejected one can do neither. When nothing is
  usable, selection therefore prefers a member that can at least authenticate.
- **Hard exclusion for 15 minutes; cleared only by observed success.** Long
  enough that one dead login cannot consume a run's fallback rungs. Past it
  the record does NOT expire into health (it once did, and the account read
  `ok` with no successful turn in between): it reads `credential_unverified`,
  which is never chosen over a proven member and is used only as a re-test
  when nothing proven can serve, so a login fixed out-of-band is still found
  — and one still dead re-records and is benched again. The pool's
  `credential:<pool>:<id>` alert stays raised under the same key while either
  verdict holds. A failed record is exempt from the 14-day state pruning.
  Clears: a successful turn through the shim, `multi-clawd login <account>`,
  or `doctor --probe` (a real turn). The periodic login probe is deliberately
  NOT a clear — it checks credential *sources*, and a present credential
  being a rejected session is the whole failure mode.
- **What the 14-day retention keeps, checked against `mergeHealthStates`.**
  The horizon is `PRUNE_AFTER_MS` (14 days), applied after the merge and only
  when the caller passes `now`. A usage window older than it is dropped. A
  credential record with `status: "ok"` older than it is dropped too, which is
  why an account with no recent observation reads as never observed rather
  than as proven healthy. A credential record with `status: "failed"` is never
  dropped, at any age: dropping it would turn an unresolved auth failure back
  into a clean record with no successful turn in between. A billing record is
  dropped at the same horizon; the reader has already stopped honouring a
  refusal after its own much shorter cooldown.
- **All members broken is a hard error, once.** There is no account to rotate
  to and no tier to degrade into, so the pool fails the launch with a single
  error naming re-authentication instead of relaunching the same rejected
  session per rung. Quota exhaustion and credential failure stay separate
  alerts throughout, because the operator's action differs: wait vs log back in.

## Billing refusals: an account-level cooldown (#126)

A third failure class joins quota and credential. When the provider refuses a
request because the account's credit balance is too low, every quota window
still reads `allowed` and the login is fine, so nothing recorded it: the error
was forwarded, the pool re-elected the same account on the next launch, and
the in-turn retry never fired.

- **Evidence first, marker only.** The public Claude CLI (2.1.316–2.1.318
  builds) types the top-level `error` of its stream-json `assistant` record
  from a fixed enum — the same values its StopFailure hook exposes to
  matchers — and emits `billing_error` for exactly one condition: the API's
  HTTP 400 "Your credit balance is too low to access the Anthropic API". The
  shim matches that kind and nothing else. The wording ("Credit balance too
  low · Add funds: …") is the CLI's fallback text and is never matched; a
  record with the words but no kind, a 402, and every other error are
  forwarded unchanged. The 2.1.76 build has no such kind, so an older CLI
  keeps the previous behaviour.
- **Account-level, bounded, self-expiring.** A `billing` record beside the
  windows and the credential record (same newer-`seenAt` merge, same explicit
  "ok" on clear). It outranks quota for every model and sits behind the
  credential verdict, because a dead login cannot even be billed and the fixes
  differ. `billing_refused` lasts BILLING_REFUSED_TTL_MS (15 minutes): the
  remedy is a payment nothing here can observe, so the launch after the
  cooldown is the probe, and a successful turn — a real non-error result in
  the stream, not merely a clean exit, since the CLI can exit 0 on a refusal
  — ends it early. Never chosen by
  any strategy; as a last resort it ranks behind an exhausted member (whose
  block may have lifted) and ahead of a dead login (it can authenticate, and
  the host classifies the billing error it produces and fails the turn over).
  It does not count toward the all-logins-dead hard error.
- **Same hop, same invariants.** The shim treats the refusal as a retry cause
  like a model limit: one hop, to a healthy sibling (or one overdue a
  re-probe), decided only at the child's natural close after a terminal error
  result, with the prompt replayed in full; nothing is killed, no partial
  output is forwarded, and a resumed session travels with its transcript or
  the retry is refused. The journal records the retry with reason `billing`;
  `explain` says BILLING REFUSED; a `billing:<pool>:<account>` alert holds
  exactly while the verdict does: its TTL is the cooldown's remainder and
  every heartbeat re-derives it from the account's current state, so expiry
  and an early recovery both reach the operator without a pooled launch in
  between.
- **Measured and left alone (same CLI source).** `account_on_hold` is emitted
  only behind a remote feature flag, so it is not relied on. A past-due
  subscription is reported under `oauth_org_not_allowed`, a kind the CLI also
  uses for an organisation that disabled subscription access — the two differ
  only by wording, so the kind is never matched and the past-due case is not
  classified. The organisation wording is recorded as a credential failure
  that stops the pool rather than rotating it (#221, under "Credential
  health" above). `api_error: "model_requires_usage_credits"`
  (a 429 carrying `rate_limit_info`) is a model-scoped, reset-bearing
  refusal — a limit, not an account fault — and stays on the limit/transient
  paths.

## v1.9: one pool, both Claude transports

OpenClaw reaches Claude two ways, and until v1.9 the pool governed only one:

| Transport | Model refs | Credential | Who picks the account |
| --- | --- | --- | --- |
| Claude Code CLI | `<pool>/*`, `claw<N>/*` | the account's own login, injected by `prepareExecution` | this plugin (health-aware, proactive) |
| Direct Anthropic API | `anthropic/*` | an `anthropic:*` **auth profile** (a `claude setup-token` stores as `type: "token"`) | OpenClaw's auth-profile order, with reactive cooldowns |

A setup-token authenticates both transports, and both spend the same account
windows (the five-hour and weekly limits the CLI reports in `rate_limit_event`).
So the health file the shim already writes is also the health of that
account's direct-route profile. v1.9 uses that one signal to steer both.

### What OpenClaw does on its own (read from the 2026.9.6 dist)

These facts decide the design. All were read from the installed dist; see
"What was not measured" for the limits of that.

- **Profiles and order are per agent, layered.** Credentials written for the
  default agent land in the shared auth store. `openclaw models auth order set`
  writes a per-agent *stored order*, which wins over config `auth.order`. With
  no explicit order, every eligible profile is tried round-robin. With one, an
  omitted profile is **never** tried. The order is re-read on every run, and
  the CLI publishes the change to the running gateway itself (`models.authRefresh`),
  so no restart is needed. `order set` refuses ids missing from the store.
- **Reactive rotation covers token profiles.** HTTP 429 and subscription limit
  text ("reached your … limit", "usage limit", weekly/daily limits) classify as
  `rate_limit`. That cools the profile down, model-scoped, whatever its type.
  The same turn then rotates to the next profile in order before it falls back
  to another model. That rotation is **capped at one** when model fallbacks are
  configured (a hardcoded constant, no knob). Before rotating, a profile gets
  bounded same-profile retries.
- **Sessions pin their profile.** An automatically chosen profile is pinned
  per session and survives an order change. It moves when the pinned profile
  cools down, is disabled, is removed, or disappears from the order.
- **No plugin can choose the profile per run.** `ProviderPlugin.resolveAuthProfileId`
  runs only for the plugin that owns the provider (for `anthropic`, the bundled
  one). `before_model_resolve` returns model/provider overrides and nothing
  about auth. `api.runtime.modelAuth` is read-only.

### Decision: keep the order in health order, from a gateway-side timer

The only lever a third-party plugin has is the *order* (plus the credentials
themselves). The plugin therefore keeps each managed agent's `anthropic`
stored order in pool-health order:

- **Leader:** chosen by exactly the rule the CLI pool uses (`decideStickySelection`).
  Home comes first. The pool rotates away on `near_limit`/`exhausted` while a
  healthier account exists, waits `minDwellMs` before returning home, and health
  beats stickiness. Both transports lean on the same account at the same moment.
- **The rest, by rank:** usable, then near-limit (most headroom first, #93),
  then exhausted, then rejected
  login, with ties in pool order. **Every managed profile stays in the order.**
  OpenClaw never tries an omitted profile, so dropping an exhausted account
  would also remove the last resort.
- **Profiles the plugin does not manage are kept.** They go after the managed
  ones in their existing relative order. When no explicit order existed, every
  other stored `anthropic` profile is appended, so the plugin never removes a
  profile OpenClaw would previously have tried.

**Where it runs, and why not the alternatives:**

- *`prepareExecution`* fires only on CLI launches. A gateway serving only
  `anthropic/*` turns would never re-order. Rejected.
- *Plugin hooks* do not work here: no hook exposes profile selection, and
  `before_model_resolve` has already been measured not to fire for gateway RPC
  turns (see "The decision point" above). Rejected.
- *The eviction watchdog* is optional on OpenClaw ≥ 2026.8.1 and missing on
  many hosts. Rejected as the primary path.
- **A gateway-side timer (chosen).** It is started by `register()` like the
  login probe, and ticks every `directRoute.intervalMs` (default 60 s). Each
  tick is cheap: it reads the health files and plans the managed part of the
  order. Only when that part differs from what was last applied (or the last
  assertion is over an hour old) does it read the live order
  (`openclaw models auth order get --json`, `models auth list --json`). It
  writes with `openclaw models auth order set` only if the full plan differs.
  The write goes through the supported CLI rather than the in-process SDK
  writer for one reason: the CLI publishes the change to the running gateway
  itself. The SDK writer only refreshes the runtime snapshot if the plugin's
  `openclaw/plugin-sdk` import shares a module instance with the gateway's
  store, and that is not something to rely on unmeasured. A failed write backs
  off for 10 minutes per agent and logs once.

**What proactive ordering buys, stated precisely:**

- New sessions, and sessions whose pinned profile cools down, start on the
  healthiest account. A nearly-maxed account is deprioritised **before** it
  errors.
- A session already pinned to a near-limit account keeps it until the account
  actually rate-limits. At that point OpenClaw's in-turn rotation moves it to
  the next profile, which is now the healthiest, because the plugin put it
  second. With fallbacks configured only one rotation happens per turn, so the
  order is what makes that single rotation land on the right account.
- The plugin does **not** mark profiles cooled down or blocked itself. The SDK
  writers exist, but their semantics (`source` typed for other providers,
  `blockedUntil` pinning an account out until a weekly reset) would let a stale
  health file take a working account out of service. Reactive cooldowns stay
  OpenClaw's.
- Health still comes only from CLI turns (the shim). Direct-route traffic
  spends the same windows but produces no telemetry the plugin can read. A
  host that sends most Claude traffic over `anthropic/*` therefore gets
  mostly `no_data` verdicts (treated as healthy), and relies on OpenClaw's
  reactive rotation until CLI turns refresh the picture.

### Credentials: supplied explicitly, stored through supported paths

An account opts in with `direct`:

- `direct: true` reuses the account's own setup-token (`oauthTokenRef` /
  `oauthTokenFile`).
- `direct: { tokenRef }` / `{ tokenFile }` supply a setup-token for the direct
  route only. This is the only option for a `native` or `configDir` login.
  Those logins are rotating single-use OAuth grants, and duplicating one
  invalidates a copy on the next refresh (the same rule as the Hermes adapter).
  **Nothing is ever read from Claude's own credential store.** The wizard tells
  the operator to run `claude setup-token` signed in as that account.
- `direct: { profileId }` with no token *adopts* a profile the operator already
  stored (for example with `paste-token`). It is ordered, never re-written.

`multi-clawd setup`, `update` and `direct sync` store missing profiles:

- **Ref source → `openclaw secrets apply`** with a plan targeting
  `auth-profiles.token.token` (`profiles.anthropic:<id>.token`). OpenClaw
  stores a `tokenRef` and resolves it at runtime, so **the secret is never
  copied** out of the secret manager. The plan sets `scrubEnv: false` and
  `scrubAuthProfilesForProviderTargets: false`: the default scrub pass would
  clear plaintext from *other* `anthropic` profiles the operator owns. It is
  dry-run first, with `--allow-exec` only for exec refs, which is what lets
  OpenClaw prove the ref resolves.
- **File source → `openclaw models auth paste-token`**, with the token piped on
  stdin (never argv, never printed). OpenClaw validates the setup-token shape
  itself. The CLI also records the profile in config `auth.profiles`, and puts
  it first in config `auth.order.anthropic` when one exists. The plugin's stored
  order supersedes that at runtime, and the command output says so.
- Existing profiles are left alone unless `--resync` is given, so re-running
  `update` does not churn the store or the config.

The profile id is stable (`anthropic:<account id>`, overridable). Re-runs
rewrite one profile per account instead of accumulating copies.

### Surfaces

- `explain` gains a DIRECT ROUTE block: each account's profile, whether it is
  actually stored, any cooldown or disable (`models status --json`
  `unusableProfiles`), and the effective order with unmanaged ids marked.
  `anthropic/*` chain rungs read as pooled once two accounts serve them.
- `chain` stops flagging `anthropic/*` rungs as off-pool when the direct route
  pools at least two accounts. `claude-cli/*` stays flagged.
- `doctor` checks each opted-in account: credential source, profile stored,
  order in health order, cooldowns. `--probe` adds one live call per managed
  profile (`models status --probe --probe-profile`).

### Compatibility

No `direct` key on any account means no timer, no CLI calls, no reads of the
auth store, and unchanged `explain`/`chain`/`doctor` output. The CLI backends
and the pool backend are untouched by this feature. `directRoute.manageOrder:
false` keeps the credential sync but leaves the order to the operator.

### What was not measured

A host with an installed gateway service refuses auth writes to any other
state directory, so the write paths (`paste-token`, `secrets apply`,
`order set`) could not be exercised against a scratch store without touching
the live one. They are covered by unit tests against a scripted `openclaw`
and by the dist reading above. The first live run of each is the rollout
verification step, not an assumption.

## Config (user-facing)

```jsonc
{
  "plugins": {
    // if plugins.allow is set, add "multi-clawd" to it
    "entries": {
      "multi-clawd": {
        "enabled": true,
        "config": {
          "accounts": [
            { "id": "claw1", "label": "Main Claude", "native": true },
            {
              "id": "claw2",
              "label": "Second Max",
              "configDir": "~/.claw2",
              "oauthTokenFile": "~/.claw2/oauth-token"
            }
          ],
          // optional: pooled backend with proactive near-limit rotation
          "pool": { "id": "clawd", "accounts": ["claw1", "claw2"] }
        }
      }
    }
  },
  "agents": {
    "defaults": {
      // allow the model for agents (separate from the failover chain)
      "models": { "claw2/claude-fable-5": {} }
    }
  }
}
```

Then reference `claw2/claude-fable-5` in the fallback chain.

## Security

- Tokens are **never** committed. `.gitignore` blocks `*.token`, `*.oauth`,
  `.claude-*/`, `secrets/`, `accounts/`.
- Prefer `oauthTokenRef` (1Password / secret manager) over a plaintext file.
  When a file is used it must be `0600`.
- `prepareExecution` reads the token at launch and passes it only via the child
  process env — it is not logged.

## Testing

1. **Unit / load** — `npm run build`; install locally
   (`openclaw plugins install <path>` or link); `openclaw plugins list` shows
   `multi-clawd` active.
2. **Backend resolves + harness** — one-shot:
   `openclaw agent --agent <agent-id> --model claw2/claude-fable-5 --message "confirm + list mcp__openclaw__* tools"`.
   Expect a reply AND visible OpenClaw MCP tools (proves `bundleMcp`).
3. **Live failover** — add `claw2/claude-fable-5` as the first fallback
   after the primary; restart; exhaust the main account's Fable pool; confirm
   the reply is served by the second account's backend on **Fable**, not by a tier drop to
   Opus (gateway log: `next=claw2/claude-fable-5`, no model-tier drop).

## Roadmap

- v0.1 — single extra account, verified end-to-end.
- v0.2 — N accounts, round-robin/priority ordering, per-account cooldown surfacing.
- v0.3 — `oauthTokenRef` secret-manager resolvers (1Password), setup helper
  (`claude setup-token` capture into an isolated dir).
- v1.0 — npm + ClawHub parity release (publishes as a ClawHub PLUGIN, not
  a skill). Trigger: after release validation closes out. Release gates:
  - `npm pack --dry-run` contents check: `scripts/doctor.mjs` and
    `scripts/eviction-watchdog.mjs` must ship in the tarball (files list
    fixed 16 Jul 2026; verify anyway before the tag).
  - `clawhub package publish --dry-run` clean before the tag.
  - npm ↔ ClawHub same-day parity: whoever triggers the manual npm publish,
    the ClawHub publish lands the same day.
  - Rollout docs must state the upgrade sequence pull → npm install →
    npm run build → doctor (prepare hook not trusted on the pull path).
