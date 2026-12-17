# claude-mods

Personal customizations for Claude Code: function-hook plugins ("mods") and the status line.

Get them with `git clone https://github.com/ohade/claude-mods.git`; each section says how to load its mod.

## Landing a change

Use `scripts/land.sh <commit-ish>` as the only route for putting a change on main. It resolves
one commit, tests every top-level mod with a `tests/` directory in a temporary detached
worktree, and requires successful exit codes and nonzero passing test counts. It then
fast-forwards main, updates the detached live worktree, atomically writes a local deployment
receipt, and pushes the tested SHA to `origin/main` last. A concurrent local main change can
never substitute an untested commit in the push. No rebase, reset, rollback, force push or automatic retry.

The default layout is `~/git/claude-mods`, `~/git/worktrees/claude-mods/live` and
`~/.claude/state/claude-mods-live.json`. Keep the mod-loading symlinks pointed at the live
worktree; the script does not install or change them. `CLAUDE_MODS_HOME` replaces the home
prefix for an alternate layout or isolated tests; unset means the current user's home.

The gate also runs each mod's Python `tests/helpers/test_*.py` suite, Bun
`tests/helpers/check_*.ts` checks, and any declared npm `typecheck` script. It runs the
landing script's shell and Python self-tests once from the tested tree. Python suites
need a nonzero test count and an `OK` footer. Packages need a committed lockfile:
`npm ci --ignore-scripts --include=dev --no-audit --no-fund` installs their development
dependencies only in the temporary worktree. Registry access or a populated local cache is
required. Locked dependencies are installed before Bun helper checks resolve their imports;
an offline dependency failure refuses landing before publication. Have Python 3,
Bun, Node/npm and `~/.Trash` available; keep the real `HOME`, since OS helpers use it to
find the installed checkout. `CLAUDE_MODS_HOME` changes only the deployment layout.

TypeScript mods also need the engine-written SDK input. Test/validate do not generate it.
The input is a mod-layout root containing `<mod>/.claude-plugin/types/`. By default the gate
reads the promoted root for the pinned version, `<layout root>/.local/share/claude-mods/sdk/<version>`,
where the layout root is `CLAUDE_MODS_HOME` or your home directory and `<version>` is
`version` in `scripts/sdk-types.json`. A non-empty `CLAUDE_MODS_SDK_ROOT`
is the only input instead, with no fallback. The live checkout is never read unless you name it
there. The engine version must match the manifest, every SDK file must match its reviewed
digest, and the API declaration header must name that version. Only then are the checked bytes
copied into the temporary test tree. Missing, stale or changed inputs refuse landing.

On an engine update, load the reviewed mod once in the matching Claude Code version, keep the
engine-written folder outside the landing tree, and review the API changes and new manifest
hashes together. Then promote that capture. Promotion checks every file against the manifest,
holds the land lock, and never replaces an existing root. Do not edit the generated
declarations or replace them with stubs.

```sh
python3 scripts/land-state.py sdk-promote /absolute/path/to/engine-written-mod-layout scripts/sdk-types.json "$HOME"
CLAUDE_MODS_SDK_ROOT=/absolute/path/to/engine-written-mod-layout scripts/land.sh <reviewed-commit>
```

```sh
scripts/land.sh <reviewed-commit>
scripts/land.sh --status
```

Both worktrees must be clean, the canonical checkout on main, and live detached in the same
repository. A directory lock serializes landings. Only a lock older than 30 minutes whose
same-host owner PID is provably dead can be reclaimed. An alive, reused or unknown PID stays
locked; inspect the printed lock and owner before manually clearing it.

Test/preflight failures leave main, live and the receipt untouched. Publication cannot be atomic
across Git worktrees and a remote: a checkout failure can leave main advanced, and a receipt
failure can leave both checkouts advanced. Errors print the exact phase and all three SHAs.
Rerun the same commit after resolving the cause: it is tested again, already-completed merge
and checkout steps are skipped, and the receipt and push are retried. A push failure retains
the local deployment and its receipt; the remote may be behind (or have accepted a push before
the connection failed). Repeating a non-forced push is safe. Existing successful receipts keep
their original `previous_commit` when that same deployment is retried.

Each mod has a private log under `~/.claude/state/claude-mods-land-logs.*`. Tests time out after
10 minutes per native suite or helper command; push after 2 minutes. Interrupted children are stopped before the temporary
worktree is removed. Receipts record `commit`, `previous_commit`, UTC `deployed_at`, per-mod
native `pass`/`fail` counts and `log_dir`. Additional checks have separate logs in that directory.
For TypeScript mods, `sdk` records the engine version and SHA-256 of the reviewed SDK manifest.
An unfamiliar test footer fails closed. Keep failure logs for
diagnosis; they are not committed. No arguments/invalid usage exit 2, help/status exit 0 on
success, runtime failures exit 1, and Ctrl-C exits 130.

