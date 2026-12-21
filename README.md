# Lane Manager

Multi-lane orchestrator for concurrent Claude Agent SDK sessions. Lane Manager tiles independent Claude Code agent sessions side by side in a single terminal UI. Each lane is its own long-lived session with its own working directory, system prompt, conversation history, and the full Claude Code tool set. Sessions are created and driven through the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`).

Lanes authenticate the same way your Claude Code does: a logged-in `claude` CLI (subscription) or an `ANTHROPIC_API_KEY` if that is how your setup works.

It feels like having two or three Claude Code chat windows tiled next to each other.

## How it works

- **One Agent SDK session per lane.** Each lane calls `query()` from `@anthropic-ai/claude-agent-sdk` in streaming input mode. The session stays alive across turns, so each lane keeps its own conversation context.
- **Real concurrency.** Lanes run independently. You can have one lane refactoring in repo A while another researches in repo B.
- **Full Claude Code capability.** Lanes load your user and project settings, so file tools, Bash, Grep, MCP servers, skills, and CLAUDE.md all work per lane.
- **Lane lifecycle.** Create, focus, pause, resume, kill, and bridge context between lanes. `/bridge` injects a finding from one lane into another as a new message.
- **Session persistence.** Lane metadata (name, cwd, tokens, message log) auto-saves to `~/.lane-manager/`. Conversation state lives in Claude Code's own session store. A restored lane resumes by session id once it has completed at least one turn; before that it starts fresh.
- **Token and cost tracking.** The status bar shows total input and output tokens plus cost across lanes; `/status` adds cache read/write figures.
- **Ink TUI.** Panes are React components rendered with Ink. Each pane shows the most recent messages that fit its height.

## Permissions

By default a lane runs with Claude Code's normal permission rules. In this headless mode, tool calls that would need an interactive prompt are denied unless your Claude Code settings already allow them.

`/new <name> --bypass` starts a lane with all permission checks disabled (the SDK's `bypassPermissions` mode, equivalent to `claude --dangerously-skip-permissions`). The lane can then edit files and run commands in its working directory without asking. Only use it in directories where you accept that.

## Requirements

- Node.js 20 or newer
- Claude Code auth on the machine: log in once with the `claude` CLI, or set `ANTHROPIC_API_KEY`. The SDK ships its own Claude Code runtime, so the CLI itself is not required to run lanes.

## Install

```bash
git clone https://github.com/blakestone-x/lane-manager.git
cd lane-manager
npm run setup   # npm install + npm run build + npm link
```

`npm run setup` symlinks two global commands: `lane-manager` and the short alias `lm`.

If you prefer not to link globally:

```bash
npm install
npm run build
```

## Run

Once linked:

```bash
lm                    # launch the TUI
lm --help             # options
lm --list             # show saved lanes and exit
lm --list --usage     # review saved token and cost counters per lane
lm --list --json      # inspect saved metadata without starting agents
lm --check-template api  # confirm the template directory without starting a lane
lm --model opus       # override default model alias for new lanes
```

The CLI takes options only. Quote multiword values, e.g. `lm --list --find "Demo Project"`
or `lm --check-template "API Review"`. Extra words now stop the command rather
than silently shortening the search or template name. Both `--model` and
`--claude-bin` reject blank or dash-prefixed values so a missing argument
can't consume `--list` or `--no-restore`. Use a path like `./-custom` for
an executable whose name starts with a dash.

`lm --list --json` returns `{lanes, skipped}`. Each lane includes `name`, `cwd`,
`lastActivity` (Unix milliseconds or `null`), and `restore` (`resume` or `fresh`).
This is the saved restore plan, not a live status check or proof the session
still exists. Saved activity stamps come from lane creation or a transcript
append (including queued or failed input attempts and system messages), not
file modification time or proof of agent work. A quiet restore keeps a
missing activity timestamp unknown. For each lane ID, list and restore prefer the valid autosave
named exactly `<lane-id>.json` with that same ID inside it. If that file is
missing or invalid, they use the first valid copy in filename order. They
do not guess which backup is newest. Copies with the same ID count toward
`skipped`, as do unreadable files, missing basic metadata (including a
blank lane ID) and malformed message logs.
Saved `model` and `systemPrompt` values are optional. If either is present
but not a string, restore skips that copy rather than dropping the setting.
A save that would resume with a non-string or whitespace-only session ID is
skipped before comparing copies. Missing IDs still start fresh.
Saved JSON can use UTF-8 with or without a byte-order mark. Invalid UTF-8 or
a damaged log won't block a valid copy with the same lane ID. Distinct lanes
can share a name. See [Pausing the right pane](#pausing-the-right-pane).
Listing does not create storage or start an agent.

For a portable handoff without per-lane data, use `lm --list --summary --json`.
It reports the whole saved restore plan without names, paths, IDs, prompts,
messages or usage counters. The version 1 JSON is shaped like this:

```json
{"schemaVersion":1,"source":"lane-manager","kind":"saved-lane-summary","total":2,"fresh":1,"resume":1,"skipped":0}
```

`total` counts unique restorable saves; intentionally stopped lanes are
excluded. `fresh` and `resume` describe the planned restore, not live status
or whether a saved session can still reconnect. `skipped` counts problematic
files using the same rules as the detailed list. An unreadable inventory
exits nonzero without producing JSON; a missing inventory yields zero counts.
Summary mode does not accept filters or per-lane options.

Before restoring, add `--explain-skips` to see why files were skipped:
a duplicate is an extra valid copy of a lane ID, invalid means
UTF-8, JSON, or saved lane validation failed, and unreadable means the file
could not be read. These counts go only to stderr and contain no names,
paths, or disk errors. The version 1 JSON, exit behavior, and restore plan
remain the same. No warning is printed if no files were skipped.

To spot lanes that would start without their previous session, run
`lm --list --restore-mode fresh`. Use `resume` instead for lanes that would
attempt to reconnect. This only filters the displayed list, after duplicate
IDs are resolved. It works with `--json` and `--usage`; filtered-out lanes
do not count toward `skipped`.

To find work by lane name or working directory, run
`lm --list --find "api.v1" --recent 3`. The search matches a literal substring
ignoring case, so the dot isn't a wildcard. It never searches prompts,
messages or session IDs. You can combine it with `--restore-mode`, `--usage`
and `--json`. Both filters apply after duplicate IDs are resolved and before
the recent limit. For text starting with a dash, use `lm --list --find=-term`
so a missing search value cannot silently consume the next flag.

To find the three most recent lanes marked for resume, use
`lm --list --restore-mode resume --recent 3`. The positive count applies
after filtering. Newest saved activity comes first. Missing or invalid timestamps
come last and appear as `null` in JSON. Only nonnegative whole milliseconds
within JavaScript’s Date range count, including zero. Ties keep filename
order. This works with `--usage` and
`--json` and doesn't change which lanes restore or how many files were skipped.

When two lanes share a name and directory, run
`lm --list --find Review --details` to see the exact lane ID, restore plan
and last saved activity (UTC, or `?` if unknown) under each matching lane.
Use `--recent 3` to show only the newest three. With `--json`, `--details`
adds only `id` because restore and activity are already included. This is
the local lane ID, not the Claude session ID.

Before restoring saved lanes after moving or deleting projects, run
`lm --list --check-cwd`. It checks only displayed lanes, after filtering and
`--recent`. New lanes save an absolute working directory, so this check and
restore keep using the folder chosen at creation even if you run Lane
Manager from elsewhere. Older saves containing a relative directory still
use the calling folder; Lane Manager cannot infer their original location.
With `--json`, each row gets a `cwdStatus` of
`directory`, `missing`, `not-directory`, or `unavailable` (the path could
not be inspected). The command still prints the complete report and exits
1 if any displayed directory does not pass. An empty selection exits 0;
skipped saves are reported separately. This check does not start an agent
or guarantee the agent can use the directory.

Add `--usage` to either list mode to compare saved counters before restoring.
`lm --list --usage --json` adds a `usage` object to each lane with `input`,
`output`, `cacheRead`, `cacheWrite` (tokens) and `costUsd`. Missing or invalid
counters appear as `?` in text and `null` in JSON. These are local snapshots
of Lane Manager’s counters, not live usage, remaining credits or a bill.
In a running lane, the live totals include only known usage and may omit
earlier usage. In saved usage, a restored lane's missing cumulative
counters stay unknown even after later turns: new measurements cannot
reconstruct that history. Known saved counters keep accumulating.

Without the link:

```bash
npm run launch        # builds, then launches
npm run dev           # tsx, no build step
npm start             # runs dist/index.js directly
```

### Desktop shortcut (Windows)

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-desktop-shortcut.ps1
```

