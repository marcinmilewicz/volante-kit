# volante-kit changelog

The version is in `package.json`. Every change to the core, the schema or the format has an entry here; a queue
format change bumps `format` and describes the migration.

## 0.9.0 - 2026-12-17

`volante-kit-ui` 0.9.0 has no changes of its own: it is the dashboard on the kit 0.9.0 (0.8.0 pinned the kit 0.8.0,
which reports `review.mode` as an unknown key and has no `queue.mjs files`).

- **The code review closes the loop** (kit 0.9.0: `sync` the repos). `/spec-batch <queue> review` runs the queue and
  then reviews everything it changed (on a finished queue: only the review); `review.mode: auto` (new key, default
  `ask`) does it after every green run whose changes need it. The review runs in a fresh subagent that only reports.
  `confirmed` findings become derived tasks and go through the same runs, acceptance and gates; a finding that needs
  the user becomes a `decision`; a `plausible` one stays in the report. Before, fixes were a separate commit outside
  the queue. The headless loop does not review.
- **Business rules in the review.** The reviewer reads the rules before the code: the `Review` section of the addendum
  (and a file it names), the hard rules of the repo and of the addendum, sections 1-4 of the specs. A broken rule is a
  finding even with green gates and when the spec does not mention it, and the finding says where the rule is written.
- **Fixed: the review scope was empty for work on the base branch.** It was the diff from the merge base with
  `review.base`, so a queue done on `main` with `review.base: main` (or already pushed) had nothing to review. Now
  `queue.mjs files <queue dirs> [--since <commit>]` (new) reads it from the task commits in `state.yaml`, which also
  keeps other people's commits out and tells which task a file belongs to; `review.base` is only the fallback.
- **A fresh session per stage.** `spec-prep` ends with `/clear` and the `/spec-batch` to run, the `spec-batch` report
  with `/clear` before the next topic, and `spec-batch` started in a long conversation says in one sentence that it
  costs more there. In measured sessions 45% of the tokens were other work in the session of the batch.
- **No run for a fix that is already fixed.** `gates.mjs <queue dir> --fix <id>` (new) runs the gates of a fix task
  before it is dispatched, and closes the task when they are green; `spec-batch` and the loop call it. Of 36 fix tasks
  in real queues at least 7 had ended without a code change. A red result hands the output file to the run.
- **Fixed: the headless loop ignored `runner.model` and `runner.extra_tools`.** It ran a plain `claude -p` with the
  user's default model and every tool; now it runs the `spec-run` agent (`--agent spec-run`). With `commit.coauthor`
  the run takes the model name for the `Co-Authored-By` line from its environment - the loop never passed one.
- **Fixed: a run that gave up after a denied command.** With permission rules instead of a bypass, a run that wrote its
  files through a heredoc and committed in the same command was denied as a whole and stopped with nothing done.
  `spec-run` now changes files with Edit and Write, keeps commands separate, and splits a joined one that was denied.
- **Fixed: `npm run e2e`** expects any number of generated files: with the `commit` skill there are 12, not 11.
- **A `commit` skill** (kit 0.9.0: `sync` the repos; a checkout had it as 0.7.0, which was never
  published - the published 0.8.0 does not have it). A commit outside the queue, on `haiku` in its own context
  (`context: fork`): the scope is the given paths or the staged index (never guessed), the message comes only
  from the diff and the caller's note (the "why" and the "checked" line only from the note), in
  `language.content` with the subject following `commit.example`, and the user from `git config` is the only
  author - no trailers, whatever `commit.coauthor` says for task commits. It commits through a pathspec, never
  with `--no-verify` or `--amend`, and reports a failed hook instead of fixing files. The agent calls it itself
  when the user asks for a commit. A repo that already has its own `commit` skill gets a "does not come from
  volante-kit" stop on `sync`: move what it adds into the kit, then `sync --adopt`.

## 0.8.0 - 2026-12-03

The launch release: `volante-kit` and `volante-kit-ui` both 0.8.0, the dashboard on the kit of the same version.
Nothing in the queue format or the generated skills changes except the version in their header, so `sync` your
repos when convenient (`check` reports them as older until then).