Track checks main, live, receipt agreement and ancestry after startup. A verified main-ahead
state shows one status line with the landing command. Missing/invalid state, unrelated histories
and Git errors stay silent. It makes no model call and does not await Git during session start.
This is a startup snapshot; it does not poll or claim that running sessions loaded the new code.

Run `bash scripts/tests/land.test.sh` for local Git fixtures with fake Claude, and
`claude plugin test track` for the drift integration fixture and the whole Track suite.
Real landing and hot-reload acceptance are separate checks. `land.sh` is an explicit landing
command, not a watcher: running a test command alone does not deploy anything.

## image-thumbs

Shows each image you paste into a prompt as a small framed thumbnail under your message.

- **Click the picture** to expand it in place, at full resolution, up to 24 rows tall. Click again to shrink it.
- **`open in pane`** under the frame opens the image in a pane. The pane docks beside the transcript in the fullscreen layout when the terminal is at least 110 columns wide; otherwise it opens above the prompt.
- **`/image [n]`** opens image `#n`, or the latest one, in the same pane.
- **A slash command's pictures** (`/recall … [Image #1]`) show once, above the first row of Claude's reply (a tool call or text), and stay. Claude Code draws the command's own row with no render hook, so they cannot sit under it.

Requirements: macOS (the mod uses `sips` and `base64`), Claude Code 2.1.289 or later with function-hook plugins, and a terminal that draws images with the kitty graphics protocol (Ghostty, kitty). Elsewhere the thumbnail shows its `[Image #n]` label instead.

Limits: thumbnails appear after you submit the prompt, not while you type. Images in a resumed session get no thumbnail. The decoded originals live in a private folder under `$TMPDIR` and are deleted when the session ends.

Load it in every session with one of:

```sh
ln -s ../../git/claude-mods/image-thumbs ~/.claude/skills/image-thumbs   # skills folder
claude --plugin-dir ~/git/claude-mods/image-thumbs                     # one session
```

or list the folder in `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json`.

Check it with `claude plugin validate image-thumbs`, and type-check it with `tsc -p image-thumbs` once Claude Code has loaded it (loading writes the API types into `.claude-plugin/types/`).

## track

A pane beside the transcript, titled Session Tracker, that keeps substantive questions, their answers,
and meaningful work. Claude decides what to register from any sender, including later content in a
running turn. Doorbells and informational notifications alone need no row. Track has no transport-specific workflow.

- **Questions.** The model sends each question to the pane with `track_question` and closes it
  with a completed answer block or `mark_answered` (answered or deferred); a standing rule in the system prompt asks it to.
  A question with a verified user source links to that source. Otherwise its tracking call is the
  visible source. For a normal answer, Claude writes its formatted Markdown once between
  standalone `<!-- A15:start -->` and `<!-- A15:end -->` lines, replacing `15` with the stable
  numeric id returned by `track_question`. Track captures the completed main-model response,
  hides the markers and shows the answer once. Its dim acknowledgement sits outside the answer.
  Each `[ A ]` highlights only its own block, leaving other answers and status footers unlit.
  Incomplete, empty, nested, duplicate or mismatched markers never complete a question;
  code examples, block quotes, peer hand-backs and subagent responses cannot supply an answer.
  Unknown and withdrawn ids remain unchanged. For tool/file-only answers, Claude supplies the completed `answer_text`, or explicitly
  identifies the latest verified native response with `answer_request_id`. A bare answered status
  is refused without changing the ledger; latest progress text cannot supply an answer.
  The update draws one dim `✓ Q<n>. answered` line. If the explicit text has no verified native
  source, a separate answer row displays the saved words at that call. This can add answer tokens;
  the call's displayed answer may be the answer's first visible delivery. An answered question turns green. The instruction explicitly includes
  short follow-up questions before answering; a row still requires Claude to register it.