Drops "Lane Manager.lnk" on your Desktop; double-click to launch via `scripts\launch.bat`.

### One-shot launchers

- Windows: `scripts\launch.bat`
- macOS/Linux: `bash scripts/launch.sh`

From another project, use the full launcher path, for example
`bash ~/code/lane-manager/scripts/launch.sh --check-template docs`.
The launcher builds in the package directory if needed, but relative template
paths and the default working directory use the folder you launched from
when creating a lane. The resulting lane saves that directory as an
absolute path for future restores.

## Using the UI

- Panes are tiled left to right. The focused pane has a double border and an active input.
- **Tab** / **Ctrl+N** cycle focus forward; **Shift+Tab** / **Ctrl+P** cycle backward.
- Type a message inside the focused pane's input and press **Enter** to send.
- Press **/** (with an empty pane input) to open the command bar at the bottom; **ESC** cancels command entry. Back in lane mode, **ESC** dismisses the command notice without clearing lane drafts. A slash-prefixed draft in a lane (for example, a pasted absolute path) is sent as lane input, not run as a local command.
- When there are more lanes than panes that fit, cycling focus scrolls the visible window.

## Commands

| Command | Description |
|---|---|
| `/new <name> [cwd] [--template <name>] [--model <alias>] [--bypass]` | Spawn a new lane |
| `/switch <name>` or `/switch --id <id>` (alias: `/focus`) | Focus a different lane |
| `/list` (or `/ls`) | List all lanes |
| `/kill <name>` or `/kill --id <id>` | Stop and remove one lane |
| `/pause [name]`, `/pause --id <id>` | Pause a lane (default: focused) |
| `/resume [name]`, `/resume --id <id>` | Resume a paused lane (default: focused) |
| `/bridge <from> <to> <msg>` | Inject context from one lane into another |
| `/send <name> <msg>` | Send message to a specific lane |
| `/status` | Overview of all lanes + tokens + cost |
| `/templates` | List your lane templates |
| `/restore` | Restore all saved lanes |
| `/help` | Show help |
| `/quit [--discard]` or `/exit [--discard]` | Shut down all lanes and exit; require `--discard` while inputs are queued, history is unsaved, or a stop is unconfirmed |

In the command bar, put double quotes around a working directory with spaces:
`/new docs "~/My Projects/docs"` or `/new docs "C:\Work Files\Docs" --model sonnet`.
Backslashes are literal. Put the one-word lane name before any options.
If a directory starts with a dash, quote it or use `./` so it isn't read as
an option: `/new docs ./-draft`. Unknown options stop the command before
a lane starts.
Quote template names containing spaces or starting with a dash, e.g.
`/new docs --template "API review"`. Missing template or model values
stop the command before a lane starts.

Use one lane name at a time for `/switch`, `/kill`, `/pause` and `/resume`.
If saved lanes share a name or a name matches another lane’s ID,
`/switch` and `/focus` leave the current pane focused. Check `/list` and
use `/switch --id <id>`.

For example, `/kill api docs` stops neither lane. `/restore` takes no arguments:
`/restore api` shows usage instead of starting every saved lane.

If a name matches two lanes or another lane’s ID, `/send` and `/bridge`
stop without routing the message. Check the working directories in `/list`,
then use `/send --id review-123 check the diff` or
`/bridge --ids api-456 review-123 check the diff`. Replace the example IDs
with the local lane IDs. With `--ids`, both ends must be exact IDs.
The first argument `--id` for `/send` or `--ids` for `/bridge` is reserved;
address a lane named like that by its ID.

### Pausing the right pane

If `/new` itself reports a startup error, the failed attempt leaves no lane
or save. After fixing the launch problem, run `/new` again.

If a saved lane fails to start during startup or `/restore`, other lanes still
open. The notice reports how many failed, and their saves stay intact so you
can retry with `/restore` after fixing the launch problem.

Startup and `/restore` also report unreadable or invalid save files
without stopping healthy lanes from opening. Those files are left untouched.
Use `lm --list --summary --json --explain-skips` to inspect the counts, then
repair the saves locally before retrying. Valid duplicate copies and stopped
lanes aren't reported as restore failures.

If two restored lanes share a name, use **Tab** to focus the one you want,
then run `/pause` or `/resume` **without a name**.
If a target is ambiguous, neither lane changes. Use the exact ID from
`/list`, for example `/pause --id review-123` or `/resume --id review-123`.

The [offline test](https://github.com/blakestone-x/lane-manager/blob/62f2d68b9e6d19ffe547742e5cc51876f5f69e8b/scripts/test-focus.mjs#L8-L37)
restores two `review` lanes (IDs `a` and `b`) and `docs` (ID `c`), then focuses `b`.
Before the [fix](https://github.com/blakestone-x/lane-manager/commit/62f2d68b9e6d19ffe547742e5cc51876f5f69e8b),
both commands looked up `review` and hit the first match, `a`. Now they use
the focused ID, `b`. Explicit `/pause docs` and `/resume docs` still target `c`.

When `/resume` needs to restart an exited session but cannot start it,
the lane stays open in error. Fix the launch problem and retry `/resume`
on the same lane.

A resumed lane can still show **running** until its interrupted turn
finishes. If a turn reports an error while the lane is paused, the pane
keeps the turn diagnostic, but the queue remains paused until you resume.
If the session stream ends unexpectedly without reporting a result or a
reader error for the current turn, the transcript marks that interruption.
Lane Manager does not resend the in-flight input; check the history before
deciding whether to send it again. Inputs still in the local queue are
unchanged. The notice does not prove whether the worker received, acted on,
or completed the interrupted input.

Run `npm run build && node --test scripts/test-focus.mjs` after installing dependencies.
Verified on Linux with lane startup, pause and resume stubbed out. This checks
command routing, not Windows input or live agent behavior. [CI built the fix on Node 20 and 22](https://github.com/blakestone-x/lane-manager/actions/runs/49110863410)
but did not run the test.

### Interrupted autosaves

Lane Manager writes each update to a temporary file before replacing the
saved lane. If a write fails (for example, the disk fills up), the previous
snapshot remains available to `lm --list` and restore. Changes since that
snapshot may be lost. The terminal warns when a lane's latest autosave
failed and clears that lane's warning after a later successful save. Plain
`/quit` and `/exit` wait for the current local saves and retry failed lanes
without sending a message. If history still cannot be saved, the terminal
stays open. Fix storage and retry, or use `--discard` to leave even if the
saved copy is stale. This is not a checkpoint guarantee on Ctrl+C, OS
signals or a crash. Listing and restore ignore leftover `.tmp` files.

### Stopping a lane across restarts

If two lanes share a name, `/kill review` and `/rm review` stop neither.
The same applies when one lane’s ID matches another lane’s name. Run
`/list` in the command bar, match the working directory to its lane ID
(e.g. `id=b`), then use `/kill --id b`. This takes the exact lane ID,
not a session ID, and never falls back to a name.

Unlike `/quit`, a successful `/kill` (or `/rm`) excludes that lane ID from
`/restore`, automatic restore and `--list`, even if another copy appears later.
Lane Manager records the stop in `~/.lane-manager/lanes/.stopped/` before
removing the matching primary save. Backup files stay on disk. Other lanes
with the same name but different IDs are unaffected. Stopped copies don't
count as invalid files in `--list`.

If the stop can't be saved, the lane stays stopped in this app but may
return on restart. Repair lane storage and retry `/kill --id <id>` in the
same app before quitting. Plain `/quit` and `/exit` stay open while a stop
is still saving or failed; they do not retry the stop for you. If you choose
`--discard` instead, a lane without a saved stop can reopen on restart.
`Saved stop for <id>` confirms the retry recorded
the stop without starting or stopping another worker. If you already quit,
`lm --no-restore` starts without reopening saved lanes.

## Templates

Templates are user-defined shortcuts for lanes you spawn often. Save a JSON array as UTF-8 (with or without a BOM) in `~/.lane-manager/templates.json`:

```json
[
  {
    "name": "api",
    "cwd": "~/code/api-server",
    "systemPrompt": "You are working on the API server. Keep changes small and typed.",
    "description": "API server repo"
  },
  {
    "name": "docs",
    "cwd": "~/code/docs-site",
    "description": "Documentation site"
  }
]
```

`name` and `cwd` are required; `systemPrompt` and `description` are optional. `/templates` shows the directory when the description is missing, blank, or not a string. `~` expands to your home directory. Then `/new work --template api` starts a lane in that repo with that system prompt.

Before starting a lane, run `lm --check-template api` from the directory where
you plan to launch Lane Manager. It shows the resolved directory and whether a
system prompt is set, without printing the prompt. No lanes start or resume.
Relative paths resolve from the launch directory. The check exits nonzero for
a missing or duplicate template, a non-string prompt, or a missing or unusable
directory path. It doesn't test agent access or write permissions.

For scripts, `lm --check-template api --json` prints only the absolute path
and a boolean indicating a nonempty system prompt, for example
`{"cwd":"/projects/api","hasPrompt":true}`. A failed check leaves stdout
empty and writes the reason to stderr. Check the exit code before parsing.

`/new` also rejects duplicate template names and non-string system prompts
before starting a lane. You can still supply a different working directory.

Edit the file while Lane Manager is running. Both `/templates` and
`/new <name> --template <template>` read it again on each use. Existing
lanes keep their original settings.

## Example

Spin up a research lane and an implementation lane on different repos:

```
/new research ~/code/docs-site
/new api ~/code/api-server
(focus api pane)
wire up a new /api/health route and return {ok:true,ts}
(focus research pane)
read the middleware docs and summarize how request logging works
```

For `/send`, **Sent** means the lane's session accepted the input, not that
the agent replied or finished. **Queued** means Lane Manager kept the message
in memory until the open lane can accept it. New inputs wait behind older
inputs still in that lane's queue. A paused lane keeps accepting inputs into
that queue without restarting an exited session. If an explicit resume
fails, later inputs stay queued until you retry resume successfully.
An immediate rejection is reported as a
failed send; a rejected queued input is not retried automatically. If a send
cannot restart an exited session, that send is not queued for a future retry.
Queuing is not durable across lane or app shutdown. If inputs are still in
Lane Manager's queue, `/quit` and `/exit` show a count and keep the app open.
Resume or wait for the queue to drain, or explicitly use `--discard`. This
only checks undispatched inputs, not running turns or unsent pane drafts.
Ctrl+C and system signals still exit without this check.
When a message typed in a pane cannot be sent, the pane keeps the draft
and shows a notice so you can check the lane before retrying.

For `/bridge`, **Bridged** means the receiving session accepted the input,
while **Queued bridge** means it is waiting in that lane's memory queue.

Neither proves the receiving agent read it, replied, or finished work.

Both `/send` and `/bridge` preserve spacing inside the message. For example,
`/send docs Compare "a  b" with "a b"` keeps the two strings distinct.

Bridge a finding:

```
/bridge research api "Request logging wraps every handler; new routes get it for free"
```

### Provider-reported lane limits

If the Claude Agent SDK emits a subscription limit warning or rejection,
the focused lane's footer shows the notice beside its pending-input count.
Switch lanes to inspect their own notices. Missing scope, reset or usage
stays unknown. The footer prioritizes non-expired rejections over warnings
and notes if other bucket notices exist. An explicit allowed event clears
only the matching known bucket; unknown-scope signals do not clear other
notices. Once the reported reset time passes, the notice is marked stale,
not ready.

This is a local observation, not a quota dashboard or a guarantee that
the SDK sends an event. It does not change how inputs are dispatched,
retry anything, switch accounts, or mark a saved handoff fresh. Notices
are not written into transcripts or saves; a newly started worker has
no saved rate-limit evidence.

## Architecture

- `src/claude-session.ts` wraps one Agent SDK `query()` call per lane: streaming input for multi-turn, and maps SDK messages (assistant text, tool use, tool results, per-turn usage) onto a small event protocol
- `src/lane.ts` is one lane: session lifecycle, status machine, display history, token totals, pending input queue
- `src/lane-manager.ts` is the central registry: create, kill, pause, resume, bridge, restore
- `src/commands/handler.ts` parses slash commands
- `src/ui/app.tsx` is the Ink app shell: side-by-side panes and the command bar
- `src/ui/lane-pane.tsx` renders one chat column (header, history, input)
- `src/ui/status-bar.tsx` renders status, tokens, and the help line
- `src/templates.ts` loads user templates from `~/.lane-manager/templates.json`
- `src/config.ts` handles global config and on-disk persistence of lane metadata

## Config

- `LANE_MANAGER_MODEL` sets the default model alias (e.g. `sonnet`, `opus`). `--model` overrides it.
- `CLAUDE_BIN` (or `--claude-bin`) optionally points the SDK at a specific Claude Code executable instead of its bundled runtime.
- Saved lanes live at `~/.lane-manager/lanes/*.json`.
- Each lane's conversation state is owned by Claude Code under its own session store (`~/.claude/projects/...`) and resumed by its stored session id.

## Testing

Run the offline tests with `npm run build && node --test scripts/test-list.mjs scripts/test-templates.mjs scripts/test-check-template.mjs scripts/test-focus.mjs scripts/test-new.mjs scripts/test-stop.mjs scripts/test-messages.mjs`.
They use synthetic saved lanes in temporary home directories.

Two live smoke tests exercise the session layer end to end and spend real tokens:

```bash
npm run build
npm run smoke   # one-turn session test, then a multi-turn memory test
```

They need working Claude Code auth. CI runs install and the strict TypeScript build on Node 20 and 22.

## Status

Pre-1.0 (v0.2.x). The core loop works: concurrent lanes, multi-turn context per lane, restore by session id, bridging. Interfaces may still change between minor versions. Roadmap:

- Optional token-by-token streaming (`includePartialMessages`) for a real-time feel
- Opening an existing Claude Code session picker from the UI (`/from-session`)
- Per-lane worktree support
- Priority-queued rate-limit handling across lanes

## License

MIT
