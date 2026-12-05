import { appendFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Stand-in for the claude CLI in the #221 tests only. It never talks to a
// provider and reads no credential. Separate from fake-claude.mjs on purpose:
// that fixture is shared by other suites and is left exactly as it is.
//
// Controls (all optional):
//   MC221_REFUSE_FOR_ACCOUNT  comma list of MULTI_CLAWD_ACCOUNT_ID values that
//                             are refused; every other account serves the turn.
//   MC221_LIMIT_FOR_ACCOUNT   comma list of account ids whose turn meets a spent
//                             model window (the #19 limit shape) instead of
//                             being served or refused for the organisation.
//   MC221_TEXT                the refusal wording (default: the org-disabled
//                             message of the public 2.1.333 build).
//   MC221_KIND                the typed `error` kind on the notice (default
//                             `oauth_org_not_allowed`; empty string omits it).
//   MC221_QUOTE=1             serve the turn, QUOTING the wording in ordinary
//                             model output and in the successful result.
//   MC221_LINGER_MS           after the refusal is written, keep running this
//                             long (the CLI's own shutdown work) before exit.
//   MC221_DONE_FILE           written just before exit, so a test can tell the
//                             process ran to its natural end.
//
// Record shapes follow tests/fixtures/cli-not-logged-in.jsonl, which was
// captured from the CLI refusing a login: a `<synthetic>` assistant notice
// flagged `is_api_error_message` with a typed top-level `error`, then a result
// with `subtype: "success"`, `is_error: true` and `terminal_reason:
// "api_error"` carrying the same text. The organisation refusal itself is
// reconstructed in that envelope; it was not captured live.

const DEFAULT_TEXT =
  "Your organization has disabled Claude subscription access for Claude Code · " +
  "Use an Anthropic API key instead, or ask your admin to enable access";

const account = process.env.MULTI_CLAWD_ACCOUNT_ID ?? "";
const text = process.env.MC221_TEXT ?? DEFAULT_TEXT;
const kind = process.env.MC221_KIND ?? "oauth_org_not_allowed";
const refused = (process.env.MC221_REFUSE_FOR_ACCOUNT ?? "").split(",").filter(Boolean).includes(account);

const limited = (process.env.MC221_LIMIT_FOR_ACCOUNT ?? "").split(",").filter(Boolean).includes(account);

function emit(record) {
  process.stdout.write(JSON.stringify(record) + "\n");
}

// Like the real CLI, a resumed launch appends the incoming user message to the
// transcript in ITS OWN config dir before any request is made.
const resumeIdx = process.argv.indexOf("--resume");
if (resumeIdx >= 0 && process.env.CLAUDE_CONFIG_DIR) {
  const id = process.argv[resumeIdx + 1];
  const projects = join(process.env.CLAUDE_CONFIG_DIR, "projects");
  const sub = existsSync(projects)
    ? readdirSync(projects).find((d) => existsSync(join(projects, d, `${id}.jsonl`)))
    : undefined;
  if (!sub) {
    process.stderr.write(`No conversation found with session ID: ${id}\n`);
    process.exit(1);
  }
  appendFileSync(join(projects, sub, `${id}.jsonl`), JSON.stringify({ type: "user", by: account }) + "\n");
}

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
});
process.stdin.on("end", async () => {
  emit({ type: "system", subtype: "init", session_id: "s1" });

  if (limited) {
    emit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "You've reached your Fable 5 limit. /model to switch models.",
      session_id: "s1",
    });
    process.exit(1);
  }

  if (refused) {
    emit({
      type: "assistant",
      message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] },
      ...(kind ? { error: kind } : {}),
      is_api_error_message: true,
      session_id: "s1",
    });
    emit({
      type: "result",
      subtype: "success",
      is_error: true,
      terminal_reason: "api_error",
      result: text,
      session_id: "s1",
    });
    const lingerMs = Number(process.env.MC221_LINGER_MS ?? "0");
    if (lingerMs > 0) await new Promise((resolve) => setTimeout(resolve, lingerMs));
    if (process.env.MC221_DONE_FILE) writeFileSync(process.env.MC221_DONE_FILE, `done ${account}\n`);
    process.exit(1);
  }

  const prompt = stdin.trim();
  const quoted = process.env.MC221_QUOTE === "1";
  emit({
    type: "assistant",
    message: {
      model: "claude-fable-5-1",
      role: "assistant",
      content: [{ type: "text", text: quoted ? `The CLI printed: "${text}"` : `echo: ${prompt}` }],
    },
    session_id: "s1",
  });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    result: quoted ? `That message means: ${text}` : prompt,
    served_by: account,
    config_dir: process.env.CLAUDE_CONFIG_DIR ?? null,
    session_id: "s1",
  });
  if (process.env.MC221_DONE_FILE) writeFileSync(process.env.MC221_DONE_FILE, `done ${account}\n`);
  process.exit(0);
});