- **Jump.** The fixed `[ Q ]` and `[ A ]` columns scroll to the verified source and answer. The row you land
  on lights up and fades out over about two seconds: your prompt or the actual answer text alone.
  The acknowledgement is a separate row. `[ A ]` stays faded until captured answer text exists;
  an acknowledgement or an older answer with no saved text does not make it ready.
  Question and step labels use `Q1.` and `S1.`. The digits 1–9 press the jumps while the pane has focus
  (ctrl+x tab).
  Groups containing an uncleared question's tracking source or displayed restore stay unfolded;
  unrelated groups retain their native collapsed state. This exposes the ToolUse child that owns
  the target and changes how those groups appear in the transcript. Composer rows always have
  an owned wrapper. Transcript jumps use `requestId`; `{ key }` resolves only plugin panes and
  AbovePrompt, so it cannot reveal a transcript answer Box. Call-sourced answers use their stable
  ToolUse call ID. Assistant answers use the exact host render instance observed on this load.
  The bounded presentation cache is lost on reload; an unseen assistant or restore host refuses
  visibly, without falling back to an acknowledgement or a guessed key. Shading still selects
  only the answer text. Native jumps after reload remain an acceptance gate, including oldest
  and middle rows away from the viewport.
- **Layout.** The title stays at the top and the banner at the bottom. Questions and Steps are
  fixed regions, about a third and two thirds; each scrolls on its own under the wheel, and its
  header counts the rows hidden above and below (`↑2 ↓5`). Empty sections say only "None yet."
  Below 40 body columns, counts use `12/39`, questions place their Q/A controls below the text,
  and step clocks use a separate line. Short controls and hints fit a 17-column body. The banner
  keeps the state on one line and omits background counts when space is tight.
  Claude Code owns the draggable transcript/dock divider. Its 2.1.293 plugin API exposes no
  hover mouse-cursor control for that divider; Track cannot set a horizontal resize cursor there.
  For plugin authors: native JSX `Fragment` is a column Box. Horizontal row children must
  stay flat; wrapping them in a fragment stacks their labels and clips the measured region.
- **Banner.** Full-width colored rows at the bottom say where the session stands: Working, Waiting on agents
  (an Agent call or background agents), Waiting on tasks (background shell tasks), Waiting on you
  (a question dialog or an explicit waiting step), Paused, Activity unknown, Unsaved, or Idle.
  Use `waiting` only when the user must act; peer waits use `paused` or `pending` with an optional note.
  `mark_step({ delegated: true })` identifies work owned by agents, including agents launched
  through other tools. It shows the brown hourglass and agents banner. Use `delegated: false`
  when the main session resumes that step. This is explicit ownership, not a peer-liveness probe.
  Declare `external_owner: false` with `delegated: true` only when every owner is a recorded local
  background task. Omission retains a prior declaration; set it to `true` if an external owner may
  exist. Unknown or external ownership keeps finished-delegation Stop nonblocking. Review a
  follow-up with `mark_step`; if another owner remains, keep `in_progress` and `delegated: true`
  with a note naming that owner. Completed and waiting steps clear ownership. Concurrent main
  work stays grey on its own row.
  Explicit ownership leaves agent counts unknown; only native-only activity supplies a count.
  User waiting does not hide concurrent work: unsaved, agents, main work, and waiting on you
  are separate rows, top to bottom, and only the amber glyph pulses. A short pane collapses to
  the highest-priority row and a count.
  Paused and pending rows retain ownership metadata but do not count as active
  delegated work or show a running hourglass. An open question dialog alone does not imply
  that the main session is working. Actual native background activity still shows and pulses.
- **Steps.** Filled from the model's own `TaskCreate`, `TaskUpdate`, `TodoWrite` and explicit
  `track_steps` calls. Successful plan approval adds one reminder to reuse open steps and register
  missing work. It leaves the entire register unchanged. A Task named like a plan step links to it.
  The step in progress shows who is on it: a spinner breathing in grey while the main session
  works, an amber hourglass while it waits on agents, a still blue `◆` while it waits on you.
  A duration runs only for an in-progress step with a known start and no end. Pending, paused
  and waiting rows hide their clocks and reserve no clock space, even if an earlier start is
  retained. Completed rows show a fixed duration only when both times are known. These are
  wall-clock durations from the first start; resuming does not subtract parked intervals.
  Below a minute they show `<1m`; below an hour they show whole minutes such as `4m`
  or `11m`, without seconds or padding. At an hour or above they retain `1h 05m`.
  An interrupted main turn pauses only its own in-progress, non-delegated steps with an
  `interrupted` note. It preserves other turns, cleared rows and delegated work. Turn ownership
  survives reload in the same session; restoration into another session drops it while retaining
  the status and note. A late completion cannot stop a newer main turn's working banner.
- **Rings.** `◑ 4 of 8 · 50%` per section, counted over visible rows. **Clear completed**
  hides finished rows in its own section and removes them from that section's count.
  Questions has `a: clear completed` for answered questions; it keeps open and deferred
  questions and every step. Steps' `c: clear completed`, in both the header and bottom
  bar, keeps every question. Narrow panes shorten the labels to `a: done` and `c: done`.
  Each explicit action saves the ledger; rendering does not save it.