- **npm links to the repo and the website.** Both packages (`volante-kit`, and `volante-kit-ui` through
  `ui/scripts/package.mjs`) gain `homepage`, `repository` and `bugs`, so their npm pages link to GitHub, the website
  and the issues.
- **The CLI says what it is.** `volante-kit` without a command starts with the kit's one-line pitch: a deterministic
  software factory loop for Claude Code.
- **CI.** GitHub Actions runs the kit's tests and the dashboard's typecheck, tests and build on Linux and macOS, Node
  22 and 24, for every push to `main` and every pull request.
- **For contributors.** `CONTRIBUTING.md`, `SECURITY.md` (private reporting through GitHub, and what is in scope:
  the dashboard's host, token and Origin checks, the headless loop, where the CLI writes), issue forms for bugs and
  ideas, and a pull request checklist.
- **The README** opens with the logo, badges, a two-line quick start and a GIF of an agent at work in the dashboard.
- **Dashboard test fix:** the `--allow-host` test sent a body with a GET, which the server read as the next request.

## 0.6.2 - 2026-12-03

- **The headless loop: no stdin wait, and a clear stop in an untrusted directory** (kit 0.6.2: `sync` the repos).
  `claude -p` gets `</dev/null`, so it no longer waits 3 s for stdin in every run and its warning leaves the log.
  Claude Code ignores the `permissions.allow` of `.claude/settings.json` in a directory the user has not trusted, so
  on a new clone a run cannot commit; when a run made no commit and its log says so, the loop stops with what to do
  (open `claude` in the repo once and accept the trust dialog) instead of going on. The README and the website say
  it next to the headless permissions. Found by the first real end-to-end run.
- **`npm run e2e`: the kit end to end with the real Claude Code** (`scripts/e2e.mjs`, not in the package and not in
  `npm test` - it costs tokens). Installs the packed kit (or `--from-npm [version]`) into an empty directory and
  goes through the README on a new Node repo: `init`, `diff`, `sync`, `check`, `/spec-prep` on a plan, the headless
  loop, the user closing a decision, `/spec-batch`; then checks that every task is done with its own commit, the gates
  green, the repo's tests pass, the code does what the plan says, and `check`, `lint` and `git status` are clean.
- **Claude Code only, in words too.** The README, the architecture, the website, the `init` hint and the `paths.skills`
  description name no other agent: the batch, the headless loop and the dashboard are Claude Code, and `.agents/skills`
  is just a place a repo may keep its skills (linked for Claude Code). The kit stays 0.6.1: nothing it generates changes.
- **On npm, under the MIT license.** `npx volante-kit init` (or `npm install -g volante-kit`) works on any machine
  with Node 22, no clone needed; `prepublishOnly` runs the tests. The package gains `exports` - `volante-kit/queue`
  (`core/skills/spec-prep/queue.mjs`) and `volante-kit/config` (`lib/config.mjs`), the API of the dashboard package.
  The kit stays 0.6.1: nothing it generates changes, so no repo needs a `sync`.
- **A website** (GitHub Pages, Jekyll, deployed from `main` /docs): a landing page with the how-to (`docs/index.html`)
  and the design documents of `docs/` rendered as pages. `npm run docs` previews it in Docker, `npm run docs:build`
  builds it once; `docs/_config.yml` pins the kit version the page tells people to install, kept equal to
  `package.json` by `test/site.test.mjs`. Nothing the kit generates or publishes changes.
- **The website shows the real dashboard.** Its Dashboard section embeds `docs/demo/`: the dashboard app built in a
  demo mode (`npm run demo` in `ui/`) that replays data recorded from the real server over three sample repos
  (`ui/scripts/demo-record.mjs` -> `ui/demo/fixture.json`) and lets an agent work on one task, so the log, the task
  drawer and the banners move. Buttons above it switch views; it loads when it comes near and scales to the page.

The dashboard (`ui/`), no kit change needed:

- **Dashboard: always on in one command** (`ui` 0.7.0). `volante-kit-ui service install [--tailscale]` writes a
  user service - systemd on Linux, a launchd agent on macOS - with node and the launcher by absolute path (no login
  shell) and the `PATH` of the install, starts it and waits until it answers; `--tailscale` finds the machine's
  tailnet name, adds `--allow-host` for it, runs `tailscale serve --https=<port>` and prints the address and the
  `remote add` line for the other machine. `service status` and `service uninstall [--tailscale]`, `--dry-run` for
  install and uninstall; it refuses to point a service into the npx cache. `volante-kit-ui remote add|remove|list`
  edits the `remotes` of `ui.json`. The README's hand-written unit (which assumed zsh and left out `--allow-host` on
  Linux) and plist give way to it, and step-by-step guides for a Mac and a Linux box on one tailnet and for SSH only
  are in `ui/README.md`, in short also in the kit's README and the website's Install section.
