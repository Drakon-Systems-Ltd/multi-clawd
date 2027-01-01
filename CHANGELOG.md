# Changelog

All notable changes to multi-clawd are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/); the project adopts semantic
versioning from v1.0.

## [Unreleased]

## [2.7.6] - 2027-01-01

Patch on 2.7.5: two account failover fixes (#221, #222).

### Fixed
- **Refused subscription access is recorded as a credential failure (#221).** When
  the Claude CLI refuses a turn because the account's Claude subscription cannot
  be used (access disabled by the organization, no seat, or an ended or past-due
  plan), the account is now marked `credential_failed`, and later pooled launches
  choose another account. Before this, nothing was recorded and the account kept
  being chosen. Both the current CLI wording and the one before 2.1.352 are
  recognised.
- **"You've hit your 5-hour limit" and "You've hit your weekly limit" are
  recognised as limits (#222).** Only the "reached your ... limit" wording was
  read from the text, so a refusal with the newer wording and without the CLI's
  typed limit marker was not recorded as a limit, and the account could be
  chosen again. A 5-hour (or session) refusal now takes its reset time only from
  the 5-hour window, so it no longer parks the account until the weekly reset.

## [2.7.5] - 2026-12-22

Patch on 2.7.4: adds the limits and aliases for Claude Opus 5.6 and Sonnet 5.6.

### Added
- **Claude Opus 5.6 and Sonnet 5.6 are known models (#260).** `claude-opus-5-6` and
  `claude-sonnet-5-6` (released 21 Dec 2026) now advertise their real 1M context
  window, 128k output and 2576 px image limit. The pool did not list them
  itself; before this, a 5.6 id that was requested or configured explicitly got
  the 200k default. The `opus-5.6` and `sonnet-5.6` aliases resolve to them.
  Both also join the built-in fallback list, so the pool lists them when
  OpenClaw's bundled model catalog is unavailable or has no valid ids. A usable
  bundled catalog still takes precedence and gains nothing from this list.

### Documentation
- The install docs clarify the OpenClaw Node preflight (#258).

## [2.7.4] - 2026-12-06

Patch on 2.7.3: `update` no longer retries from npm on its own, account
config backups stay distinct, and unsettled session-affinity reads report
their outcome.

### Changed
- **`update` no longer falls back to npm automatically (#216, #243).** v2.7.3
  retried from npm when ClawHub's output looked like an availability failure
  (version not found, HTTP 5xx, DNS or connection errors). `update` now makes
  one ClawHub install attempt with stdin, stdout and stderr on the terminal,
  so OpenClaw's interactive install prompts work. A failed install exits
  nonzero before npm and before any gateway restart, and prints the manual
  `npm:` retry for the exact version. An interrupted install never tries npm
  or restarts the gateway, but may end before that command is printed. This
  replaces three merged-but-unreleased changes to the old fallback (#196,
  #202/#203, #206/#207), which never shipped.
- **Unsettled session-affinity reads now report their outcome (#190).** If a
  bounded pin read does not settle, the shim writes one anonymous stderr note.
  Settled reads stay silent; the note names no session, account or path.

### Fixed
- **`multi-clawd account enable|disable` could fail when two changes shared a
  timestamp (#197).** The config backup was named from the wall-clock
  millisecond alone and created exclusively, so a second change in the same
  millisecond stopped with `EEXIST` before writing. A backup whose timestamp
  name is taken now gets the next free `-<n>` suffix. Creation is still
  exclusive, an existing backup is never overwritten, and any other backup
  failure still stops the change before the config is touched.

### Documentation
- The manual npm retry in README, SETUP-AGENT.md and PUBLISHING.md names the
  `npm:` source explicitly, matching what `update` prints.
- Source installs use `npm ci` (SETUP-AGENT: `npm ci --include=dev`); the
  README explains the npm 10 lockfile rewrite and records verified macOS
  source builds (#194, #210).
- Weekly usage output is explained when the 5-hour window is absent (#204/#205).
- The README compares Hermes Agent and OpenClaw pool capabilities (#211/#212).
- The roadmap and design note clarify that optional shimmed session affinity
  shipped in v2.4, and state the shim-lock limit (#191/#192).

CI-only changes (SDK compatibility lanes, macOS source-install smoke test,
approval-policy check: #200/#201, #209, #213/#214, #217, #218) do not change
the published package.

## [2.7.3] - 2026-11-15

Patch on 2.7.2: improve session-affinity pin handling under concurrent turns
and update a development-tree dependency for a security advisory.

### Fixed
- **A session pin could be silently dropped under concurrent turns.** With
  `sessionAffinity` on, a shim that waited the full 1 s for the pin store's
  lock gave up without writing and exited normally, so the session's next turn
  was routed by the pool pick, or by an older pin, instead of the account that
  had just served it. Such a writer now parks its pin in a
  `pool-<id>.sessions.json.pending-*` file: readers combine parked pins with
  the store (the pin served latest wins) and the next writer to take the lock
  folds them in and removes them. A read opens every parked file of its own
  session and no other session's, so no number of parked sessions hides a pin.
  Parked files stay bounded while a live holder keeps the lock: a session
  normally keeps one, holding its latest pin; files past the TTL are removed;
  and the limits are 32 per session and 1032 in total, with the exceptions
  detailed below. The store also takes the same lock as shim state, so a live
  holder's lock is no longer removed by age and a dead holder's is recovered
  at once. The wait stays bounded at 1 s.
  (#178)
- **A read could miss a session's pin while newer pins for it were being
  parked.** A parked pin replaces the session's older parked file. A read that
  listed the older file and found it gone listed again, at most four times; if
  each new listing was replaced in turn, the read returned an older stored pin
  or none, although a valid pin was on disk throughout. A read now returns a
  pin at least as recent as the session's latest valid pin when the read
  began, whatever another process holds or however long it stops, for every
  read during which fewer than 32 pins of its session are parked (see the
  limits below). The read never waits. How:
  - A parker removes a parked file, for any reason (superseded, past the TTL,
    during trimming past 1000 files), only under a short lock for that file's
    session (`pool-<id>.sessions.json.parked-<session key>.lock`), tried once without
    waiting. When the lock is busy the file stays for the next parker.
  - A read that finds a listed file gone, with nothing it read at least as
    recent, announces itself with a marker
    (`pool-<id>.sessions.json.parked-<session key>.reader-<pid>-<random>.lock`)
    and lists again. A parker holding the session's lock removes nothing of
    that session while a live reader's marker is there. Only the one parker
    that already held the lock when the marker appeared can still remove
    files, from one listing, oldest first; three more listings always include
    one that settles the read under these removal rules. The marker goes when
    the read returns; one left by a reader that died is removed by the next
    parker. A read that loses no file writes nothing and takes no lock, as
    before.
  - A read counts a pin served after its caller's clock reading: up to 60 s
    ahead of that reading or of the clock when the read lists its files,
    whichever is later (exactly 60 000 ms ahead counts, 60 001 ms does not).
    Before, a read treated any pin ahead of its own reading as no pin, which
    discarded the pin a concurrent turn had just parked.

  Limits, stated plainly. Parked files are bounded whatever another process
  holds and however long it is stopped: one session has at most 32
  (`MAX_SESSION_PARKED`), and there are at most 1032 in all
  (`MAX_PARKED_FILES`: the store's 1000-session bound plus one session's
  worth). A writer counts the files before it parks. What gives way at a
  bound:
  - While a session is being read or trimmed its superseded files are not
    removed, so it can hold more than one, and the total can pass 1000 by
    such files. A reader that stopped keeps its marker, and that protection
    lasts until the session has 32 files. The next write of that session then
    removes the superseded ones under the session's lock, marker or not,
    keeps the file with the latest pin, and parks its own. So the read
    guarantee above holds for every read during which fewer than 32 pins of
    its session are parked; a read raced by 32 or more may end with the
    latest pin it saw.
  - If that session's lock is itself held by a process that does not let go,
    nothing of the session can be removed, and the write is refused: no file
    is written, the session's latest parked pin stays readable, and the shim
    says so on stderr (`[multi-clawd shim] session pin not recorded: ...`,
    naming no session, account or path). The turn is not affected. The
    session's next turn is routed by the pin that is still parked.
  - If the total is at 1032 after the usual trim (several sessions' surplus
    is behind locks or markers that are not released), the write is refused
    in the same way. A reader's protection never gives way for the total, and
    no session loses its only parked pin to another session's surplus.
  - The count and the write are two steps, because a park below the bound
    takes no lock. A turn stopped between them still writes its one file when
    it resumes, so each bound can be passed by one file for each turn stopped
    at exactly that point. The surplus stays without growing until that
    session's lock is free; the next park then trims it.

  Parked pins reach the store only when a writer takes the store lock: while
  a process keeps that lock, nothing is folded, and the bounds above are what
  limits the files. No live holder's lock is removed, by age or otherwise;
  parkers remove files only under their session's lock; a store-lock holder
  removes only files folded into a committed store; no writer overwrites
  another's file. A pin that passes the TTL, falls outside the 1000 most
  recently served sessions, or is more than 60 s ahead of the clock of the
  writer that rewrites the store ends there, as before; a read running across
  that moment may return without it. A read ends after four listings with the
  latest pin it saw only if the state directory refuses the marker file,
  parked files are deleted by something other than multi-clawd, or its
  session reaches the 32-file bound while it runs. Nothing is signalled or
  killed, and nothing waits longer than before. (#183, #186)
- **A session pin served earlier could replace one served later.** A writer
  delayed past a newer write for the same session overwrote the newer pin with
  its own. The pin served latest now wins whichever writer arrives last. (#178)
- **A session whose id is a name every object inherits lost its pin.** With
  `sessionAffinity` on, a session id such as `constructor`, `toString`,
  `hasOwnProperty` or `valueOf` (all accepted as `--session-id` and `--resume`
  values) was looked up in a plain object, where it found an inherited
  function instead of "no pin". A successful turn then stored nothing and
  returned normally, and a read returned that function instead of a pin or
  nothing. v2.7.2 stored and read these ids; the fault came in with the
  ordering fix above and was never released. Pin dictionaries now have no
  prototype and every lookup is an own-property check: the write, the fold of
  parked pins, the read, and the trim of parked files. Session ids that are
  UUIDs, which is what Claude Code issues, were never affected. (#186)

### Repository
- Updated the development-tree-only `@hono/node-server` lockfile record from
  2.1.5 to 2.1.6 for GHSA-jpvv-r467-5p4w / CVE-2026-126210, and raised the
  committed-lockfile guard floor. `package.json` and runtime dependencies are
  unchanged; this does not establish exposure in an installed plugin. (#182)

## [2.7.2] - 2026-11-13

### Changed
- Added a bounded-hold design note (#170); it recommends against a
  plugin-side wait and ships no runtime behavior change.
- Clarified CLI help and README wording (#172): `doctor --probe` spends one
  live turn per account plus one for the pool, while `--raw` reveals unmasked
  login emails and session ids that should not be pasted into issues.
- Documented the OpenClaw 2026.11.2 isolated agent-turn automation
  account-binding caveat (#173); no plugin-only workaround is established.

### Repository
- Raised the development-tree-only `hono` lockfile floor to 4.13.16 for an
  advisory patch (#176). The runtime dependency set is unchanged; this does
  not establish exposure in an installed plugin.

## [2.7.1] - 2026-11-11

### Fixed
- **A shim paused past the 5 s state-lock lease could erase another shim's
  writes.** The lock was reclaimed by age even while its holder was still
  running; the paused holder then resumed and published the snapshot it had
  read before the pause over whatever its replacement wrote, silently losing
  health observations or history events. A lock whose holder is alive is now
  never reclaimed, however old: a waiter times out and fails open as before
  (health deltas are published for the next holder to fold; a history event
  is parked for a later writer). A dead holder's lock is still recovered at
  once, and an empty or malformed lock still after the lease. (#151)
- **A reused pid could pin a dead shim's state lock.** The live-holder rule
  above trusted the pid alone, so a lock left by a crashed shim whose pid was
  later reused by an unrelated process stayed held until that process exited.
  On Linux a lock now also records its holder's start time (`/proc/<pid>/stat`
  field 22); a live pid whose start time differs from the recorded one is
  treated as dead and its lock is recovered at once. A matching start time is
  never reclaimed by age, and when procfs is unavailable or unreadable, or the
  lock predates this change, a live pid keeps its lock as before. An exited
  but unreaped zombie is recovered too, despite `kill(pid, 0)` succeeding. (#151)

## [2.7.0] - 2026-11-11

### Added
- **Manual `/compact` on single-account backends (#159).** A `claw<N>/*`
  backend on the verified launch now declares OpenClaw's public
  `manualCompaction` contract, a port of the bundled `claude-cli` backend's:
  the same `/compact [instructions]` prompt, passed as an argument, accepted
  only when the output carries a `compact_boundary` system event or
  `compact_result: "success"`. OpenClaw runs the request as `claude` itself on
  that account's login; the shim is not involved, so multi-clawd records no
  served launch and writes none of its own state. From OpenClaw 2026.11.2 the
  request no longer carries the `--permission-mode bypassPermissions` that
  full exec mode adds, as on the bundled backend. Covered by a fixture
  `claude` driven by the host's launch rules; a live `/compact` against a
  running gateway has not been exercised.

### Known limitations
- **Manual `/compact` stays refused on the pooled backend (#159).** `clawd/*`
  still answers `CLI backend "clawd" owns compaction but does not support
  manual compaction.` OpenClaw runs a manual compaction outside the plugin's
  launch path and without naming the session, so the pool cannot make sure it
  lands on the account holding the newest copy of the conversation; after a
  rotation it could compact an older copy and replace the newer turns. The
  refusal starts nothing and changes nothing. Automatic compaction inside a
  turn is unaffected. A legacy-launch single-account backend is refused as
  well. See README, "Manual `/compact` compatibility".

### Fixed
- **Account history could silently lose an event when two launches wrote at
  once.** A shim that could not take the `history.jsonl` lock within its
  150 ms wait returned without recording, so `explain --history` and the
  `spread` strategy's served-launch count could be one short while every
  process exited 0. Such a writer now parks its event in a `0600`
  `history.jsonl.pending-*` file, and a later writer that takes the lock folds
  parked events into the journal (up to 100 files per write, oldest first)
  and removes the files it folded. The journal replace carries a receipt of
  the files it folded, so a writer that stops before removing them, at any
  point, does not cause an event to be counted twice or brought back after
  the cap has trimmed it. Readers include parked events, with one exception:
  if the journal is replaced during all three of a reader's attempts, it returns
  the last journal alone, which can omit events that are still parked.
  Readers order what they return by event timestamp and stay inside the
  journal's 500-event / 64 KiB bound however many are parked. A journal that
  cannot be read is never replaced,
  and a pending file that cannot be read is not folded; a pending file is
  removed only by a writer that took the lock and found it still its own
  after its write, and only once a committed write names the file as folded:
  the writer that first named it had read it, and a later writer removes such
  a leftover without reading it again. A writer that finds its lock was taken
  over before its write parks its event instead; after its write, it leaves
  removals to a later writer. Live holders are never reclaimed by age (#151);
  the ownership check still protects a holder whose lock is replaced for
  another reason, but cannot make the check-and-write atomic. Pending files
  are not bounded on their own: they accumulate until a writer takes the lock.
  History still never fails a launch; the wait for the lock is still at most
  150 ms, and the file work after it is synchronous. (#145)
- History validation no longer coerces values. An event whose `kind` or
  `reason` is not exactly one of the allowed strings is rejected, and the
  timestamp is stored in canonical ISO form, so a value that merely prints
  as an allowed one, or a date string carrying free text, cannot reach
  `history.jsonl`. (#145)
- **Side questions on the pool kept Claude Code's native tools.** The pool
  declares `sideQuestionToolMode: "disabled"`, which core trusts (no empty
  tool cap is injected for side questions), but its argv resolver ignored the
  execution mode, so `/btw` and setup probes ran with native Bash/Edit/Write
  selectable — under `bypassPermissions` when `tools.exec.mode` is `full`.
  `resolveExecutionArgs` now ports the bundled side-question projection:
  session/resume/fork/effort/tool/MCP-config flags are dropped and
  `--safe-mode --tools "" --disallowedTools mcp__* --strict-mcp-config
  --no-session-persistence --max-turns 1 --permission-mode default` is
  appended, in the bundled order (host-owned denial, side-question
  projection, exact cap). Non-side-question runs are unchanged. Verified
  against the 2026.8.1 and 2026.11.1 sources and through the shim on a
  fixture; not observed live. Published v2.6.6 did not include this
  projection. (#142)

- The history bound now keeps the newest events of the merged history. Readers
  and writers apply the 500-event / 64 KiB bound to journal, parked and new
  events merged in event-time order (ties keep journal, then park order,
  then the new event), not to the journal followed by parked events. A
  backlog of older parked events could otherwise hide a just-recorded launch
  from `explain --history` and the `spread` count, and draining it could
  permanently trim newer launches in favour of older parked ones. The
  journal file is now kept in event order. (#145)

### Repository
- **Dev-tree dependency floors only.** The development install resolves
  undici 8.12.2, `@modelcontextprotocol/sdk` 1.32.0 and fast-uri 3.1.9.
  The published package still has no `dependencies` and does not install
  those copies, so this is not a consumer-runtime CVE fix. minimatch stays
  10.2.6. #157 stays open. (#158)

## [2.6.6] - 2026-11-10

### Fixed
- **Fable 5.2 listed with source-derived limits.** `claude-fable-5-2` (released 9 Nov 2026) was not in the known-model table, so the pool exposed it with the conservative unknown-id default (200k context, 64k output) and OpenClaw compacted far too early. The known-spec table now carries 1,000,000 context and 128,000 output for that id. Those values are the table entries in source; they are not fixture-proven (the committed manifests do not contain this id) and were not checked by a live model call.
- **OpenClaw >= 2026.10.10 (incl. 2026.11.1): shell commands on the pool
  bypassed OpenClaw's exec approval policy.** The bundled `claude-cli` backend
  declares `hostOwnedTools: ["exec", "process"]`, so core routes a normal
  chat turn's shell commands through OpenClaw's own `exec` tool (approvals,
  allowlist) and the bundled argv resolver adds `Bash` to `--disallowedTools`.
  The pool declared no such set, so the same turn on `clawd/*` or `claw<N>/*`
  kept Claude Code's native `Bash` under the permission mode alone — a silent
  policy divergence from the bundled backend it mirrors. The pool now declares
  the same set and its `resolveExecutionArgs` ports the bundled step
  byte-for-byte: when the gateway marks `exec` host-owned for the run, every
  operator denial is kept in order and `Bash` is appended once; nothing else
  in the argv moves. Exact-cap runs and side questions without the field,
  and 2026.8.x gateways (which never pass it), are unchanged. A side
  question carrying host-owned `exec` also gains the native `Bash` denial;
  the separate tool-free side-question projection is tracked in #142. Verified
  against the 2026.10.10 and 2026.11.1 sources; not observed live. (#136)
- **OpenClaw >= 2026.9 (incl. 2026.10.10 and 2026.11.1): the bundled Claude
  catalog mirror silently used the static list.** Those releases removed
  `dist/extensions/anthropic/cli-catalog.js`, the module the mirror imported,
  so `loadBundledCatalogIds()` returned null and the catalog rows, the
  "models" output and the new-model courtesy notice all ran on the built-in
  fallback, which lacked `claude-haiku-5-5`. The mirror now reads the bundled
  Anthropic extension manifest (`openclaw.plugin.json`, `modelCatalog`: the
  `claude-cli` list when non-empty, else the `anthropic` list) when the legacy
  builder is absent, and still prefers the builder where it ships (OpenClaw
  2026.8.x), so earlier hosts are unchanged. Nothing new is executed: the
  manifest is JSON, the Claude CLI is never spawned and no credential is
  read. The built-in fallback gains `claude-haiku-5-5` and `claude-mythos-5`
  (and the `haiku-5.5` alias) so it covers every id the bundled manifests
  declare; a test holds that superset against the 2026.8.1, 2026.10.10 and
  2026.11.1 manifests. (#134)
- **A Claude child that stops reading stdin no longer kills the shim.**
  Forwarding the prompt into a CLI that had already closed its read end (a
  refusal, a failed `--resume`, a startup crash) raised `EPIPE` as an
  unhandled `error` event, so the shim exited before `onChildClose` could hop
  an armed turn to a sibling or hand the child's exit code downstream. Every
  spawned child, the first launch and a retry, now has a stdin `error`
  listener. `EPIPE`, `ERR_STREAM_DESTROYED` and `ERR_STREAM_WRITE_AFTER_END`
  are ordinary lifecycle and are not fatal; any other stdin error is written
  to stderr once and is still not fatal. Writes and ends into the current
  child's stdin skip a sink that is already destroyed or ended, so an armed
  retry can still replay the saved prompt. The unarmed path still pipes
  stdin; the listener makes a broken child pipe end the pump rather than the
  shim. The child's own close still owns the exit code. No routing,
  selection, history or lock change. Covered by a synthetic child that closes
  stdin before the prompt; not a live provider run, and not an exhaustive
  error-code matrix. (#147)

## [2.6.5] - 2026-11-07

### Added
- A billing refusal is now an account-level cooldown with the same in-turn hop
  a model limit gets (#126). When the Claude CLI reports its typed
  `billing_error` kind (the API's "credit balance is too low" refusal; public
  CLI builds 2.1.316–2.1.318), the shim records a `billing` record against
  that account only, retries the turn once on a healthy sibling at the child's
  natural close exactly as it does for a limit — never killing the running
  process, never forwarding a partial turn — and the pool skips the account
  for fifteen minutes (`billing_refused`: never chosen; as a last resort it
  ranks behind an exhausted member and ahead of a dead login). The cooldown
  expires on its own or ends early on a successful turn — a real non-error
  result, not merely a clean exit, so a refusal the CLI exits 0 on keeps the
  cooldown. `explain` says "BILLING REFUSED" with the CLI's reason, a
  `billing:<pool>:<account>` alert is re-derived from the live verdict on
  every heartbeat (it ends with the cooldown or on recovery even when no
  pooled launch happens in between), and `explain --history` records the
  retry with reason `billing`. Only the typed kind is matched: the same wording
  without it, a 402, and every other error are forwarded unchanged, as
  before. Measured and deliberately left alone: `account_on_hold` (emitted
  only behind a remote feature flag), a past-due subscription (reported under
  `oauth_org_not_allowed`, which the CLI shares with an organisation that
  disabled OAuth) and `model_requires_usage_credits` (model-scoped, a limit).

## [2.6.4] - 2026-11-04

### Fixed
- Every CLI command now rejects a flag its `--help` does not list, the way
  `explain` already did (#121). One shared check in the CLI runs before
  anything is dispatched: it prints one line naming the flag plus the
  command's usage line, exits 1, and does nothing else — no config read, no
  sibling script spawned. `setup --dryrun` (a typo for `--dry-run`) used to
  run the wizard in write mode and rewrite `openclaw.json` with a backup
  beside it; `chain --json`, `usage --bogus` and `doctor --bogus` used to run
  normally and exit 0. Only exact spellings pass (`--dry-run=yes` is
  unknown), a flag's value such as `--since 24h` is not treated as a flag,
  and `hermes` keeps handling its own flags. `doctor --help` now lists
  `--preflight`, which the health check already accepted.
- The unknown-flag check treats positional ids as operands, not flags (#109).
  `account <enable|disable> <id>` and `login [<id>]` accept any non-empty id,
  so an id such as `-1` reaches the command exactly as it did before #121; for
  `login`, a leading-hyphen argument is rejected as an unknown flag only when
  it matches no configured account id (`login --bogus` stays rejected). The
  version aliases `--version`, `-v` and `-V` are checked as the `version`
  command, so `--version --bogus` is rejected like the other commands.
- `login <unknown-id>` now names the id it could not find, with the config
  path read (`login: no account named '<id>' in <config path>`), before the
  existing list of configured accounts, and adds a `did you mean '<id>'?` hint
  for a case or punctuation near-miss such as `claw-2` for `claw2` (#122).
  The exit code and the bare `login` output are unchanged, and no
  authentication behaviour changes.

### Repository
- Added the 2026-11-04 class-radar research report under
  `reports/multi-clawd-class-radar/` (#127). Repository-only: it is not part
  of the published package and changes no runtime behaviour.

## [2.6.3] - 2026-11-03

### Fixed
- The CLI (`explain`, `chain`, `usage`, `direct`, `account`, `login`,
  `hermes`), `setup`, `doctor`, the eviction watchdog and the gateway plugin
  now honour OpenClaw's `OPENCLAW_CONFIG_PATH`, `OPENCLAW_STATE_DIR` and
  `OPENCLAW_HOME` instead of always using `~/.openclaw/openclaw.json` and
  `~/.openclaw/state/multi-clawd` (#116). One resolver selects the instance
  for every path (config, plugin state, agent session stores, plugin install
  dirs), so a relocated or second OpenClaw instance is read, diagnosed and —
  for `setup` and `account enable|disable` — written in place of the default
  one, never alongside it. A missing config names the path read and the
  variable that chose it; `doctor` reports the config path (and variable) at
  the top of its report; `setup` writes the watchdog launcher into the
  instance's state dir and pins the instance variables into the scheduler
  unit, and the launcher itself resolves the install under the instance's
  state dir. An existing unit that runs another instance's launcher, or the
  right launcher without this instance's variables, is no longer reported as
  healthy: `setup` offers to rewrite it for this instance and `update`'s
  self-heal does so automatically, keeping the previous unit as a `.bak-…`
  copy; a unit that only needs a new path is still repointed in place. Unit
  rendering refuses a path or value containing a line break and XML-escapes
  the launchd program arguments. Nothing changes when none of the variables
  is set. README gains a "Config and state location" section.
- `doctor` now stops up front, exits 1 and prints the same one-line config
  diagnostic as every other command when `openclaw.json` is missing,
  unreadable or malformed (#117). It used to swallow the read error and
  evaluate every check against an empty config, printing green lines derived
  from a file it never read. File content is never echoed; a valid config
  still runs the full checks.

## [2.6.2] - 2026-11-01

### Fixed
- `doctor` no longer prints raw `systemctl` stderr in the watchdog section, and a failed scheduler query (for example no user session bus) is reported as "watchdog state unknown" instead of "no watchdog found". A confirmed-absent watchdog still warns, and an existing unit file still counts as found (#107).

## [2.6.1] - 2026-10-31

### Fixed
- An unknown top-level command (`multi-clawd bogus`) now says so on stderr
  (`multi-clawd: unknown command 'bogus'`, with a pointer to `--help`) before
  the usage list, and exits 1 (#105). Top-level `-h` behaves like `--help`:
  usage on stdout, exit 0. `-V` is accepted as an alias of `-v`/`--version`.
- A missing, unreadable or malformed OpenClaw config now produces one shared
  diagnostic from `usage`, `chain`, `explain`, `direct`, `account`, `login`
  and `hermes sync|doctor` (#106): the resolved path (no literal `~`), what is
  wrong, and the next step — `multi-clawd setup`, or install OpenClaw first
  when `~/.openclaw` does not exist — on stderr with exit 1. `account` no
  longer surfaces a raw `ENOENT`. Missing, permission-denied and malformed
  JSON are told apart; malformed JSON never echoes file content. Diagnosing
  reads only: nothing creates or repairs the file. A directory, symlink loop
  or file-as-parent at the path is named as "not a regular file" with the
  cause, from `hermes` too (its size-capped reader used to answer "unavailable
  or too large" first). `hermes --config <path>` points at the flag or the
  named path instead of `setup`, which writes only the default path.

## [2.6.0] - 2026-10-30

### Fixed
- `<command> --help` / `-h` now prints that command's usage and exits 0 for
  `setup`, `login`, `account`, `explain`, `chain`, `direct`, `usage`, `update`,
  `doctor` and `version` (#104). Previously `setup --help` entered the wizard,
  `doctor --help` ran the health check and `usage|chain|direct|login --help`
  read the OpenClaw config. Help is handled before dispatch: no config reads,
  writes, prompts or provider calls. `hermes` keeps its own help.

### Added
- `explain` shows a display-only weekly pace estimate per account (#94): the
  share of the week gone, ahead or behind pace, and whether the weekly window
  is projected to run out before it resets. It is a rough linear estimate from
  figures `explain` already reads, hidden until a tenth of the week has passed
  and whenever the sample is invalid. `explain --json` carries the same fields
  (`weeklyPace`). Nothing in account selection reads it.

## [2.5.1] - 2026-10-28

### Changed
- When no healthy pool account is left but some are near their limit, the
  launch goes to the near-limit account with the most headroom instead of the
  first one in pool order. Each health verdict now carries the highest fresh
  in-window utilization (the newer of the stream and usage-poll records per
  window); among near-limit accounts the lowest figure wins, equal figures
  keep pool order, an account with a figure outranks one without, and two
  without keep pool order. Healthy and `no_data` ordering, exhausted and
  credential-failed handling, session affinity and every strategy's own rule
  are unchanged; the direct Anthropic route orders near-limit profiles the
  same way; `explain` says "all near limit, picked X at N%". (#93)

## [2.5.0] - 2026-10-28

First published release since 2.4.0: 2.4.1 was prepared but never published,
so its entries below also ship in 2.5.0.

### Fixed
- A model limit the shim cannot retry (no healthy sibling, the in-turn retry
  window has closed, the launch was never retry-eligible, or the sibling it
  retried onto refused too) now reaches the host as a rate limit: the
  terminal error result keeps the CLI's own wording and gains
  ` (rate limit: 429)`, which OpenClaw's stock failover patterns recognise,
  so the turn moves to the next model in the chain instead of ending.
  Only that one record changes; successful results (including ones quoting
  limit text), assistant output and every other error are forwarded
  byte-for-byte. (#97)

### Added
- Optional `pool.strategy: "spread"` starts each new session on the healthy
  account with the fewest served launches in a bounded recent window
  (`spreadWindowMs`, default one hour), least recently served first on a tie,
  pool order on a full tie. Sessions stay on the account that first served
  them (spread implies `sessionAffinity`); near-limit, exhausted and
  credential-failed accounts are never chosen; `ordered` remains the default
  and is byte-for-byte unchanged. `explain`, `usage` and `doctor` show the
  strategy, the next placement and its reason; the direct route orders
  profiles by the same counts. (#92)
- Plugin updates and raw install guidance now use ClawHub first, with npm as a
  fallback only when ClawHub is unavailable; security, integrity, and policy failures stop. The chosen version is pinned on both sources. Doctor reports OpenClaw's tracked install source. (#85)
- `multi-clawd explain --history [--since 7d]` reports bounded per-account
  served launches, in-turn retries, rotations, and last served times. The shim
  writes a private, size-capped `history.jsonl` beside health state. (#70)
- Concurrent shims use short, stale-recovering advisory locks for per-account
  health-state writes and in-turn retry decisions. Retry choices re-read
  sibling health after earlier decisions. These locks are best effort and add
  no request pacing; lock timeouts fail open so turns continue, and rare
  contention can still lose an observation. (#69)
- Stale takeover holds the observed lock file open through validation and
  removal; the final identity check and removal are not atomic. (#69)

## [2.4.1] - 2026-10-22 (not published; shipped in 2.5.0)

### Fixed
- The shim tells a transient provider error (529 overload, 5xx, throttle 429
  that is not a spent window) apart from a reactive model limit and gives it the
  same single in-turn hop to an idle sibling, without recording a rejected
  window for the account that met it and without hopping onto a sibling the
  pool believes is spent. The hold window extends through the CLI's own
  announced retry sleeps, bounded by `MULTI_CLAWD_HOLD_RETRY_MAX_MS`. Record
  shapes are grounded in the Claude CLI's stream-json writer (2.1.306 strings),
  assembled in fixtures, not live-captured. (#68)
- The CLI's typed `api_error: "usage_limit_reached"` marker and typed
  `error: "authentication_failed"` kind are recognised as a spent window and a
  dead login respectively, whatever the wording; a limit or auth failure seen
  on any record of a turn keeps the rest of that turn off the transient path,
  so the bare 429 result that follows a typed notice is never hopped as a
  throttle. The limit, auth and transient parsers share one error-record
  definition and one set of text fields; a record recognised as a limit or
  auth failure is never also classified as transient. A declined hop now
  releases the causing record in arrival order
  instead of stranding it. (#68 review)

## [2.4.0] - 2026-10-20

### Added
- Accounts can be benched with `accounts[].disabled: true` and restored with
  `multi-clawd account disable <id>` / `enable <id>`. The CLI preserves unrelated
  config text and writes a timestamped backup before each change. (#57)
- Optional `pool.sessionAffinity` keeps a healthy Claude CLI session on the
  account that last served it. Pins expire, are size bounded, and update after
  successful in-turn retries; `sessionAffinityTtlMs` sets their lifetime. (#56)

## [2.3.0] - 2026-10-20

### Added
- Optional `pool.strategy: "reset-aware"` selects the healthy account whose
  live seven-day quota window resets soonest across CLI and direct routes;
  `ordered` remains the default. Explain shows the strategy and pick reason. (#54)

## [2.2.0] - 2026-10-19

### Added
- Pool `weeklyUtilizationThreshold` lets day/week/month-scale quota windows rotate at a
  separate fraction. It defaults to `utilizationThreshold`; paid overage still
  uses the general threshold when `rotateOnOverage` is enabled. (#55)

### Fixed
- **Documented and pinned the availability window after a login is lost.**
  When an account's stored login goes missing or unreadable, its cached
  verdict keeps it (and a pool it alone keeps signed in) available until the
  30s window from its last assessment ends. The first check after that starts
  a background re-check, and the account stays available only while it is
  pending. A token-backed login is refused at access-token expiry minus 60s
  (equality refuses), even inside the first window; a proof-only login,
  whose stored token can already be expired, is refused at the earlier of
  assessment + two windows or the 24h proof. A recorded CLI failure still
  removes it at once. Tests and docs only; no behaviour change. (#52)

### Documentation
- **`PUBLISHING.md` now matches the release workflows.** It covers the
  committed lockfile (`npm ci` for local checks), landing the version bump
  through a pull request before tagging, re-running the ClawHub workflow with
  an explicit `version`, and what counts as evidence: the ClawHub
  "Published" line is the workflow's own message, not a registry read, and a
  failed `npm view` is inconclusive, not "missing". A CI-collected test keeps
  the runbook in step with the workflows. Docs and tests only.
- **First public-source class radar** at
  `reports/multi-clawd-class-radar/2026-10-18.md`. It compares multi-clawd with
  10 standalone Claude Code multi-account switchers, proxies and wrappers, plus
  OpenClaw core's auth-profile rotation and ClawHub, using only public READMEs
  and docs. Competitor capabilities are recorded as claimed, not verified. The
  report lives in the repo only and is not part of the npm package. Docs only. (#58)

## [2.1.3] - 2026-10-18

### Fixed
- Source installs now work on npm 10 (Node 22) because the repo ships a
  `package-lock.json`. (#48)

## [2.1.2] - 2026-10-14

### Fixed
- **CLI-login availability at cache boundaries.** A fresh login is seen as
  soon as the cached token reaches its expiry bound inside the 30s window.
  A login proven by a recent successful turn no longer flickers to
  "unavailable" at each 30s boundary while its credential is refreshed: it
  can be served for at most one extra window, never past the 24h proof.
  The credential file is never read inside the synchronous host hook. (#41)
- **Clarified the 2.1.1 credential-failure veto.** Any current credential
  failure record vetoes the marker, including `credential_unverified` when a
  failure is older than 15 minutes and no successful turn has cleared it:
  the login stays dead until proven. (#41)

## [2.1.1] - 2026-10-13

### Fixed
- **OpenClaw 2026.10: pool and account models shown as unavailable
  ("missing-auth").** OpenClaw 2026.10 derives each provider's model
  availability from the synthetic credential the provider returns, and a
  `native` / `configDir` account had no setup token to return — so the Control
  UI's Models picker greyed out every `clawd/*` and `claw<N>/*` row and
  substituted another model for the configured primary, while turns kept
  working. CLI-login accounts now prove their login the way the login-health
  probe judges it (an unexpired stored access token, or a successful turn
  since it expired — never mere presence) and answer with OpenClaw's own
  non-secret `oauth:<provider>` marker; the pool reports signed-in when any
  member does, always with its own marker (a member's real token never rides
  out under the pool's id); a dead login still reports nothing, so
  "missing-auth" stays honest — including a login the Claude CLI has rejected
  on a real turn (`credential_failed`), whatever the stored credential looks
  like at rest. Per-account token accounts are unchanged. The marker is
  refused in `prepareRuntimeAuth`, so the direct API transport (`openclaw
  infer model run --model clawd/...`) keeps failing closed for CLI-login
  accounts and for the pool instead of putting a placeholder on the wire or
  riding one member's token around the pool. The host's synchronous hook is
  served from a verdict cache only; the credential source (on macOS the
  Keychain, via `security`) is read asynchronously — warmed at registration,
  refreshed in the background when a verdict is older than 30s, fed by the
  login-health probe — so catalog discovery never blocks on it. No token
  value leaves the resolver. Ships as 2.1.1. (#39)

## [2.1.0] - 2026-10-13

> **Requires OpenClaw 2026.8.1 or later** (peer and compat minimums raised). Older hosts keep the legacy node + shim launch automatically.

### Fixed
- **OpenClaw 2026.10.2 "Ask OpenClaw" / setup authority.** OpenClaw now verifies
  the CLI backend's executable before minting setup authority, and rejected
  multi-clawd's `node` + shim command ("executable cannot be bound to one
  durable absolute owner"). The backend now registers the real `claude`
  executable with the same `runtimeArtifact` as OpenClaw's built-in
  `claude-cli` backend, so the host verifies the program that actually runs.
  Nothing of multi-clawd's, and never `node`, is added to that authority.

### Changed
- **Agent turns run through an `execute` transport** that launches the shim
  pinned to the verified claude realpath (`MULTI_CLAWD_CLAUDE_BIN`), keeping
  mid-turn account failover, rate-limit capture, resume handover and model
  degrade. The transport refuses any other binary, interpreter prefix or
  foreign `argv0`, and follows the host's live-session lifecycle.
- **Side-question turns** (setup probe, `/btw`) are launched and verified by
  OpenClaw directly with the pool-chosen healthy account; they have no in-turn
  failover, and a wholly limited pool is logged rather than degraded.
- **Launch mode is chosen by probing host capabilities**, not a version string;
  the chosen mode and reason are logged at startup. If `claude` cannot be
  resolved, on Windows, or on hosts without execute-transport support, the
  previous node + shim launch is kept unchanged.
- Host live-session capacity refusals are never attributed to an account.

### Security
- README documents that verified authority is basename-only for a native
  install (parity with the built-in backend) and that `MULTI_CLAWD_CLAUDE_BIN`
  is operator-trusted; the shim exits 127 rather than falling back to PATH if
  it is set but not executable.

## [2.0.0] - 2026-10-10

> **Breaking:** a pool account that declares a setup-token (`oauthTokenFile` / `oauthTokenRef`) whose token does not resolve is now refused, even when it also has a `configDir` — it no longer falls back to that directory's own login. Remove the token source from such an account if you relied on the fallback.

### Fixed
- **Login health now needs proof, not presence.** The credential-source check
  (login probe and `doctor`) used to pass any account whose Keychain item
  merely EXISTED, so an item holding an expired access token whose refresh
  token had already been rotated away read "credential source looks alive"
  while every real turn failed "OAuth session expired and could not be
  refreshed". The stored `claudeAiOauth` credential is now judged on its
  expiry: `ok` only with an unexpired access token, or an expired one followed
  by a successful turn (within 24h) proving the refresh works; otherwise
  `unverified` — reported as a warning, never as alive. A stored credential
  with no refresh token and an expired access token is `broken`; one that
  records no expiry is `unverified`. Only the CLI's own evidence counts as
  proof: the usage poll's windows do not, because the poll authenticates with
  the credentials file, which can be a different copy. A Keychain item that
  exists but cannot be read (locked, access refused, timed out) is reported as
  not checked, never as missing. The Keychain
  is read under an explicit account (`-a`, the Claude CLI's own user-name
  rule), never by service alone, so a stray same-service item cannot stand in
  for the CLI's copy; macOS falls back to `.credentials.json` exactly when the
  CLI does. Token values are reduced to expiry metadata where they are read and
  never logged or printed.
- **A recorded auth failure no longer expires into "healthy".** Past its
  15-minute hard exclusion a failure used to stop binding, and the account
  read `ok` again with no successful turn in between. It now reads
  `credential_unverified` until observed success (a successful turn through
  the shim, `multi-clawd login <id>`, or `doctor --probe`) clears it: never
  chosen over a proven member, re-tested only when no proven member can serve
  (so an out-of-band fix is still found), and the pool's credential alert
  stays raised under the same key until the verdict ends. Failed credential
  records are also no longer pruned by the 14-day state retention.
- **`doctor` ignores an inherited `CLAUDE_CONFIG_DIR` for the native
  account.** Run inside an agent session served by the pool, doctor inherited
  the serving account's config dir and resolved the native login from it,
  reporting two distinct logins as "the SAME Claude login". A native child
  always runs with the variable cleared, so doctor now resolves native from
  the real home and prints an info line saying the value was ignored.

### Added
- **`doctor`: credential split-store check.** Per account, warns when more
  than one copy of the same login's OAuth credential exists — several Keychain
  items for the account's service under different `acct` values, or the
  Keychain item plus a plaintext `.credentials.json`. Refresh tokens rotate,
  so once the copies diverge only the one refreshed last can still refresh,
  and a tool reading another sees a login that is not the one in use. Each
  copy is listed with its location, account label, expiry and which one the
  Claude CLI reads. The remedy proves the CLI's copy first, moves a stray file
  aside (reversible) only after a passing probe, deletes a stray Keychain item
  only after a fresh login, never touches the CLI's own copy, and offers no
  cleanup at all while that copy cannot be read. The Keychain is listed
  attributes-only (`security dump-keychain` without `-d`).

### Setup-token pool accounts at parity

- **In-turn retry onto setup-token siblings.** The retry roster used to drop
  every `oauthTokenFile` / `oauthTokenRef` account, so in a pool made only of
  setup-token accounts a mid-launch limit fell straight through to the host's
  chain. Token-file accounts are now offered to the shim by the PATH of their
  token file; the shim reads it only when it actually retries, and the value
  goes into that one child. The original protection holds: no token value is
  ever distributed through the roster (a value handed in anyway is dropped),
  and the shim now removes the roster from the claude child's env entirely. `oauthTokenRef` accounts
  stay next-launch rotation only — a reference has no file the shim could
  read. A sibling whose token does not resolve is skipped, never launched.
- **Breaking: fail closed even with a `configDir`.** A declared token that resolves
  empty no longer falls back to the account's `configDir` login; the account
  is refused, the pool launches on a sibling, and a
  `credential-unresolved:<id>` alert says which account and why (cleared on
  its next good launch). If you relied on a token account quietly running on
  its `configDir` login when the token was missing, remove the token source
  from that account (it is then a plain `configDir` account).
- **Token files must hold only the token.** `claude setup-token > file`
  captures the whole screen around the token. Such a file is now refused with
  a precise message (never mined for the token: the screen may wrap it), in
  the launch path, the login probe and `doctor`. README setup no longer tells
  you to redirect.
- **Usage polling and setup-tokens, documented.** Setup-tokens carry only
  `user:inference`; the usage endpoint needs `user:profile` and answers 403
  (upstream anthropics/claude-code#11985). Token accounts remain unpolled;
  `doctor`, `usage` and the log now give that reason, and rotation from
  stream telemetry is covered by tests for token pools.

## [1.10.1] - 2026-10-04

### Fixed
- **The usage poll no longer races the shim for the health file.** v1.10.0's
  poll did a read-merge-write of the same per-account file the shim (and the
  credential-failure paths) read-merge-write, so an interleaving — poll reads,
  shim commits a rejection or credential failure, poll renames its stale merge
  over it — silently erased that evidence, and the next pooled turn could elect
  the account that had just failed; the reverse interleave dropped the fresh
  usage figures. The poll now writes its own `<account>.usage.json` as a whole
  snapshot each tick and never opens the shim's file for writing; the selector
  and the poll read the two files merged newest-wins, exactly as the single
  merged file read before. The shim-versus-shim race for one account is
  unchanged and still documented in `shim.ts`.
- **One unreadable health file no longer aborts a whole poll tick.** The
  skipped and failed-fetch paths read the health file for the report's verdict
  without a guard; a present-but-unreadable file threw out of the tick, the
  timer's catch logged it, and every account after it went unpolled that cycle.
  Those reads now report `no_data` for that account (warned once, not per
  tick) and the tick carries on.

## [1.10.0] - 2026-10-04

### Added
- **Live usage polling.** The pool now reads each pooled account's current
  usage from the provider on a timer (default every 2 minutes) using the OAuth
  session the Claude CLI already holds — the same figures the CLI's `/usage`
  shows. Both windows arrive as percentages with reset times, which closes the
  two gaps stream telemetry left open: the 5-hour session window never carried
  a number (so the 85% hand-over could not fire on the window that actually
  runs out), and nothing was observed between turns. Polled records are
  written under `usage:<window>` keys so they coexist with the shim's and feed
  the existing selection rules unchanged: 86% on the session window rotates
  the next launch, 100% is `exhausted` until the provider's own reset.
- **Operator alert at 95%.** Any window at or past `pool.usagePoll.warnThreshold`
  raises an alert (via the heartbeat, like the others) naming the account, the
  window, the reset time, and whether launches have already moved; when every
  pooled account is past the line, a pool-wide alert says the next stop is the
  degrade ladder or the host's chain, with the soonest reset. Scoped model
  limits warn too. Alerts clear themselves when the number falls.
- **`multi-clawd usage`** — the live figures per account next to the pool's
  verdict and the account the next launch would run on (`--json` available).
- `pool.usagePoll` config: `enabled` (default true), `intervalMs` (default
  120000, floor 60000), `warnThreshold` (default 0.95).

### Notes
- Read-only on credentials: the poll never refreshes, rewrites or copies a
  token; an expired token is a skipped tick. Native and `configDir` accounts
  are polled; token-based accounts keep stream telemetry only.
- `explain` labels polled windows "(live)".

## [1.9.8] - 2026-09-29

### Fixed
- **Every Claude turn failed over once OpenClaw pruned its plugin capture (#31).**
  OpenClaw 2026.9.6+ loads plugins from a per-generation copy under
  `~/.openclaw/tmp/plugin-captures/`, and the shim path was taken from that load
  location, so the registered `clawd`/`claw2` backends pointed into a temporary
  directory. The gateway holds no handle on `shim.js`, which is only spawned per
  request, so removing the capture left the backends pointing at a missing file
  for the life of the process (1,200+ failed runs in a day on one box). The
  plugin now copies its `dist/*.js` into a content-addressed directory under
  `~/.openclaw/state/multi-clawd/runtime/` when it loads and registers the shim
  from there. If that copy fails, it logs an error and falls back to the load
  path, as before.

## [1.9.7] - 2026-09-28

### Changed
- **The in-turn retry now covers resumed launches (#24).** A turn refused on a
  model limit is re-spawned on a sibling account within the same turn; until now
  that applied to fresh launches only, which left out every turn of an ongoing
  conversation. The shim snapshots the resumed transcript's length before the
  child is spawned and hands the sibling exactly that prefix — not the newest
  copy, because the refused attempt has already appended the user's message and
  the refusal to it. The prefix is fingerprinted when the snapshot is taken and
  the copy is verified against it before it is put in place. If that fails, the
  prefix cannot be written, or the transcript is not in a state that can be
  handed over, the refusal is forwarded as before. Every
  other bound is unchanged: one retry, never the refusing account, secret-free
  siblings only, nothing already forwarded downstream.

### Fixed
- **A model limit on the home account made every turn fail over (#26).** The
  home account was classified correctly — exhausted for the model. The turn was
  launched there anyway because the *other* account also read as exhausted, on
  a model rejection four days old whose quoted reset was still ahead, while that
  account was serving the same model through its own backend. A wholly
  exhausted pool falls back to home, so every turn was launched on the one
  account known to refuse it, and surrendered to the host's chain. Three
  changes:
  - **A successful turn ends the rejection it contradicts.** The shim now
    writes an `allowed` record over a model rejection when a launch on that
    model ends in a non-error result. Until now nothing a successful launch
    wrote could displace one; it stood until the reset it had quoted.
  - **A wholly exhausted pool re-tests its oldest rejection.** The launch
    happens regardless, so it is spent on the account whose rejection is oldest
    and more than an hour old, instead of unconditionally on home. The same rule
    lets the in-turn retry take an overdue sibling when no healthy one exists.
    A failed re-test re-records the rejection, so two genuinely limited
    accounts do not trade turns.
  - **Family-wide limits are recorded as such.** When the refusal names a
    family ("Fable limit") rather than a version, the rejection gates every
    version of that family on the account. Previously each version had to be
    refused once before the pool stopped launching it.
- **`doctor` reported `health ok` for an account refusing every turn of one
  model.** The serving line is account-wide by design; model limits are now
  listed beneath it per model, and a model limited on every account is a
  failure that names which account the next launch will re-test.

## [1.9.6] - 2026-09-28

### Added

- **Claude Sonnet 5.5 is a known model.** `claude-sonnet-5-5` (released 28 Sep 2026) now
  advertises its real 1M context window and 128k output. Before this the pool offered it at
  the 200k default. The `sonnet-5.5` alias resolves to it.

## [1.9.5] - 2026-09-27

### Changed

- **Releases are now published by GitHub Actions through npm Trusted Publishing
  (OIDC).** No stored npm token anywhere: publishing a GitHub Release for a
  `vX.Y.Z` tag runs `.github/workflows/npm-publish.yml`, which checks the tag
  matches `package.json`, builds, tests and publishes with provenance. This
  release is the first on that path; it carries no code change over 1.9.4.
  PUBLISHING.md documents the new normal path and keeps the manual publish as
  emergency-only.

## [1.9.4] - 2026-09-27

### Fixed
- **A native account's identity was read from the wrong file.** With
  `CLAUDE_CONFIG_DIR` set, the CLI keeps config and state together
  (`<dir>/.claude.json`); with it unset, state lives in `~/.claude/` but the
  config is `~/.claude.json` — at the home **root**. `doctor` only ever read
  `<defaultConfigDir>/.claude.json`, so on one box it reported a login from a
  two-month-stale copy (right answer, wrong provenance) and on another that file
  had no `oauthAccount` at all and a perfectly healthy account came back as
  `cannot tell which Claude login this is`. Both candidates are now read and the
  freshest `profileFetchedAt` wins; an explicit `configDir` account still reads
  only its own dir, because falling back to the home root would report the
  DEFAULT login under that account's name.
- **`session override present (source=default) but model field missing` was
  never drift.** OpenClaw sets `modelOverrideSource: "default"` when a session
  selects the default chain, and stores it with the source field alone —
  `preserveNonAutoModelOverride` returns early for `"default"` without copying
  `providerOverride`/`modelOverride`. Reading that as schema drift produced one
  warning per session about the chain case 1 already audits (six on one box, two
  on another). Model-less `default` entries are now skipped; a `default` entry
  that *does* name a model is still audited, and a deliberate pin with a missing
  model still reports drift.
- **Shim tests inherited the live pool's environment.** Every harness spread
  `...process.env`, which is harmless on a developer box and wrong on one where
  the suite is run *by* a multi-clawd-managed Claude session: those processes
  carry `MULTI_CLAWD_SESSION_DIRS`, `MULTI_CLAWD_RETRY_ACCOUNTS` and
  `CLAUDE_CONFIG_DIR`, so the child under test was pointed at the operator's
  real config dirs — `tests/session-handover.test.ts` failed because the shim
  searched the live `~/.claude` and copied a genuine session transcript into a
  temp dir. `tests/shim-env.ts` strips every steering variable, with a test that
  fails if the stripping is removed.
- **`doctor` asked the installed plugin whether its own diagnostics were
  right.** Identity resolution is doctor's own logic, like the chain audits, so
  it now runs from the CLI's copy. Previously a fix to the resolver could not
  take effect until the plugin was reinstalled — the CLI kept reporting a bug it
  had already been taught not to make.

## [1.9.3] - 2026-09-27

### Reverted

- **1.9.2 is withdrawn; this release is 1.9.1 again.** The identity-only auth
  profiles 1.9.2 stored (`<id>:multi-clawd-identity`) made OpenClaw 2026.9.6
  report every `claw1/*`, `claw2/*` and `clawd/*` model as *"The selected
  account or native runtime is unavailable"* to `sessions_spawn`, so subagent
  and scheduled spawns on the pool were refused. Cause: for a plugin-owned CLI
  backend, `evaluateCliRuntimeModelAuthAvailability` returns the provider's
  generic auth evaluation as authoritative, and a provider whose only stored
  profile has no usable credential evaluates as unavailable. A profile with no
  credential is therefore not a usable seam for #23; the issue is reopened
  with the evidence. If you installed 1.9.2, remove the three profiles with
  `openclaw models auth logout <id>:multi-clawd-identity --agent <agent> --yes`.

## [1.9.2] - 2026-09-27

### Fixed

- **Fresh CLI sessions started with no history (#23).** On every turn OpenClaw
  logged `cli session history refused across auth boundary:
  reason=auth-unknown` for `claw1/*`, `claw2/*` and `clawd/*`: core derives
  the owner of a session's CLI history from an auth profile in its own store,
  and this plugin's accounts are Claude logins, not OpenClaw profiles, so
  there was none. Whenever a `--resume` failed, the new Claude session began
  without the conversation. Each backend now declares `defaultAuthProfileId`
  and, on a full registration, stores an identity-only OAuth profile
  (`<id>:multi-clawd-identity`: a name, no token) that core hashes into the
  history boundary and never uses as a login. Account selection is untouched;
  the identity is per backend id, so a pool rotation keeps its session. One
  `cli session reset … reason=auth-profile` per existing session is expected
  right after upgrading. Core binds the owner only at session birth, so
  conversations that already have history keep the refusal line until they
  are started afresh (`/new`); sessions created after the upgrade are covered
  from their first turn. Opt out with `"historyIdentity": false`. See
  DESIGN.md "CLI history identity".

## [1.9.1] - 2026-09-27

### Fixed

- **Pool resume loop after a rotation.** A Claude session written by one pool
  member and later resumed on another failed with "No conversation found with
  session ID" on every turn — OpenClaw keeps one binding per backend id and
  never replaced it — so each turn lost ~10 s and moved off the home account.
  The shim now copies the newest transcript into the launched account's config
  dir before resuming (`MULTI_CLAWD_SESSION_DIRS`, paths only). See DESIGN.md
  "Resume handover".

## [1.9.0] - 2026-09-26

A minor release: one new opt-in feature, and no behaviour change without
`direct`.

### Added
- **One pool, both Claude transports.** Pool accounts can now also serve
  OpenClaw's direct Anthropic route (`anthropic/*`), not only the Claude Code
  CLI backends. Opt an account in with `direct`:
  - `true` reuses its setup-token;
  - `{ tokenRef }` or `{ tokenFile }` gives it a setup-token for the API route;
  - `{ profileId }` adopts a profile already stored in OpenClaw.
  See "Direct route" in the README and the v1.9 section of DESIGN.md.
  - **Credentials are stored through OpenClaw's own commands.**
    - Secret references go through `openclaw secrets apply` as a `tokenRef`,
      so the token is never copied. Both scrub passes are off, so none of
      your other `anthropic` profiles are touched.
    - Token files are piped to `openclaw models auth paste-token` on stdin.
    - Native and config-dir logins are never read. They need their own
      `claude setup-token`, and the wizard says so.
  - **Proactive ordering.** A loop in the gateway keeps each managed agent's
    `anthropic` auth order in pool-health order, using the same health files
    and the same rotation rule as the CLI pool. A nearly-maxed account moves
    to the back before it errors; OpenClaw's in-turn rotation and cooldowns
    handle the rest.
    - It writes with `openclaw models auth order set`, and only when the order
      would change. That command refreshes the running gateway itself.
    - Profiles multi-clawd doesn't manage are kept.
    - A failed write backs off for 10 minutes.
    - It runs only in a full registration.
    - The choice of a timer over hooks or `prepareExecution` is recorded in
      DESIGN.md, with the dist evidence.
  - `multi-clawd direct` shows status; `multi-clawd direct sync [--dry-run]
    [--resync]` stores missing profiles and applies the order right away.
    `update` offers the sync when `direct` is configured.
  - `explain` gains a DIRECT ROUTE block: the profile per account, whether
    it's stored, cooldowns, and the live order.
  - `chain` and `doctor` stop flagging `anthropic/*` rungs once the direct
    route pools two accounts. `doctor` checks direct token files (shape and
    mode, never printed), stored profiles, order and cooldowns. `--probe`
    adds one live call per managed profile.
  - `setup` has an optional direct-route step (default no).

### Unchanged
- Configurations without `direct` behave exactly as in 1.8.11: no timer, no
  OpenClaw CLI calls, and the same `explain`/`chain`/`doctor` output (checked
  line by line against 1.8.11 on a live config). The CLI and pool backends
  are untouched.

## [1.8.11] — 2026-09-22

### Fixed
- **A model limit discovered mid-launch no longer costs the turn (#19).** The
  pool picks an account *before* spawn, from telemetry already on disk, so a
  limit hit *during* the launch could never reach that decision: the shim
  recorded it, the turn died, and the host's fallback chain served the user
  from the next rung — routinely a different provider — while a fully
  provisioned sibling sat idle. Rotation landed one turn late. The shim now
  holds the stream's preamble while a retry is possible and, on a model limit,
  swallows the refusal and re-spawns on a healthy sibling instead.
  - **What "preamble" means was settled against the real CLI, not assumed.**
    Claude Code 2.1.268 reports a cap as `rate_limit_event` → an `assistant`
    record whose model is `<synthetic>` and whose text *is* the refusal → the
    `is_error` result. The synthetic record is the CLI's own notice, not model
    output, so it is held too; without that the hold released one record early
    and the fix worked only in tests. `system` and `rate_limit_event` records
    are also held; anything else — content, a result, an unparseable line, a
    256KB cap, or a 10s window — releases everything in arrival order and
    restores pure passthrough.
  - **Bounded on purpose.** Fresh launches only (a `--resume` session lives in
    the previous account's config dir, and its stdin carries only the new
    message, so re-spawning it elsewhere would drop the conversation — the
    gateway's own fresh-session recovery owns that path). Secret-free siblings
    only: offering a token-backed account would put every account's OAuth token
    in every child's environment, so one compromised child would own the pool
    rather than one login; `native`/`configDir` accounts switch with a path and
    cost nothing. One retry per launch, never onto the account that just
    refused, never on an auth failure (#8 still fails once and loudly).
  - Verified live on a box whose home account was genuinely capped: the refusal
    was swallowed, the turn was served by the sibling, and the consumer saw a
    single session with no limit text in it.

### Added
- **Claude Opus 5.5 is a known spec.** `claude-opus-5-5` (released 22 Sep 2026)
  now resolves to its real 1M context window and 128k output instead of the
  200k/64k defaults for unknown ids, and `opus-5.5` is accepted as an alias.
  Also listed in the fallback id set, so the pool exposes it even when the
  bundled catalog cannot be mirrored.
- `multi-clawd` hands the shim a retry roster (`MULTI_CLAWD_RETRY_ACCOUNTS`) in
  the pool's own preference order, minus the account being launched. Building
  it resolves no secrets, so it adds no secret-provider calls to the launch
  path.

## [1.8.10] — 2026-09-12

### Fixed
- **OpenClaw 2026.9.4: `register()` no longer fails during the `cli-metadata`
  plugin scan.** 2026.9.x loads plugins in named registration modes
  (`api.registrationMode`). In `"cli-metadata"` (root help, `plugins doctor`,
  the updater's plugin pass) and `"setup-only"` the runtime facade is a Proxy
  that throws on any property read, so `api.runtime?.config?.current` — the
  first thing `register()` did — failed the whole registration with
  `runtime is intentionally unavailable during "cli-metadata" registration`.
  Gateway registration was unaffected (that pass is `"full"`), so backends and
  live turns kept working; the failure only showed in every plugin scan.
  `register()` now returns before touching the runtime in the two runtimeless
  modes — this plugin owns no root CLI commands, so there is nothing to
  contribute there. Cores without `registrationMode` (≤ 2026.8) and every
  runtime-bearing mode (`full`, `discovery`, `tool-discovery`,
  `setup-runtime`) register exactly as before. Regression test drives
  `register()` with a throwing runtime Proxy mirroring the core's
  `createUnavailableRuntime()`.

## [1.8.9] — 2026-09-11

### Fixed
- **macOS: a per-config-dir account with a keychain login is no longer reported
  dead.** Claude Code 2.1.x stores a non-default `CLAUDE_CONFIG_DIR` login in
  the keychain under `Claude Code-credentials-<sha256(absolute dir)[:8]>` and
  writes no `.credentials.json`, but the source check only ever read the file.
  Result: `doctor` printed `❌ <id>: ~/<dir>/.credentials.json unreadable` and
  the gateway raised `login:<id>` at every start while turns on that account
  succeeded. The check now probes the per-dir keychain item first (metadata
  only, the secret is never read) and keeps the file as the fallback source;
  when neither exists the reason names both. Linux behaviour is unchanged.
  Reported from a fleet macOS host.

## [1.8.8] — 2026-09-11

### Added
- **`doctor` names the account actually being used.** The report described the
  pool as *configured* (`claw1 → claw2`, plus a bare sticky line) and never
  said whose subscription the next turn spends. It now resolves each account's
  authenticated Claude login from the `oauthAccount` record the CLI writes into
  that account's config dir, and re-runs the real launch decision (the same
  classify → sticky-dwell path the backend takes) to name the account that will
  serve the next turn, its login and plan, and whether that is home or a
  rotation. Identities are **masked by default** (`s…e@example.com`) because
  doctor output gets pasted into issues; `--raw` (or `DOCTOR_RAW=1`, already the
  session-key opt-in) prints them in full, and `--verbose` adds the per-account
  verdicts.
- **Two pool members sharing one Claude login is now a failure, not a silent
  pass.** A config dir copied from the default one, or a token minted from the
  same account, gives two ids backed by one subscription: rotation "fails over"
  onto the quota it just exhausted while credentials, telemetry and the chain
  audit all still report READY. `doctor` compares the resolved `accountUuid`
  (falling back to the email) across pool members and fails when two match.
  Token-sourced accounts stay an explicit "not knowable at rest" note — their
  identity lives inside the token, and doctor does not spend a turn to learn it.
- **`doctor` checks that every non-Claude chain rung can actually
  authenticate.** The effective-chain audit proved the chain was *routed*
  correctly and said nothing about whether the providers it routes to still
  hold a usable credential — a fallback whose provider has no eligible auth
  profile is a rung that does not exist, and it stays invisible until the tier
  above it dies. `src/chain-auth.ts` reads the auth store through the
  documented CLI (`openclaw models auth list --json`, cached 15 min per agent)
  and fails when `auth.order.<provider>` excludes every stored profile (the
  documented `excluded_by_auth_order` case) or when every eligible OAuth
  profile is stale past a 7-day refresh grace. A just-passed `expiresAt` is a
  warn, not a failure: access tokens expire constantly and refresh on use.
  An unreadable auth store is a LOUD skip, never a silent pass.
- **`--probe` now probes every account, not just the pool.** It spent one turn
  on the pool ref, which proves whichever account selection happens to pick —
  so a dead second account stayed invisible until the day rotation needed it.
  Each account gets its own probe and its own session key (a shared key resumes
  the previous probe's session, which can answer from the account that started
  it). `--probe-pool` keeps the old single-turn behaviour. A refusal by
  `agents.defaults.modelPolicy.allow` is reported as "not probed" with the fix,
  never as a credential failure — the gateway declined the ref before any login
  was used.

### Fixed
- **Per-agent chains under `agents.entries.<id>` were invisible to both chain
  audits.** OpenClaw 2026.8.x moved per-agent overrides into that map, and the
  collectors still walked only `agents.<name>` and `agents.list[]`. On any
  modern config a per-agent pin to a single pool account produced no warning,
  and a per-agent chain shadowing `agents.defaults` — the exact 25 Jul incident
  the shadowing audit exists for — produced nothing at all. Both collectors now
  walk the map form, and `entries`/`ownership` are reserved so neither is
  mistaken for an agent.
- **doctor's dist imports fall back when the installed plugin is older than the
  CLI.** The old `import(installed).catch(() => import(checkout))` only caught a
  missing FILE, so an installed copy that loads but lacks a newly added export
  crashed the report mid-run with every earlier section already printed as
  clean. `importDist` also lets the chain audits run from the CLI's own copy —
  they are doctor's logic, and mixing the two gave one report two different
  views of the same config.

## [1.8.7] — 2026-09-11

### Fixed
- **Sonnet 5 and Fable 5.1 catalog rows advertised a 200k context window.**
  `KNOWN_SPECS` still carried Sonnet 5 at 200000, and Fable 5.1 was missing
  entirely so it fell to the conservative unknown-id default. Every pool
  provider (`clawd/*`, `claw2/*`) therefore reported 200k for models whose
  bundled `anthropic` catalog rows are 1000000, which shrank the prior-history
  slice and triggered early compaction. Both now declare 1M (Fable 5.1 with
  128k output). Haiku 4.5 stays at its native 200k on purpose.

## [1.8.6] — 2026-09-03

### Fixed
- **Session-pin audit reads the 2026.8.x SQLite session store.** OpenClaw 2026.8.x
  imports each agent's `sessions/sessions.json` into `agent/openclaw-agent.sqlite`
  (`session_nodes`, old entry kept as `entry_json`) and leaves only transcripts in
  `sessions/`. `doctor` and `explain` still looked for the JSON map, so every agent
  came back `session-override check SKIPPED (store unreadable)` while real off-pool
  `/model` pins sat unaudited in the database. `src/session-store.ts` now owns
  locating (SQLite preferred, JSON fallback) and reading the store; the database is
  opened read-only via `node:sqlite` (Node ≥ 22.13 — an older runtime is reported
  loudly, never passed), unparseable rows are counted, and a `sessions/` dir with
  neither store is still a loud skip.

## 1.8.5 — 2026-09-03

### Fixed
- **Exact tool-cap runs no longer fail closed on OpenClaw 2026.8.2.** Every run that
  carries a tool policy (all isolated cron jobs, `disableTools` side runs) was rejected
  before launch with `CLI backend "clawd" cannot enforce this run's tool cap` because
  the pool declared `nativeToolMode: "always-on"`. The backend is now `selectable`
  with `toolAvailabilityEnforcement: "execution-args"` and a `resolveExecutionArgs`
  that is a faithful port of core's restricted-argv rewrite (`src/tool-cap.ts`):
  operator tool/settings/permission flags stripped, hooks/plugins/memory/slash/Chrome
  disabled, native tools pinned to the exact set, OpenClaw MCP tools allow-listed by
  name or all MCP tools denied. Chat turns carry no cap and are unchanged.

## [1.8.3] — 2026-08-31

### Changed
- Pinned the development/runtime contract to OpenClaw 2026.8.1 while retaining
  the declared OpenClaw 2026.6 minimum runtime.
- Migrated plugin config lookup and CLI/provider types away from deprecated or
  private-local SDK subpaths introduced by OpenClaw 2.0 packaging changes.
- Aligned Claude CLI environment isolation and session/recovery fields with the
  2026.8.1 bundled backend, while still stripping `CLAUDE_CONFIG_DIR` so native
  accounts cannot inherit a host config dir.

### Verified
- Live 2026.8.1 SDK contracts for CLI backend/provider registration, heartbeat
  hooks, SecretRef resolution, bundled catalog loading, and packaged artifacts.

## [1.8.2] — 2026-08-30

### Fixed
- **Current OpenClaw and Hermes compatibility** (#17). The plugin contract is
  now pinned and tested against OpenClaw 2026.7.1, including exact child
  environment isolation, while the standalone CLI and Hermes commands remain
  usable when the optional OpenClaw peer is absent.
- **Rotated Hermes setup tokens are selectable immediately.** Hermes Agent
  0.20.6 quarantine/error telemetry is cleared only when the access token
  changes; no-op and metadata-only syncs preserve Hermes' runtime state.
- **Hermes integration tests are genuinely isolated.** Test children receive
  temporary homes and cannot inherit ambient Anthropic credentials from the
  release machine.

### Verified
- OpenClaw 2026.7.1 plugin registration and clear-environment contract.
- Hermes Agent 0.20.6 credential-pool APIs and live lease selection.
- Peer-free global CLI paths, including `login` and `hermes --help`.

## [1.8.1] — 2026-08-18

### Fixed
- **`multi-clawd login` failed from a global install** (#16, PR by @jarvis-drakon).
  It imported `dist/index.js` for one optional call, and that module hard-imports
  the `openclaw` plugin SDK — an **optional peer**, absent from a
  `npm i -g` install. The import threw `ERR_MODULE_NOT_FOUND` and a bare `catch`
  reported it as `built dist/ is missing — reinstall the package`, which was
  both wrong and unfixable by the one action it suggested. `explain` and `chain`
  were unaffected because their modules carry no peer, which is what pointed at
  the cause. The peer-free helpers now live in `src/credential-state.ts` and the
  CLI loads those; `index.ts` re-exports them so no existing importer changed.
  Verified by running `login` from a packed tarball with no peer installed.

## [1.8.0] — 2026-08-11

**What a rejection actually claims, and who decides how your money is spent.**
Four filed issues, all in the same handful of lines: each one a case where a
window's number was read as saying more than it said.

### Added
- **`pool.rotateOnOverage`** (default `false`). Utilization on
  `seven_day_overage_included` measures spend against allowance **plus
  purchased spill-over** — "little paid overage left", not "little quota left".
  It was the one utilization branch with no window filter, so 96% spill-over
  drove rotation while real quota sat at 75%, and sticky return-home then
  stranded the account until the overage window cooled. The pool no longer
  decides this: it keeps using the overage you paid for, **raises an operator
  alert naming both numbers**, and rotates on spill-over only if you opt in
  (#14).

### Fixed
- **A period rejection is scoped to the model that earned it** (#12). Named
  period windows were keyed by `rateLimitType` alone, so a rejection produced
  while serving one model benched the account for every model — while live
  state showed such an account still serving a different model fine. The shim
  now records the model on the window; the reader scopes to it. Records
  written before this release carry no model and stay account-wide, so no
  migration and no key change.
- **Reset-less rejections block for their own window's period** (#10). The
  bench ran for `staleAfterMs` — an unrelated staleness knob, 6h by default —
  while `resumeAt` advertised one hour, so the duration was accidental and the
  time reported was not the time honoured. Now each window sets its own: 1h for
  hour-scoped, 6h for day-scoped, and the block ages by its own clock rather
  than being truncated by a shorter `staleAfterMs`.
- **An exhaustion alert no longer outlives the exhaustion** (#15, via
  `fix/exhaustion-alert-lifecycle`). `pool-exhausted:<pool>:<model>` was raised
  and never cleared, so a 6h error TTL kept injecting "every account is
  exhausted" into heartbeat prompts long after the windows reset — and because
  that alert reaches the operator only through the heartbeat, interactive turns
  ran fine while every wake reported an outage that was over. The whole family
  is now swept per launch and each key re-checked against current state.

### Verified already fixed
- **#6** (a failed `oauthTokenRef` spawning a credential-less child that hung
  until a watchdog killed it) was closed by the 1.7.3 credential work: the
  launch path now tries each member in turn, skips a member whose provider is
  down without benching it, and throws loudly only when none resolve.

## [1.7.4] — 2026-08-11

**Two accounts, three ways a healthy one could be taken out of service.** This
release is about the pool electing an account it should not have, and refusing
one it should have kept.

- **A dead login is now a pool-selection dimension, not a quota afterthought
  (#8).** The Claude CLI's `session_expired` / invalid-login records are parsed
  and persisted, and an account whose login the CLI has definitively rejected
  is excluded from selection — checked *before* the windows are read, because
  the bug was precisely that quota `allowed` kept re-electing a dead login and
  burning four fallback rungs in seconds. Bounded by a 15-minute TTL so a login
  fixed out-of-band re-probes instead of staying benched. The 15-minute login
  probe's verdicts now feed selection rather than only deciding whether to log
  a transition — but only the *credential* ones: a resolver outage is a host
  problem and says nothing about the account.

- **An unresolvable credential rotates instead of deadlocking.** 1.7.3 made
  credential resolution fail closed; #8 requires that a resolver outage never
  bench an account. Held together those two rules deadlock — the pool keeps
  electing an account whose every launch then throws. An account whose
  credential will not resolve is now *skipped* at launch and the next member
  tried: nothing benched, nothing running on the wrong login, and the turn
  fails only when no member resolves, with its own alert so the model chain
  drops to another provider rather than a wrong Claude account.

- **A rejection is a claim with a shelf life, not a fact until its reset
  (#11).** Reset-bearing windows are trusted until their own reset so an idle
  account cannot discard a weekly allowance — correct for allowances, wrong for
  rejections. One `seven_day_overage_included: rejected` observation, quoting a
  reset 60 hours out, benched a healthy account for over 30 hours while direct
  probes served `claude-opus-5` throughout and the standby climbed to 99%. An
  account-level rejection now ages by its own observation (1 hour), the same
  rule a dead login already followed: we do not need to prove the block has
  lifted, only stop asserting it has not. A genuine limit re-records on its
  next failed launch. Model-scoped rejections deliberately keep the old rule,
  and the asymmetry is pinned by a test.

480 tests green (up from 415), typecheck clean. Every fix in this release was
verified by deleting it and confirming the regression tests fail.

Known and open: #11's underlying contradiction — a newer observation of the
same period does not displace an older rejection — is bounded here, not
resolved. #12 (named period windows carry no model dimension) is untouched.
#10 is superseded by the #11 work and should be re-read before acting on it.

## [1.7.3] — 2026-08-09

**Three fixes from an adversarial pass on our own source.** Four agents were
pointed at this codebase with instructions to break it and to verify every
claim in code before reporting it. Two of the findings were in checks that
exist precisely to catch the thing they missed.

- **The pool-bypass audit compared provider ids byte-for-byte** while
  OpenClaw's router lower-cases them before resolving. So a chain rung written
  `Anthropic/claude-fable-5` went straight to the API with no cross-account
  failover, and `doctor` still printed *"all live Claude tiers route through
  the clawd pool"*. The one regression this module exists to find, defeated by
  a capital letter. Provider ids are now trimmed and lower-cased on both sides
  of every comparison — off-pool detection, pool-match and single-account pins
  alike.

- **Credential resolution now fails closed.** An account that declares a token
  source is authenticated by that token and nothing else. When resolution
  yielded nothing usable — provider briefly unavailable, empty secret,
  half-written token file — the child env carried neither a token nor a config
  dir, so the Claude CLI quietly fell back to the box's default login: a
  different account's quota, spent under this account's name in telemetry. A
  launch in that state is now refused with a named error. Native accounts are
  exempt (the default login *is* their credential), and a declared `configDir`
  remains a valid fallback because it is the same account's own file-based
  login.

- **Account-level rejections now bind symmetrically.** 1.7.2 stopped a
  reset-less `unknown:rejected` window from benching a whole account, because
  that is where a single-model limit lands — a live Fable-only 429 did exactly
  this. The reset-bearing branch above it never got the same guard, so the
  identical event carrying a reset stamp still stranded every other model on
  that account. Both branches share the check now.

Each fix landed test-first: the three regression tests were written against
1.7.2, watched to fail (seven failures), and only then made to pass. 415 tests
green.

Scope note: a refused launch is deliberately loud — it fails that one turn and
falls through the model chain rather than silently spending the wrong account.
Excluding a credential-broken account from pool selection so the pool rotates
instead is separate work, in progress on `fix/credential-health-failover`.

## [1.7.2] — 2026-08-02

**Rotating on the signal the provider actually sends.** Proactive rotation was
built around one number — utilization ≥ threshold — and Anthropic does not
send that number for the 5-hour session window. Across every observation held
on two accounts since 21 July it arrives as a bare status and a reset time,
while the weekly windows carry percentages. So the pool could never pre-empt a
session limit; it took the hit and rotated afterwards. Three fixes, all
narrow.

- **A numberless warning on a short (hour-scoped) window now counts as
  near-limit.** Deliberately not a blanket "warnings rotate" rule: the weekly
  window warns from ~30% utilization and would flap. A reported number still
  wins over the status, so a warning at 50% does not rotate, and a warning
  from a window that has since reset is void — the same passed-reset rule the
  utilization path already applied.

- **A rejection carrying no reset time is no longer ignored.** The one record
  that says "this account just refused a turn" fell through every branch when
  the field it was keyed on was absent. It now binds for an hour and re-probes,
  matching the model-scoped path. Named period windows only: `unknown:rejected`
  stays non-binding, because that is where a single-model limit lands (a live
  Fable-only 429 did exactly this) and exhausting the account on it would
  strand every other model.

- **`doctor` now checks the registry.** `openclaw plugins update --all` reports
  a pinned plugin as up to date even when npm publishes a newer version — it
  resolves metadata for the pinned spec, and OpenClaw's honest "pinned to X;
  registry resolves to Y" message is built inside its `--dry-run` branch, so a
  real run never prints it. Nothing a user runs would surface a new version.
  Doctor now says so, cached for six hours and silent when the registry is
  unreachable. Documented in the README rather than left as folklore.

- **New wiring test.** Selection was covered only at the helper level —
  classify, choose, sticky — with nothing testing the wire between a verdict
  and the account a launch actually runs on. `tests/pool-selection.test.ts`
  drives `registerPoolBackend` against real state files and asserts on the
  credential env the child process would receive. Verified by deleting each
  fix and confirming it fails.

## [1.7.1] — 2026-07-28

Documentation only — no code change.

- **README and SETUP-AGENT.md now explain the two halves.** One package
  installs as a plugin (serves turns, updated by `multi-clawd update`) and a
  CLI (`doctor`, `chain`, `setup` — updated only by a global install). `update`
  upgrades the plugin, not itself, and while v1.6.0 added a warning for a
  lagging CLI, that warning ships *inside* the CLI — so an older one stays
  silent. We found three of our own machines running current plugins behind
  commands three versions stale. The fix is one manual global install, and it
  now says so where people actually look rather than only in a chat reply.

## [1.7.0] — 2026-07-28

**Routing that audits itself.** Every fault this project has hit in production
was configuration that no longer matched intent — never a wrong model choice.
Four in one week, across two machines: a per-agent chain silently shadowing the
defaults, sessions pinned off-pool, single-account pins that defeat
cross-account failover. Each was individually invisible, and each disabled the
one thing multi-clawd exists to do.

- **New `multi-clawd chain`** — one place that answers "what actually serves my
  turns, and does it match what I meant?". Prints the effective chain marking
  which rungs are pooled, then every routing fault with its fix underneath:
  agents carrying their own chain, off-pool references, and session `/model`
  pins across all agents. Session ids are masked by default (`--raw` to show
  them in full), because this output gets pasted into issues.
- **New audit: per-agent chains that shadow the defaults** (`auditChainShadowing`).
  This is the trap that cost a morning on 25 Jul: `agents.list[main].model`
  carried its own chain, so editing `agents.defaults.model` changed nothing for
  the main agent — and because the shadowing chain was itself perfectly
  pool-routed, no existing check said a word. Reported as a warning when it
  changes the primary, and as a note when it merely repeats the defaults (still
  worth deleting: it will silently stop tracking the defaults the next time
  they change).
- **New: notice when the provider ships a Claude model your chain doesn't
  mention** — and nothing more. multi-clawd does **not** auto-adopt new models.
  Which model belongs at the top of a chain is a cost, quality and behaviour
  decision that only the operator can make; a credential-handling plugin that
  silently rewired routing would be surprising in precisely the wrong way. So
  it detects, tells you through the existing alert path, offers `multi-clawd
  chain`, and stops.
  - "New" means **new to this machine** — an id in the catalog now that was
    absent last time. Model ids don't sort into a meaningful recency order
    across families (`claude-opus-5` vs `claude-fable-5`), so any "newer than
    yours" claim would be invention. The first run only records a baseline, so
    the feature never opens by dumping the whole catalog into your chat.
  - Best-effort and off the hot path: it runs detached after the pool
    registers, and any failure is swallowed rather than delaying a launch.

## [1.6.0] — 2026-07-27

**CLI/plugin version skew is no longer silent.**

multi-clawd ships two artifacts from one package: the global CLI (the
`multi-clawd` command, which owns `doctor`, `setup` and `explain`) and the
OpenClaw plugin that actually serves turns. `update` upgraded the plugin only,
so the CLI could drift behind without a word — and because the diagnostics
live in the CLI, a stale CLI then reported stale findings about a perfectly
current plugin. Someone hit exactly that: `doctor` re-printed a bug that had
already been fixed in the plugin, because the doctor asking the question was
three versions old.

- **`update` now finishes its own job.** After upgrading the plugin it detects
  a lagging CLI and offers to update it too, running the global install on
  your confirmation. It runs last in the flow on purpose — that install
  replaces this package's own directory, so nothing may import from it
  afterwards. Never forced: npx users are told the `@latest` invocation
  instead, a source checkout is told to pull and build, and a failed global
  install (permissions) prints the command rather than pretending.
- **`doctor` reports skew first, before anything else.** If the CLI is behind,
  every finding underneath it was produced by older logic, so that has to be
  the first line you read. Aligned installs get a plain
  `CLI and plugin both vX.Y.Z`.
- **`version` answers the obvious question.** Printing two version numbers side
  by side invites "…is that a problem?", so it now says, rather than leaving
  you to guess.
- New pure helpers in `update-core.ts` — `classifyCliSkew`,
  `detectCliInstallKind`, `cliUpdateCommand`, `formatCliSkew` — with tests
  covering both skew directions, all three install kinds, and Windows paths.
  The messages state the *consequence*, not just the numbers: the version pair
  alone is what caused the confusion in the first place.

## [1.5.4] — 2026-07-26

- **Fixed: `doctor` no longer reports expired rate-limit windows as current
  usage.** It printed raw window telemetry, so a `seven_day@96%` whose reset
  had passed five days earlier appeared beside a fresh `(0m old)` stamp and
  read as "96% of the weekly cap used right now" — while rotation and
  `explain` both correctly voided it. Non-live windows are now tagged
  `(expired — ignored)`, and the age label reads `observed Nm ago` because
  that was always the age of the observation, never the window's validity.
- **Changed: `doctor` shares `explain`'s liveness rule instead of copying it.**
  It now calls the same `summarizeWindowUsage` that `explain` uses, so
  rotation, `explain` and `doctor` cannot drift on what counts as live
  telemetry — one definition, three surfaces.

## [1.5.3] — 2026-07-26

- **Fixed: `SECURITY.md` now ships to npm users.** v1.5.2 added the disclosure
  policy but left it out of `package.json` `files`, so it existed only on
  GitHub — a disclosure policy nobody receives is decoration. It is now
  packaged and linked from the README's Security section, and a test asserts
  both so it cannot silently fall out again.
- **Docs: `PUBLISHING.md` records why `npm version` hooks cannot be trusted.**
  The `version` lifecycle script is silently skipped under
  `ignore-scripts=true` (our release box's setting), which is the real reason
  the plugin manifest lagged a version on v1.5.1 and v1.5.2 — twice
  misdiagnosed as an npm ordering bug. The runbook now syncs explicitly and
  re-runs the suite after the bump, where the parity tests catch it.

## [1.5.2] — 2026-07-26

Security-hardening release. No behaviour changes to pooling, rotation or
failover; findings came from a full security review of the package.

- **Added: plaintext token files are checked, not trusted.** `oauthTokenFile`
  is now inspected on first use and warns (once per process) when the file is
  group- or world-accessible. The docs always said `chmod 600`; nothing
  verified it, so a world-readable Claude credential was consumed in silence.
  Advisory only — it never blocks a launch, because the credential still works
  and turning a hygiene problem into an outage would be the wrong trade.
- **Changed: the agent-install URL in the README is pinned to a release tag**
  instead of `master`. What someone's assistant reads — and therefore executes
  — is now fixed at a chosen version rather than whatever the branch says that
  day. The `version` hook rewrites the tag automatically, with a test pinning
  it to `package.json`, so it cannot drift.
- **Changed: removed the last two shell-string spawns.** The macOS launchd
  reload in `scripts/setup.mjs` and `scripts/cli.mjs` used
  `/bin/sh -c "launchctl … \"${file}\""`; both are now direct `spawnSync`
  calls with argument arrays. Not exploitable before (paths are ours), but it
  removes the quoting/injection surface entirely and drops two of the
  `dangerous_exec` findings on the ClawHub audit page.
- **Added: `SECURITY.md`** — disclosure policy, exactly how credentials are
  handled, and a table documenting every remaining process-spawn callsite and
  why it exists.
- **Added: `tests/security-posture.test.ts`** — turns the public security
  claims into build failures if the code stops backing them: the documented
  `CLEAR_ENV` count must match the real list, dependencies must stay empty, no
  shell-string spawns may reappear, and the README tag must match the version.
  (This test found the second `/bin/sh` callsite the manual review missed.)

## [1.5.1] — 2026-07-25

- **Added: Claude Opus 5 (`claude-opus-5`, released 24 Jul 2026) as a known
  model spec** — 1M context window, 128k max output, plus the `opus-5` CLI
  alias. The dynamic catalog mirror already surfaced the id automatically;
  this upgrades it from the conservative 200k-context fallback to its real
  specs.

## [1.5.0] — 2026-07-23

- **Added: live usage-percent readout in `explain`.** Each account's RIGHT NOW
  entry now shows how full its rate windows actually are — e.g.
  `usage: weekly 12% (resets ~3d) · 5-hour 4% (resets ~2h)` — using the SAME
  liveness rules the rotation logic acts on (`summarizeWindowUsage` in
  health.ts): a passed reset voids the previous cycle's number, reset-less
  windows age out at the pool's staleness horizon, and model-scoped rejection
  markers stay out of the usage line (they already surface via the verdict).
  Accounts with no live utilization telemetry say so honestly
  (`usage: no live telemetry`) rather than showing stale numbers.

## [1.4.2] — 2026-07-21

- **Fixed: mid-conversation pool rotation no longer knocks the turn off
  Claude entirely.** When rotation landed mid-conversation, the Claude CLI
  session being resumed lived in the previous account's config dir, so the
  resume failed with `session_expired` — and because the backend config set
  `reseedFromRawTranscriptWhenUncompacted: false`, the gateway had no
  pre-built history prompt and skipped its fresh-session retry, cascading
  the turn down the model-fallback chain past every pooled Claude rung to
  the next provider (observed live 2026-07-21: four rungs "expired" in 8
  seconds, turn served by OpenAI). The flag is now `true`, matching the
  bundled `claude-cli` backend: a failed resume reseeds a fresh session from
  OpenClaw's sanitized, char-bounded session history and the conversation
  stays on the pooled account. The flag had been disabled (ce63bc9) to stop
  raw stream JSON being replayed as history — a pollution whose actual
  source was fixed separately by the `jsonlDialect` declaration — so
  re-enabling carries none of the original risk. Backend config flags are
  now pinned by regression tests (`tests/backend-config.test.ts`).

## [1.4.1] — 2026-07-20

- Docs: the "Set up a second account" section now leads with
  `multi-clawd setup` + `multi-clawd login` (and explains what `login` does
  per account shape), replacing a stale wizard invocation that still pointed
  at the pre-registry `~/.openclaw/extensions/…` path.

## [1.4.0] — 2026-07-20

- **`multi-clawd login <account>`** — set up or re-auth any configured
  account's Claude sign-in without remembering environment incantations. It
  launches the right flow for what the account IS (native → `claude auth
  login` against the default dir/keychain; isolated dir → the same inside
  that dir, created 0700 if missing; secret-ref/token-file accounts →
  `claude setup-token`, with a throwaway scratch dir when the account has no
  dir so the default login is never disturbed), then verifies: shows **which
  email** is signed in (no more wrong-account mix-ups), checks the token file
  landed (and chmods it 600), or reminds where the token goes. The human does
  the OAuth; the CLI never captures, stores, or prints a token value.
  `multi-clawd login` with no argument lists the accounts in plain English.
- Wizard and README now point at `login` as the easy path for the sign-in step.

## [1.3.1] — 2026-07-20

- **README restructured around the CLI.** A Quick start now leads the page:
  `npm i -g` once, then `multi-clawd update / setup / explain / doctor` — the
  whole lifecycle in five lines, with the 3-step account/pool picture up top
  instead of buried mid-page. Docs-only release.

## [1.3.0] — 2026-07-20

- **`multi-clawd explain`** — your whole setup in plain English: what each
  account actually is (native login / isolated dir / secret-ref token — the
  reference itself is never printed), how the pool decides, every fallback
  rung annotated with what it means (pool hop, tier drop, pool bypass,
  leaves-Claude), and live health right now (near-limit / exhausted with
  human reset times, rotation state).

## [1.2.3] — 2026-07-20

Wizard safety, covering an update that overwrote a working account:

- **Existing accounts are protected.** When the second-account id already
  exists, the wizard shows what's configured and defaults to **keeping its
  credentials and config unchanged** — pressing Enter through the prompts can
  no longer replace a working account with placeholder defaults. Declining
  the keep prefills every prompt from the existing entry.
- **Secret references are sanity-checked at input.** A bare word (not
  URI-like, e.g. not `op://Vault/Item/field`) is challenged with a
  default-No confirmation instead of silently accepted.

## [1.2.2] — 2026-07-20

The watchdog gets a permanent home. Fleet run of `update` revealed that
OpenClaw regenerates the npm install directory on EVERY update — so any
scheduler unit pointing into it orphans again on each update, forever.

- **Stable watchdog launcher**: units now point at
  `~/.openclaw/state/multi-clawd/watchdog-launcher.mjs` — a tiny
  self-contained script (node built-ins only) that resolves the CURRENT
  install at runtime and runs its watchdog. Installs can move freely; the
  unit never breaks again. Fail-safe: no install found → clean exit.
- **`update` self-heals the unit**: after installing, any watchdog unit whose
  target is missing OR points into the npm install dir is automatically moved
  to the launcher (and the launcher content refreshed). No more
  "run setup to repair" for this class.
- **Wizard detects fragile-but-working units** (target inside the npm install
  dir) and offers the move before they break; **doctor warns** on them.

## [1.2.1] — 2026-07-20

Fixes from end-to-end validation of `npx … update`:

- **Watchdog repoint targets the installed plugin, never the npx cache.** Run
  via `npx`, the wizard's own directory is the ephemeral npx cache — pointing
  a scheduled unit there breaks on the next cache clean. The target is now
  resolved install-aware (installed plugin first, `__dirname` only for a
  source checkout with no install).
- **The post-doctor repair hint uses the npx-form command** — `multi-clawd
  setup` is only on PATH after a global install; `npx @drakon-systems/multi-clawd
  setup` works for everyone.

## [1.2.0] — 2026-07-20

- **`multi-clawd` CLI** (npm `bin`): `npx @drakon-systems/multi-clawd <cmd>` —
  or a bare `multi-clawd <cmd>` after `npm i -g`. Commands: `setup` (wizard),
  `doctor`, `version`, and the new **`update`** — one command that checks the
  registry, runs the openclaw install with the right flags (nobody types
  `--pin --force` again), offers the gateway restart, and finishes with a
  doctor health check. Never downgrades; degrades gracefully offline.

## [1.1.0] — 2026-07-20

The setup wizard now owns the eviction watchdog:

- **Wizard schedules the watchdog** (launchd on macOS, systemd user timer on
  Linux) pointing at the current install, and — the important half — **detects
  an orphaned unit** whose target script no longer exists (the classic case: a
  path install replaced by a registry install deletes the old directory out
  from under the unit) and offers to repoint it. Re-running the wizard after
  any migration repairs the watchdog.
- **doctor verifies the watchdog's target**, not just that a unit is
  scheduled: a unit firing every 5 minutes against a missing script is now a
  loud ❌ with the exact repoint path, instead of a silent dead safety net.
  Deliberately self-contained so it still works when the install itself is
  what went missing. Backup files (`*.bak-*`) are never flagged or "repaired".

## [1.0.1] — 2026-07-20

Fixes from the first real registry-install migration:

- **`openclaw` peer marked optional** (`peerDependenciesMeta`) so npm no longer
  auto-installs a full nested copy of the host runtime into the plugin's
  `node_modules`. Proven safe live: the gateway provides the module to
  registry installs (verified by serving a real pool turn with the nested copy
  removed).
- **doctor finds registry installs.** The install check now resolves
  `~/.openclaw/npm/projects/…/@drakon-systems/multi-clawd` as well as the
  classic `~/.openclaw/extensions/multi-clawd` path install (which still wins
  when both exist), instead of reporting ❌ on the recommended install method.

## [1.0.0] — 2026-07-20

First public npm release. Everything in 0.2–0.3.7 — the pooled backend with
proactive near-limit rotation, reactive model-limit capture, reset-aware
staleness, tier degradation, login-health probes, the eviction watchdog, and
the doctor's pool-bypass audits — plus:

### Changed
- **Packaged for npm distribution.** The package is now
  `@drakon-systems/multi-clawd` (scoped, public) and installs straight from the
  registry: `openclaw plugins install @drakon-systems/multi-clawd --pin` — no
  clone, no build step.
- **`openclaw` is now a peer dependency (`>=2026.6`), not a bundled dependency.**
  The host gateway provides it, so installs no longer pull a full pinned copy of
  the runtime into every consumer's `node_modules`. Retained as a devDependency
  so the source repo still builds and tests.

### Added
- **Interactive setup wizard** (`npm run setup` / `scripts/setup.mjs`). Walks a
  user through the standard multi-account shape — main native account, second
  account in its own isolated config dir, token via secret-manager ref / token
  file / dir login, failover pool — and merges the result into
  `openclaw.json` non-destructively (backup first, accounts merged by id, an
  existing pool never overwritten, re-runs are no-ops). `--dry-run` previews.
  The wizard never sees, stores, or prints a token value.

### Fixed
- **Headless tool lockout under a `full` exec policy.** Core injects
  `--permission-mode bypassPermissions` only for the bundled `claude-cli`
  backend (by provider id), so a pool launch booted default-deny and every host
  tool call died against an unanswerable approval prompt. The backend now mirrors
  core — but derives the flag from the live `tools.exec.mode`, injecting bypass
  **only** under `full`, so a host on a stricter policy is never silently
  overridden.

## [0.3.7] — 2026-07-18
- Reset-aware per-window staleness: reset-bearing windows bind until their own
  reset (8-day cap + clock-skew alarm), reset-less windows keep TTL/decay, and
  `no_data` derives from live evidence rather than a blanket freshness gate.
  Model-scoped windows age by their own TTL, never truncated by an aggressive
  pool `staleAfterMs`. Model ids canonicalised on write and read.

## [0.3.6] — 2026-07-18
- Reactive rate-limit capture: the shim writes model-scoped rejected windows
  (`model:<canonical>`) from genuine 429 limit errors, and health is model-aware
  — exhausted-for-fable no longer blocks opus on the same account.

## [0.3.5] — 2026-07-17
- Tier-aware degradation (`pool.degrade.ladder`), never-degrade pins, and
  single-account pools. Enforced via shim argv rewrite.

## [0.3.0] — 2026-07-16
- `oauthTokenRef` secret-provider token resolution, sticky rotation, login-health
  probes with heartbeat alerts, turn-safe eviction watchdog, and `doctor`.

## [0.2.0] — 2026-07-15
- Pooled backend: one backend id fronting several accounts with proactive
  near-limit rotation, native (keychain) accounts, a future-proof model catalog,
  and the eviction watchdog.

[1.4.1]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v1.3.1...v1.4.0
[1.3.1]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v1.2.3...v1.3.0
[1.2.3]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v1.2.2...v1.2.3
[1.2.2]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Drakon-Systems-Ltd/multi-clawd/compare/v0.3.7...v1.0.0
[0.3.7]: https://github.com/Drakon-Systems-Ltd/multi-clawd/releases/tag/v0.3.7
[0.3.6]: https://github.com/Drakon-Systems-Ltd/multi-clawd/releases/tag/v0.3.6
[0.3.5]: https://github.com/Drakon-Systems-Ltd/multi-clawd/releases/tag/v0.3.5
[0.3.0]: https://github.com/Drakon-Systems-Ltd/multi-clawd/releases/tag/v0.3.0
[0.2.0]: https://github.com/Drakon-Systems-Ltd/multi-clawd/releases/tag/v0.2.0