- **Clear all.** `q` and `s` empty the Questions or the Steps section; cleared open questions
  are withdrawn, so the model is told not to answer them. The Steps controls (`s: clear all`,
  `c: clear completed`) appear twice, in the Steps header and in the bottom bar, and neither
  moves when the steps scroll.
- **Chat plans.** When the model starts work of more than one step (a skill such as `/retro`, a
  plan in chat, a multi-step task), it registers the steps with `track_steps` and ticks them with
  `mark_step`. Work that joins a running plan, such as review comments from Plannotator, is
  inserted with `track_steps({ steps, after })` after the step it follows, or with `after: "last"`
  after the last plan row, even a completed or cleared one. While a managed plugin
  bypasses the system-prompt rule, each typed prompt, skill command and plugin prompt carries the
  instruction beside it; built-in commands do not. After reload, only the exact current composed
  instruction suppresses this fallback. A legacy boolean delivery flag is insufficient.
  Requests found in read content count as work even when they need one command. Claude reuses
  an open step for that same work. This is a generic instruction, not transport parsing.
- **Tasks.** `track_steps({ steps, task })` registers the steps as one named task; `group` adds
  later steps to an existing task by its id (`g1`, `g2`, ...; the call's result names it).
  The pane draws each task as a header (status, title, done/total) with its steps indented
  beneath it. A task is numbered like a step (`S7`) and its steps `S7.1`, `S7.2`, ... in ledger
  order; `lookup_rows` and the prompt's S-reference lookup use the same labels (`S7` names the task
  and `mark_step` still takes step ids). A task whose steps are all completed folds to its
  header, and the `▸`/`▾` toggle opens or folds any task for the session. Folding is display only
  and is not saved, and numbers do not change when a task folds; steps without a task look and
  behave as before.
- **Handoffs.** A handoff that clears the session and seeds a fresh one leaves the pane empty.
  `restore_tracker({ from_session })` copies the previous session's steps back, in order, with
  their ids and statuses, and its questions not cleared, with new ids after this session's own.
  Task ids start again in each session, so a restored Task step's id gains `restored:` and keeps
  no link to the old Task. When the model marks a question answered, the mod keeps the answer's
  text (up to 1,000 characters), and the restore call's row in the transcript shows each restored
  question with its answer, its deferral note, or "(answer text was not saved)" for one answered
  before answers were kept. `[ Q ]` and `[ A ]` reveal the observed restore row and shade their own
  question or answer inside it. A requestId reveals the whole row; a later question or answer may
  remain below the viewport in a large snapshot. Exact placement within that row is unresolved. The call
  refuses to overwrite unrelated steps unless `replace: true` is passed. Repeated restoration
  reuses stable source identities and keeps local progress. A model call supplies its displayed
  restore row; a programmatic call first appends and validates a plugin-owned user note.
  This note is model-visible and can repeat saved answer tokens, but does not submit a turn.
  It labels the saved words as passive tracking data, not a new request or authority.
  A refused or altered note leaves the ledger unchanged. Only the exact acknowledged body,
  stamped Track sender and matching native UUID family can acquire its `UserMessage` targets.
  Separate question and answer keys use an observed host instance when available, with no
  ledger or store writes during rendering. Repeat calls reuse the native message UUID.
  A repeat repairs an older system-notice target once, preserves local progress, and omits
  user-cleared questions. The supported note marker survives resume. The old `InfoNotice`
  fixture remains for legacy compatibility; it is not a native system-transcript route.
  Native note visibility and jumps still need acceptance. After plugin reload, the user
  also observed failures for older native question and answer targets; only the newest pair jumped.
  Restored data and passing render fixtures do not prove native jump behavior.
  Active target records stay while their questions are uncleared; only inactive
  snapshot history is capped at three. Store capacity failures remain visible.
- **Withdraw.** `✕` removes a question; your next prompt tells the model not to answer it.
- **Nag.** While a question is open, each prompt carries a one-line reminder; a Stop hook holds a
  turn once if a question the model tracked in that turn is neither answered nor deferred.
  The reminder also lists the newest eight uncleared open steps in plain text: tool id, status and
  quoted title (up to 60 characters), plus the number of older open rows. Notes stay out to halve
  the cost; the restore result carries them.
  This includes pending, paused and waiting work on every model-facing prompt, including after
  reload or restore. Completed and cleared rows are omitted. Titles and notes are data.
  Track publishes its own small gate snapshot for its ordinary command Stop hook; it does not use
  handoff's relay. Existing Stop blocks are preserved. A managed policy can deny or bypass plugin
  capabilities; such a denial stays unresolved and does not count as equivalent Stop behavior.