- **Dashboard: a new look, and a task's activity beside the log** (`ui` 0.6.0). The website's palette - warm
  neutrals, indigo, the muted state colours of its terminal windows - in an Apple-style shell: the sidebar carries the
  steering-wheel mark and the site's diagonal lines fading out from it, line icons, large titles, grouped lists with
  inset separators, segmented controls, soft fills instead of solid ones, notification banners at the top right; code
  panes (diffs, run output, code blocks) stay dark. One hue per state (done green, running blue, ready indigo, waiting
  amber, blocked red, decision violet) with a text colour, a soft fill and a bar colour; every text passes WCAG AA in
  light and dark. A task in the live log opens its details beside the log (`#/log/<project>/<task>[/<queue>]`) instead
  of leaving it; the task drawer has two tabs, Details and Activity - the task's steps as a timeline, oldest first,
  following the newest, with the output of a step a click away. Geist and Geist Mono come bundled from
  `@fontsource-variable` (devDependencies: the fonts ship inside `dist/`, nothing is fetched at run time). The
  Tasks/Specs tabs of a queue are a row again (a global `nav` rule had stacked them; it is the sidebar's now).
- **Dashboard on npm** (`ui` 0.5.0). `npx volante-kit-ui --open`, or `npm install -g volante-kit-ui` (also for the
  systemd and launchd services in its README). `npm run package` builds the package in `ui/pkg/`: the app, the server
  bundled to JavaScript (Node does not strip TypeScript types under `node_modules`) and a `package.json` depending on
  the `volante-kit` of the same checkout, whose `exports` replace the server's relative imports of the kit. The
  launcher runs `server/main.ts` in a checkout and the bundled `server/main.mjs` in the package. `npm run smoke` (the
  last step of `npm run package`) installs both tarballs into an empty directory and runs the CLI and the dashboard
  from there, with a temporary `HOME`.
- Linux and macOS only, now said in both READMEs.
- **Dashboard: Done for user tasks, a trash icon on every queue** (`ui` 0.4.0). A waiting `decision`, `check`,
  `action` or `session` task has a Done button (Waiting cards, the queue's task list, the task drawer): an optional
  outcome replaces `note` (required for a decision), the server sets `status: done` with the kit's `setFields` and
  commits `state.yaml` alone - or only writes it when the file already has uncommitted changes. The trash icon is now
  on every queue, also in the sidebar: an agent on it, another queue depending on it or uncommitted changes in its
  directory are warnings in the confirmation (typed name), no longer a refusal; a dirty tracked directory goes to the
  system trash whole before the removal commit.
- **Dashboard: the projects of other machines** (`ui` 0.3.0). `remotes` in `ui.json`
  (`[{"name": "mac", "url": "https://mac.tailnet.ts.net:4317"}]`) shows the projects of another machine's dashboard
  next to this machine's own, tagged with the machine (ids `mac:<project>`): summaries, waiting tasks, the live log and
  toasts over one event stream, the full snapshot of a project only while someone looks at it; specs, commits, run logs
  and removing a queue go to that dashboard. A machine asleep or off keeps its projects listed, greyed, with what was
  last known (also after a restart, from `~/.cache/volante-kit/ui`), and is followed again when it is back. Nothing of
  the other machine is read directly - it runs its own dashboard (README: a launchd agent and `tailscale serve`).
- **Dashboard over Tailscale** (`ui` 0.2.2). `--allow-host <name>` (repeatable) answers requests addressed to that
  name too, so `tailscale serve --https=4317 http://127.0.0.1:4317` puts the dashboard on the tailnet while the server
  stays on `127.0.0.1`; before, every request through it got `only localhost`. A page from that name may also remove
  queues (its Origin passes, the token check stays). The README shows the Tailscale setup and a systemd user service
  that keeps one dashboard always on.

## 0.6.1 - 2026-12-01

- **Run logs name their repo.** The headless loop (`spec-run-loop.sh`) and the gate runner (`gates.mjs`) write a
  `.repo` file with the repo root into their log directory (`$TMPDIR/spec-run-<queue>.XXXXXX/`,
  `$TMPDIR/volante-kit-gates-<repo>-.../`). The names alone could not tell two repos apart: a queue of the same name
  in two repos (loop logs), or two repos with the same directory name (gate logs). The dashboard (`ui` 0.2.1) now
  matches run logs by `.repo`, also logs of a queue removed since; logs of an older kit are matched by name, as
  before. No format change; `sync` brings the new loop script and gate runner into a repo.

The dashboard (`ui/`), no kit change needed:

- **Dashboard: one dashboard over many repos** (`ui` 0.2.0). The repos of a machine are listed once in
  `~/.config/volante-kit/ui.json` (`scan` directories, `repos`, `exclude`, `worktrees`) - the user's file, not a
  project's: a committed config never holds paths of one machine. Every checkout with a `.volante-kit/config.json`
  found by a scan is shown, with its git worktrees; new ones turn up within 30 s. The sidebar has the views over all
  projects (who works where, every project's progress, waiting tasks and the live log, each row with its project's
  chip) and a project switcher for the queues, commits and run logs of one project (`#/p/<project>/...`). A second
  `volante-kit-ui` started in another repo adds it to the running dashboard instead of starting another server.
- **Dashboard: cheaper with every repo.** Quiet projects are polled every third second, hot ones (an agent working,
  a recent change) every second; queues are parsed again only when `state.yaml` changes; the git state of all queue
  directories is two `git` calls instead of two per queue (90 after every commit in a repo with 45 queues); old
  transcripts are not `stat`-ed every second; opencode is one connection and one query for all projects. Results that
  do not change between runs (task runs per transcript, lint and verification per queue) are kept in
  `~/.cache/volante-kit/ui`, so a restart reads only what changed. The event stream sends a few-KB summary per
  project and the full snapshot only of the project being looked at (it was 560 KB per change in a big repo).

- **Dashboard: opencode sessions.** A queue run in opencode (spec-batch with its spec-run subagents) was invisible:
  no task *running*, nothing in *Now*, no agent time. The server now also reads opencode's sessions of the repo from
  its SQLite database (read-only, Node's own `node:sqlite`, no dependency): the running task, its last action, the
  live log and the task time, next to Claude Code's transcripts.
- **Dashboard over SSH.** `volante-kit-ui --open` crashed on a machine without a browser opener (an unhandled
  `spawn xdg-open ENOENT`) and could not have been opened from your own machine anyway. In an SSH session it now opens
  no browser and prints the `ssh -N -L <port>:127.0.0.1:<port> user@host` tunnel to run locally; desktop notifications
  are off there unless `--notify`. A missing opener elsewhere is a message, not a crash.
- **Dashboard: removing an unfinished queue.** A fainter trash icon on the card and the page of a queue that is not
  finished; the confirmation lists its open work and asks for the queue name, and the server removes it only when the
  request says `unfinished: true`. No agent may be working on it and its directory must be clean, as before.

## 0.6.0 - 2026-11-28

Less searching in a run. In the measured repo 44% of a run's turns went to searching the code: reading a file in
four `sed` slices one turn after another, finding the callers of a changed function, learning how the tests mock
`fetch`, and `cat tsconfig.json` in task after task.

- **`Read` is the map of the task, found while planning** (`spec-prep`): every entry is a path with the functions,
  types or routes the task needs (a line hint in a file over 300 lines) and why - the code it changes, each caller
  that has to follow the change, the existing test the new one is modeled on with its helpers, a skill. The planner
  searches once (`grep -n`, `git grep`), so the runs do not. How tests are written here and config facts go once
  into Shared rules or the Map. The spec template shows `Read` as such a list.
- **`spec-run` reads its `Read` in one turn** (several tool calls in one message, or one command printing several
  ranges; a named symbol by `grep -n` and its range), treats the Map, `Read` and the notes of its dependencies as
  established facts, batches any further searches, and puts a fact a later task will need into the Map.
- No format change: `Read` stays free text no tool parses, so specs with a one-line `Read` stay valid.

The dashboard (`ui/`):

- **Dashboard: removing a finished queue.** A grey trash icon next to a queue whose every task is done and whose work
  the gates verified green; after a confirmation the queue directory goes in one `git rm` commit of that directory
  alone (or to the system trash for a queue outside git), with the command to restore it. The server re-checks every
  condition before it removes anything; the action needs a localhost Origin and a session token; `--read-only` turns
  it off.

## 0.5.0 - 2026-11-28

Faster task runs. Measured on 49 runs of one repo: about 90% of a run is waiting for the model, so a run costs as
many round trips as it makes - 16% of them went to loading the task, 9% to recording the state and committing.

- **One commit per task.** A run dispatched by `spec-batch` or the loop (`Commit hash: recorded by the orchestrator`
  in the prompt) makes one commit and leaves `commit` empty; the orchestrator records the hash after acceptance
  (`queue.mjs set`). The change rides along with the next task commit or the gate commit; `spec-batch` and the loop
  commit what is left once, at the end of the run. A standalone run keeps the separate hash commit. Before, every
  task made a second commit only for its hash (53 of 79 commits in the measured repo).
- **`queue.mjs show <dir> <id>`**: the task's entry, its definition, the status and notes of its dependencies and
  sections 1-4 of its spec in one call; `spec-run` step 2 uses it instead of opening the spec and `state.yaml`.
- **The `spec-run` subagent carries the skill** in its own instructions (the same render as `SKILL.md`), so a run
  dispatched by `spec-batch` does not read the skill first.
- **`queue.mjs changes <dir>`**: `none`, `hashes`, `other` or `untracked` for the uncommitted change of
  `state.yaml`. `gates.mjs --record` accepts a hash-only change (it goes into the gate commit) and still refuses any
  other; `spec-batch` and the loop commit a hash-only change left by an interrupted run.
- **Deferred verification, stated precisely**: a deferred task runs nothing a gate runs - no tests (not even its
  own), no typecheck, no lint or check, no build. 10 of 40 deferred runs in the measured repo ran typecheck or check
  anyway.
- Run `volante-kit sync` in each repo; the queue format is unchanged.

The dashboard (`ui/`, a separate package; the kit does not depend on it):

- **Dashboard** (`ui/`, a separate package - the kit itself is unchanged and still has no dependencies): a local web
  UI of one repo's queues, `volante-kit-ui [repo] --open`. Overview (what runs now, what needs attention, progress),
  tasks per queue with their definition, commit and diff, the inbox of user tasks, commits, the loop and gate run
  logs, and a live log of agent activity from Claude Code transcripts plus queue, git and gate events. Read-only,
  localhost only. React 19, Vite 8, TypeScript 7.
- **Dashboard: task time.** How long each task took (the sum of its agent runs, from the transcripts; `≈` from
  commit times when no transcript is left) and a live counter for a running task - in the task list, the task
  drawer (every run), the *Now* panel and per queue. The poll no longer starts `git` processes.
- **Dashboard: notifications.** A desktop notification (macOS Notification Center or terminal-notifier, Linux
  notify-send) and a toast in the dashboard when a task starts waiting for the user or the agent stops on one
  (`blocked`, `uncommitted`); tasks within 3 s become one notification. `--no-notify` turns them off.

## 0.4.0 - 2026-11-28

The factory run: tasks write code and tests, the gates run once per run, red gates come back as fix tasks. Queue
format 3: the state is `state.yaml`.

- **Format 3** (`docs/FORMAT.md`): `state.yaml` replaces `state.md` and `checks.md`. One entry per task with a
  `kind`: `task` and `fix` for the agent; `decision`, `action`, `session` and `check` for the user (they replace the
  `Decision:`/`User:`/`Session:` prefixes and the whole of `checks.md` - anything open is a task). Tasks born during
  a run are defined inline (`scope`, `read`, `done_when`); planned tasks keep their `### <id>` section in the spec.
  A `verification` block records the last gate run (green or red at a commit).
- **Strict YAML subset**: `queue.mjs` reads only YAML that every parser reads the same way (no anchors, flow
  mappings, folded or multi-line plain values) and reports anything else with a line number; it writes a canonical
  layout that quotes values another parser would type (`yes`, `12`, `1e5`).
- **`queue.mjs`** (replaces `lint-queue.mjs`, copied 1:1): `lint`, `next` (the task the loop takes - computed, not
  read by the model), `status` (one line per queue), `pending` (committed work no green gate run covers), `set`
  (change fields of one task without hand-editing YAML).
- **`gates.mjs`** (new, copied 1:1, with a generated `gates.json`): runs the gates once from the repo root, one log
  per gate; `<base>` in a command becomes the commit the unverified work starts at (for `nx affected` and the
  like, covering all unverified work: from the last green run, from where a red run started (`since`), or from
  before the oldest task of a never verified queue); for a red gate it names the suspect tasks (files in the output
  changed by their recorded commits, matched by hash) and with `--record` adds one `fix` task per suspect right
  after it, writes `verification` and commits `state.yaml` in a committed queue. It warns when tracked files have
  uncommitted changes (the gates then checked the working tree, not the commits alone). A red gate runs once more
  (`verify.retry`, on by default): green the second time is reported as flaky and gets no fix task. A fix task
  holds no gate output - only the gate, the suspect files and the command that shows the error - so nothing a test
  printed is committed with `state.yaml` (an earlier home-grown redaction of the output was removed: secret
  scanning belongs to a maintained tool, and `init` proposes a gitleaks gate when the repo has a gitleaks config).
  Logs go to a fresh private directory (`mkdtemp`, files created with mode 0600), as do the headless loop's logs. `--final` runs `verify.final` after green gates; `--only` runs the gates of one fix task.
- **Config**: `verify.mode` is `run` (new default: gates once at the end of a run), `spec` (also at spec
  boundaries - the old `batch`) or `task`; `verify.gates` and `verify.final` are named gates
  `{ name, run, fix? }`; `verify.parallel`. `verify.task` and `verify.batch` are gone.
- **Skills**: `spec-run` writes tests but runs no gate when the prompt says `Verification: deferred`; a `fix` task
  runs its own gates and must not delete, skip or weaken a test, an assertion, a type or a lint rule. `spec-batch`
  verifies the run when it stops (also unverified work of an earlier run), dispatches fix tasks outside the task
  limit (after a red gate only fix tasks run), at most two repair rounds, and reports the verification.
  `spec-run-loop.sh` does the same headless.
- **`volante-kit init`** detects the gates by technology: Node (scripts, `tsc`, `nx affected --base=<base>`),
  Python (mypy/pyright, ruff, pytest via `uv run`/`poetry run`), Rust, Go, Makefile; `verify.mode: run`.
- **Migration**: `volante-kit migrate` takes formats 1 and 2 to 3 in one step (backups in
  `.volante-kit/migrate-backup-<time>/`); `verify` commands become named gates, the mode keeps its behavior
  (`batch` -> `spec`); a table row with a wrong cell count stops only its queue; an addendum that mentions
  `checks.md` is reported.
- Tests: the YAML subset, the queue tool, the gate runner end to end in a git repo (attribution, fix task, repair,
  green), the headless loop with a stub `claude` in all three modes, gate detection per stack.

## 0.3.0 - 2026-11-28

English everywhere, queue format 2.

- **Format 2** (`docs/FORMAT.md`): English keywords - `state.md`, `checks.md`, columns `Task`, `Depends on`,
  `Date`, `Note`, statuses `done`, `blocked`, `waiting`, `uncommitted`, `none`, prefixes `Decision:` and
  `Session:`, spec sections and task fields in English, report labels `Queue:` and `Derived:`.
- **Migration**: `volante-kit migrate <repo>` (dry run) and `--write` (backs up the originals to
  `.volante-kit/format1-backup-<time>/`); `migrate --config <file>` for a draft config outside a repo. Only
  keywords change - titles, notes and prose stay in their language. `lint`, `sync` and `check` on a format 1
  repo point to `migrate`.
- **Content language**: `language.content` (default `English`, e.g. `Polish`, `Polish without diacritics`)
  replaces `language.diacritics`. Skill instructions are English; queue files and commit messages are written
  in this language.
- **Addendum**: `.volante-kit/addendum.md` with the sections `Hard rules`, `Verification`, `Acceptance`,
  `Review` (was `zasady.md` with Polish section names). `queue.unit`: `queue` (default) or `feature`.
- **`volante-kit init`**: creates `.volante-kit/` with the skills path (`.agents/skills` when present), the
  rules file (`AGENTS.md`/`CLAUDE.md`) and verification commands from `package.json` scripts in the repo's
  package manager.
- **`check`**: copies that do not match `.volante-kit/` with the same kit version (a config or addendum change
  without `sync`) are now an error; only a different kit version is a warning (`--strict` makes it an error).
- **Fixes in the skills**: a run that ends without task code (`blocked`, or the task stays `todo` behind a new
  `waiting` decision row) now commits the queue files in a committed queue, and the `spec-batch` acceptance
  expects the right number of commits for every outcome (before, a decision left an uncommitted `state.md`
  that stopped the next run); `spec-prep` runs `git add` on new queue files before `git commit -- <paths>`
  (which fails on untracked paths); a closed decision row is set to `done` by the user, as `state.md` now says.
- **Validator**: a `waiting` row without a `Decision:`/`User:`/`Session:` prefix is a warning.
- `runner.model` also accepts `haiku` and `inherit`. `bin/volante-kit.mjs` is executable; `--version`.
- Repo: `examples/` replaces the per-project fittings in `docs/adoption/`; `docs/ARCHITECTURE.md` replaces
  `docs/PLAN.md`.

## 0.2.0 - 2026-11-27

General rules from the first pilot moved into the core (repo-specific ones went to its addendum):

- `spec-run`: large files (over 1000 lines) are read in slices; new files get `git add --` before
  `git commit -- <paths>`; no `rebase` and no `stash`; on a blocker you revert only your own files; a "change
  to the repo rules -> rules file" row in the table of places.
- `spec-prep`: a large file is never in `Read` as a whole; an action from the Hard rules is a `waiting` row.
- `spec-batch`: with a branch per queue, the report gives the branch and the number of commits since the
  base.
- Schema: `branch.base` (default `main`).
- Addendum: the sensitive-files section was replaced by a review section - files to skip, sensitive files and
  review risks of the repo; rendered as a "This repo" section in the review reference.

## 0.1.0 - 2026-11-27

- Core `spec-prep`, `spec-batch`, `spec-run`, the `spec-run` agent, the `spec-run-loop.sh` loop and the review
  triage, extracted from the most mature project variant and merged with improvements from the others: many
  queues and `all`, queue validation before the loop, read-only paths, a secrets check, `waiting` prefixes, a
  "decision to task" branch, a queue table without arguments, reworking a document from outside the queue, a
  subagent fallback.
- No orchestrator-specific nodes, markers or lists.
- `config.schema.json` (format 1), an addendum with four sections and a 60-line limit.
- `lint-queue.mjs`: the format 1 validator copied into the repo.
- CLI `volante-kit`: `sync`, `check`, `diff`, `lint`, `render`; `kit.lock` with the hashes of the copies.
- `sync` never writes or deletes outside the repo (paths from the lock and the config), deletes only untouched
  copies; the schema rejects `..`, absolute paths and `~` in `queue.root` and `paths`. The repo boundary is
  computed after realpath: a file symlink or a directory symlink pointing outside the repo stops sync;
  symlinks inside the repo are allowed.