- **Rewind and resume.** A `/rewind` drops the questions asked in the rewound turns. Each finished
  turn saves the register, and native session startup loads it for `/resume`. Rewind observations
  are coalesced and fenced to their session; compaction and capped transcript reads do not imply
  that older calls were rewound. A refused rewind save holds the prompt until the save can succeed.
  Marker answers remain answered while their stable block id and full completed words remain
  in the main transcript; removing that block reopens its question. The transcript API has no
  response UUID, so rewind checks use the full answer fingerprint rather than the jump target.
  Answer jumps use event order within the question's actual tracking turn. Text before the tracking
  call cannot become its answer, even when wall-clock timestamps are equal. A later turn may answer
  an older question. For the tool/file-only fallback, a mark before a response must provide completed `answer_text`. A later response
  can reanchor it only when the full completed words match exactly and only one eligible question matches.
  Unidentified future text never supplies missing answer words.
  An explicit `answer_request_id` must match the latest host-observed response; unknown sources
  are refused. If both text and a native source id are provided, their full words must match.
  A bounded SHA-256 fingerprint compares full answers before the saved-text limit is applied;
  different endings cannot match just because their saved prefixes are equal. Event order is
  reserved before fingerprint calculation. During that calculation, a concurrent source-id call
  with long text can be refused; it leaves the ledger unchanged. Explicit text alone can still
  save its words at the tracking call. This concurrent publication window is not live-proven.
  Saved text is bounded to 1,000 Unicode code points. Legacy progress saved as an answer is not
  silently rewritten. An already captured answer stays unchanged. Step updates name the affected step.
  An acknowledged `mark_step` change also returns a `Saved row:` JSON record with the exact
  saved id, subject, status and optional note. A failed save reports Unsaved and returns no saved-row
  claim. Step blocker notes stay complete through save, interruption and restore; display limits
  never shorten their stored values.

It opens by itself by the built-in diff panel's rule, less the git condition: in the fullscreen
layout, at least 144 columns wide, and never after you closed it by hand (ctrl+x x). A reload of
the mod leaves an open pane open. `/track` shows or hides it at any width, and like `/btw` it acts
at once while a turn runs and adds nothing to the session; `/track status` prints the open
questions and the line `track: loaded <fingerprint8|unknown> (disk <commit8|unknown>)`. To keep the diff
panel out of the slot, type `/diff` once.

`/track classifier` reports the optional question classifier's setting. `/track classifier on`
and `/track classifier off` change it. Changes share the ledger write queue, session lease and store lock.
If ownership, locking or the verified write fails, the command reports that the setting was
not saved; later attempts can retry. Reading the setting does not acquire a writer lock.

Requirements: Claude Code with function-hook plugins, macOS/POSIX file locks, and Python 3.
The first compatibility target is the generated 2.1.292 API. Engine and fresh-process checks use
2.1.293. A 2.1.292 runtime run and a seated managed-policy Stop run are not available on this Mac.

Load it from the clone folder (`cd claude-mods`), wherever it sits, with one of:

```sh
mkdir -p ~/.claude/skills && ln -s "$PWD/track" ~/.claude/skills/track   # every session
claude --plugin-dir "$PWD/track"                                         # one session
```

or list the clone's `track` folder in `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of
`~/.claude/settings.json`.

Check it with `claude plugin validate track` and test it with `claude plugin test track`.
Once Claude Code has loaded it, run `npm --prefix track ci --ignore-scripts` followed by
`npm --prefix track run typecheck`. This checks the sandbox hooks and native fixtures,
then the OS helper scripts with their pinned Bun API types. The split fixes the
2026-10-20 compile failure caused by checking OS helpers in the sandbox environment.
`tsc -p track` remains the sandbox-only check. Both configs inherit strict compiler
settings. The sandbox uses the API types that loading writes into
`track/.claude-plugin/types/`, without Node or Bun globals. The OS helpers use Bun's
types. The development packages are not loaded by the plugin.

What it saves: acknowledged tracking mutations, captured answers, explicit UI actions, completed
turns, and session end save the current ledger. Normal saves publish its exact JSON text in a
write-once file named by its SHA-256 checksum under `<config>/state/track/blobs/`, where `<config>`
is `CLAUDE_CONFIG_DIR` or the normal Claude config directory. A second account can run from its own
config folder whose `state` is a link to the first config's `state` folder; `<config>` is then the
config that owns the real folder, so both accounts share one store and one lock. Track verifies the file's checksum,
UTF-8 byte count and read-back before storing a v2 pointer through `$.store` under its existing
writer lock. Even an empty or small ledger uses a pointer when publication succeeds. The public
checkpoint and restored ledger remain v1. Existing inline bodies remain readable. Save failures
remain visibly **Unsaved**. Rendering performs no persistence. For each session the ledger keeps:

- the first line of each prompt you type, without image tags, cut to 200 characters, with its
  time; prompts that start with `/` are left out; the last 200 prompts;
- each tracked question as the model summed it up, cut to 200 Unicode code points, with its status,
  optional note, stable source identity, and answer text (up to 1,000 code points); up to 200;
- each step's title (up to 200 characters), status and complete optional note; up to 300 steps.

The store budgets serialized UTF-8 conservatively below its 4 MiB limit. Ordinary saves and
imports must fit below 3 MiB, including session bodies, heads, indexes and recovery records.
Before capacity eviction, Track can move an eligible CLOSED session's inline ledger into a
verified blob, but only when the complete stored pointer entry is smaller. Equal or larger
entries stay inline without publishing a blob. If the write still cannot fit, Track evicts
eligible CLOSED sessions until it fits. It selects
the oldest by the later valid save or closing time; sessions without a usable clock sort last.
Imported history without a valid closing time also sorts last. Capacity eviction can remove
history before its seven-day expiry, including previously imported history.

Track writes each blob itself with Claude Code's file calls: the text goes to a private temp name
in the blob directory, and one rename moves it to `<checksum>.json`. A blob already in place with
the same text is reused without a write. Ohad chose this on 2026-12-17 over the old `blob-fs.py`
helper process, because an organization-managed security mod refuses a plugin command whose input
names a Claude Code settings file, and a ledger can name one. The rename gives readers no
part-written blob, but nothing is fsynced, and a file that appears at the same name between
Track's check and its rename is replaced. `blob-fs.py` remains for the history helpers.

If the blob directory cannot be read or written, an own-session save may fall back to an
inline v1 body only when the complete replacement fits the same 3 MiB budget. After a successful
save, a toast says `saved inline because blob storage is unavailable` and gives the cause. This
fallback skips foreign expiry cleanup, compaction and eviction. It can therefore refuse a save
that normal verified publication could complete by maintaining CLOSED history. A non-fitting
fallback stays **Unsaved** and reports both the unavailable cause and capacity failure; it does
not prune history to hide the failed write. A blob name that cannot be read counts as unavailable
storage too. A different blob already at the name, a damaged blob or a failed read-back refuses
the save even if an inline body would fit. When publication
works again, the next normal save writes a v2 pointer and resumes the existing maintenance policy.
The fallback still needs a usable lock configuration (see protocol 2 below). An unresolved or
relative config path refuses the save before saved history or blob files change; it never saves
inline.

One-time migration of every old body, a disk retention policy and an orphan sweep remain
pending. Blob files are retained, including candidates left after a later store
write fails. Backups need both the plugin store and the blob directory; a pointer alone does
not contain the saved ledger. Normal verified publication and direct retention keep the rules
below; the unavailable own-save fallback skips foreign maintenance.

Track keeps the caller, sessions being written or imported, explicitly protected sessions,
pending cleanup and conflict records. It also keeps LIVE or unknown owners and ambiguous
records. A session-switch archive is eligible only while its source's CLOSED guard is held too.
Nothing is deleted unless confirmed eligible sessions can make room. Each eviction completed
during the save or import names the removed session in a toast. An interrupted eviction can
remove some records before failing; its recovery intent lets later cleanup finish, currently
without an eviction toast. A full protected store returns a visible capacity failure; cleanup
reserves the remaining space for verified recovery and refuses if that reserve is insufficient.
One process owns a session writer lease, and a shared lock serializes store writes. Startup
owns both before reading its bucket. Each saved body has an explicit owner, generation and
checkpoint, with a separate durable head. Missing acknowledged bodies recover current rows
under a new generation; known revisions are retained. Newer conflicting snapshots are kept,
and reload reconciles nonempty memory instead of authorizing a blind overwrite.

Cleanup runs only during saves, at most hourly, with a fair cursor, eight targets per call and
a 250 ms elapsed budget for starting targets, including pending rollback. An individual store
operation can take longer. A foreign target is removable only while its CLOSED lease guard is
held. First CLOSED observation starts its clock; a later CLOSED observation expires its body,
head and recovery snapshots after seven full days. A CLOSED session that was not imported also
expires once its last save is seven full days old, even if its closing clock is younger or
missing. The same hourly pass also converts another
CLOSED session's recent v1 body to a v2 blob pointer, under that session's CLOSED guard and only
after the blob is published and read back; the ledger stays logically identical. It skips
imported history, which only a closing time can expire, and it never deletes a blob file.
Cleaners leave LIVE or unknown records
byte-identical. Owners clear their own clocks under their lease during resume and save, even
when resume has no later save. The caller is never expired. Metadata changes do not advance
checkpoint revisions. Interrupted cleanup
keeps a durable rollback journal; an unexpected later value is preserved. Owner recovery runs
before startup reads its body. Foreign cleanup failures are logged and deferred without
blocking the caller's own checkpoint. In-flight recovery and rollback must finish under their
guard and can exceed the elapsed budget; there is no hard end-to-end lock latency guarantee.
No saves means
expiry can be delayed. An open cmux tab without a held Track lease does not protect a record.

Beside the buckets the store holds an index and one flag:
set when you close the pane by hand, cleared when `/track` shows it again. Explicit pane choices
use the same owned, verified save queue. A refused preference remains unsaved in reload-persistent
state and is retried by the next acknowledged save. The mod makes no network calls of its own; what it tells the model, such as tool
results and the open-question reminder, goes with the rest of the conversation.

Use one canonical loading path on a machine: the plugin's loading identity selects its store.
For a path change, retain both legacy stores and export each with `/track export <absolute-path>`.
Load the destination alone and use `/track import <absolute-path>`. Import checks the bundle
checksum, rejects conflicting session records before writing, and reads back every copied record.
Legacy imports add explicit owner IDs, a matching durable head and source provenance without
changing original row values or IDs. A foreign import requires a retained CLOSED lease guard.
Export and import join the save queue, require writer ownership, and reconcile pending save
recovery under the shared store lock before reading records. Repeated imports are safe.
An exact retention-only marker does not count as a durable head. After the lease check,
import replaces that marker with the verified head. The next cleanup observation starts
a new seven-day expiry clock. Capacity eviction can still remove this history sooner.
Import receipts include `evicted`, the IDs of sessions removed to make room. If a later import
write fails, the failure receipt still lists completed evictions; the source bundle is kept.
Do not retire a legacy store until its original values and the added metadata have been verified.

### Writer-lock protocol 2

Protocol 2 prepares crash-safe blob cleanup; that cleanup is not active. Track now calls
`hooks/writer-lock.py` with protocol 2 for every lease, write and guard. Each spawn sets
`TRACK_LOCK_PROTOCOL=2` and `CLAUDE_CONFIG_DIR` to the config directory Track resolved:
`CLAUDE_CONFIG_DIR`, or `$HOME/.claude` when that is unset or empty. If `state` in that directory
is a link to a folder named `state`, Track resolves the directory that holds the real folder
instead, because the helper refuses a link below its config. When that path is
unresolved or relative, Track refuses the lock before it starts the helper. Saved history and
blob files do not change; the in-memory Unsaved state still can. A config folder that does not
exist yet is not a refusal: the helper creates it.
The helper keeps its legacy path, used when `TRACK_LOCK_PROTOCOL` is unset, for Track instances
that loaded before the update. They keep working until they reload. When `TRACK_LOCK_DIR` is
unset, both paths use the same lock directory and the same store lock. Malformed calls exit 2,
`-h`/`--help` prints usage, and an unexpected error reports `lock operation failed`, with its
error type and errno on stderr.

With `TRACK_LOCK_PROTOCOL=2`, the helper takes the same `lease|write|guard <session>
<module-token>` arguments and adds `protocol: 2` to each successful receipt; any other value is
refused. The config directory is `CLAUDE_CONFIG_DIR`, or `$HOME/.claude` when that is unset or
empty, and it must be absolute. `TRACK_LOCK_DIR` is refused. Below the resolved config directory,
each component of `state/track/locks/tx` must be owned by the user and must not be a symlink;
`locks` and `tx` must be mode 0700. Lock and record files must be owned, single-link regular
files. A protocol 2 write needs the same token's live protocol 2 lease. Track accepts a receipt
only with `protocol: 2`, its own token and the requested mode. A write grant must also name a
UUID v4 `id` and a 64-character lowercase hex `nonce`. Any other receipt refuses the operation
before durable work.

The helper ends a grant when its owner goes away: the parent process exits, the stdout reader
closes, or the output reports POLLERR or POLLNVAL. An error from the output monitor counts as a
lost owner too. A Unix-socket stdout whose peer only stopped writing reports POLLHUP on macOS;
the helper does not treat that as a lost owner. This was observed with Bun 1.3.6. The engine's
own Bun has not been checked live.

Before granting a write, the helper writes a durable transaction record, `locks/tx/<id>.json`,
with the session, the token and the owning process's identity. The grant names its `id` and a
random `nonce`. To finish, the caller writes the exact nonce, without a newline, to
`locks/tx/<id>.<nonce>.complete`. The helper, still holding the store lock, checks the request
and the unchanged record. It removes the record, then the request, and reports `completed`.
If the helper or its owner ends before verified completion, the record stays as evidence;
there is no automatic retirement. A crash between the removals can leave only the request.
If the acknowledgement is lost after durable removal, the record may already be absent.

Four queued operations take a write grant: a ledger save, a classifier change, a resume and an
export or import. Each carries its grant in its own transaction context. Any failed or uncertain
step taints the transaction: a caught store, blob or guard error, a failed rollback, or a failed
operation. Rolling back after a failure does not clear the taint. After all awaited writes, read-backs
and guard releases, a clean transaction writes its completion request once. Track awaits that
write, then allows 2000 ms for the `completed` acknowledgement and a normal helper exit. A tainted
transaction never requests completion; closing the lock leaves its record as evidence. If the
request write fails, or the acknowledgement or exit is wrong or late, Track logs
`track: completion-unconfirmed` to its debug log. The operation's public result does not change.
Track never retries that transaction or removes leftover evidence. A lost acknowledgement does
not prove that the record remains: the helper may already have removed both files.

Limits: awaited writes and read-backs show what the store and files hold; they do not prove the
data survives a power loss. The helper fsyncs only its own records. There is no automatic
retirement of leftover records, no v3 body format, no blob collector and no reset. A strict
helper that refuses legacy clients needs positive admission first: every loaded host runs a
protocol 2 client and no legacy helper or SDK work is still outstanding, or the hosts are shown
to be quiescent. A census of leases or processes alone is not enough. Writer exclusion after a
helper dies unexpectedly is still unresolved.

`mcp__track__diagnose` returns a read-only, main-loop-only failure-intake bundle of ids, counts and event codes, at most 32 KiB; see [track/docs/failure-intake.md](track/docs/failure-intake.md).

### Local checkpoint/restore contract v1

`mcp__track__checkpoint({ expected_session })` saves and reads back the current ledger. It returns
JSON **as tool-result text**, with `v`, `ok`, `source_session`, `revision`, `checksum`, and
`counts: { questions, answers, steps }`; failures include `reason`.

`mcp__track__restore_tracker({ from_session, replace?, expected_checkpoint? })` validates an
expected checkpoint before restoring. Its receipt also names `destination_session` and
`applied_checksum`, calculated from the actual destination questions, answer text, notes, and
steps in source order, including explicit delegated ownership. The optional true field participates
in the checksum; absent fields preserve prior v1 checksums. A successful attempted call alone does not prove complete restoration.
Source links and display ids are not authority. Track works independently of handoff.
Successful restore results also expose the complete applied open-step inventory: `Open steps`
in the plain result, or `open_steps` in the JSON receipt. Each row includes `id`, `status`,
`subject`, and an optional `note`, without the prompt reminder's display cuts. Repeated restores
report preserved local progress. This additive receipt field does not change v1 checksums.

Run `claude plugin test track` for engine **FIXTURE** checks and, from the Track root,
`python3 -m unittest discover -s tests/helpers -p 'test_*.py'` for real helper locks and Stop parsing.
Fresh-process acceptance remains separate. The test-only `tests/fixtures/performance-probe` plugin
offers `/trackbench <absolute-private-output-path>` for 500 runtime-selected native tool updates;
its receipts do not measure physical terminal paint. Use matching pane geometry for render comparisons.

Remove it: delete the symlink (`rm ~/.claude/skills/track`), or take the folder out of
`CLAUDE_CODE_PLUGIN_DIRS`. The saved register stays behind in Claude Code's plugin store.

## statusline

A two-line status line: model and effort, folder and branch, prompt-cache state, context use, and live 5-hour and weekly quota. `usage-live.py` reads Claude Code's OAuth credential from the macOS Keychain to fetch the quota; it never prints or stores the token.

Install it, which copies the scripts into `~/.claude` and points `statusLine` in `~/.claude/settings.json` at them after a backup:

```sh
./statusline/install.sh
```

[statusline/README.md](statusline/README.md) has the details. This folder was `ohade/claude-statusline-setup`, merged here with its history on 2026-10-04.
