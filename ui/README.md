# volante-kit ui

A local dashboard for the volante-kit queues of one repo - or of all your repos at once: what is done, what is next,
what waits for you, whether the work passed the gates, and a live log of what the agents are doing right now.

```sh
cd ~/dev/my-project
npx volante-kit-ui --open           # nothing to install; or: npm install -g volante-kit-ui, then volante-kit-ui --open
```

`volante-kit-ui [repo...] [--scan <dir>] [--depth <n>] [--no-config] [--new] [--port <n>] [--open] [--no-notify] [--notify] [--read-only] [--allow-host <name>]` -
`repo` defaults to the current directory, the port to 4317 (the next free one when taken). Node 22.18 or newer, Linux
or macOS (notifications through `notify-send`, `terminal-notifier` or `osascript`; Windows is not supported). The
package has one dependency, `volante-kit` of the same release: the dashboard reads queues with the kit's own code.

Always on, on your tailnet, and the projects of your other machines next to this one's: `volante-kit-ui service
install --tailscale` - see *Step by step* below.

From a clone of the kit (to change the dashboard) the server is TypeScript run by Node directly, nothing to compile:

```sh
cd ~/dev/volante-kit/ui
npm install && npm run build        # once, and after a git pull of the kit
npm link                            # optional: puts this checkout's `volante-kit-ui` on your PATH
```

### Many repos: one dashboard

List the repos of your machine once, in `~/.config/volante-kit/ui.json` (or `$XDG_CONFIG_HOME/volante-kit/ui.json`) -
a file of yours, never of a project (a repo's committed `.volante-kit/config.json` holds no paths of one machine):

```json
{
  "scan": ["~/dev", { "path": "~/work", "depth": 3 }],
  "repos": ["~/clients/acme-app"],
  "exclude": ["~/dev/archive", "~/dev/**/tmp-*"],
  "worktrees": true,
  "remotes": [{ "name": "mac", "url": "https://my-mac.tail1234.ts.net:4317" }]
}
```

- `scan`: every checkout with a `.volante-kit/config.json` (and a `.git`) under the directory, down `depth` levels
  (default 2; `node_modules`, `dist`, hidden directories and the like are not entered, nor is a project itself);
- `repos`: repos shown always, a config.json or not; `exclude`: a directory and all under it, or a glob (`*` one
  level, `**` any);
- `worktrees` (default true): the git worktrees of every repo found, listed under it - an agent working in a worktree
  (Orca, `claude --worktree`) has its own transcripts and its own `state.yaml` there;
- `remotes`: the dashboards of other machines whose projects are shown too (see *Other machines* below).

Unknown keys and bad paths are reported (on the console and in the dashboard), like the kit's own config. The list is
read again every 30 s: a new repo shows up without a restart. `--scan <dir>` adds a scan for one run, `--no-config`
ignores the file, and repos named on the command line are added to it.

**One dashboard.** A running dashboard writes its port to `~/.config/volante-kit/server.json` (private, removed when it
stops). Started in another repo, `volante-kit-ui` adds that repo to the running dashboard and prints (or `--open`s)
its page there, instead of starting a second server. `--new` (or `--port`) starts a separate one.

### Over SSH

The server listens on the remote machine's `127.0.0.1` only, so the way in is an SSH tunnel. Started in an SSH session
(`SSH_CONNECTION` is set) it opens no browser over there; it prints the command to run on your own machine:

```sh
ssh -N -L 4317:127.0.0.1:4317 you@remote     # then open http://localhost:4317 locally
```

Another local port works too (`-L 4400:127.0.0.1:4317`, when your own dashboard already takes 4317). VS Code and
Cursor Remote SSH forward the port by themselves (the Ports tab). Desktop notifications are off over SSH - they would
appear on the remote machine; `--notify` turns them on. The toasts in the dashboard work either way. Without a browser
opener (`xdg-open` on a server without a desktop) `--open` only says so.

### Over Tailscale

`tailscale serve` puts the dashboard on the machine's tailnet name, over HTTPS, while the server itself stays on
`127.0.0.1`. Name the host it is reached by with `--allow-host` - without it the server answers `only localhost`:

```sh
tailscale serve --bg --https=4317 http://127.0.0.1:4317
volante-kit-ui --allow-host my-box.tail1234.ts.net      # then open https://my-box.tail1234.ts.net:4317
```

Give `--allow-host` only a name you trust (your tailnet, not `tailscale funnel`): a page served from it can read
everything the dashboard shows and, with the session token it hands out, remove queues and close user tasks (`--read-only` turns that off).

### Other machines: one dashboard over the repos of several

The repos on your laptop can show up on the dashboard of another machine (a homelab, say), next to its own. The laptop
runs its own `volante-kit-ui` (it reads its repos, transcripts and logs itself); the other dashboard follows it over
the network. List it in the other machine's `ui.json`:

```json
{
  "scan": ["~/dev"],
  "remotes": [{ "name": "mac", "url": "https://my-mac.tail1234.ts.net:4317" }]
}
```

- Its projects are listed with a `mac` tag (ids `mac:<project>`), in every view: all projects, waiting for you, the
  live log, toasts. Specs, commits, run logs, removing a queue and closing a task go to the laptop's dashboard (with its token).
- The full snapshot of a project (every task) comes only while someone looks at it; the rest is a small summary.
- The laptop asleep or off: its projects stay, greyed, with what was last known and when it was last seen - also after
  a restart (`~/.cache/volante-kit/ui/remote-<name>.json`). It is tried again every 2 s, growing to 30 s; when it wakes
  up it is followed again by itself.
- A remote's own remotes are not passed on: two dashboards may list each other.

On the laptop the dashboard must answer the name the other machine uses - over Tailscale (the server itself stays on
`127.0.0.1`):

```sh
volante-kit-ui service install --tailscale              # both at once, as a service - see below
```

### Always on: a service

`service install` makes the dashboard a user service that starts with your session - systemd on Linux, a launchd agent
on macOS - over the repos of `ui.json`. A `volante-kit-ui` started by hand in a repo then joins it.

```sh
npm install -g volante-kit-ui                  # a service cannot point into the npx cache
volante-kit-ui service install                 # writes the service, starts it, waits until it answers
volante-kit-ui service install --tailscale     # the same, and on the tailnet (see the steps below)
volante-kit-ui service status                  # the service, the dashboard, its tailnet address, ui.json, the log
volante-kit-ui service uninstall [--tailscale] # stops and removes it (and its tailscale serve entry); ui.json stays
```

- It writes `~/.config/systemd/user/volante-kit-ui.service` (Linux) or
  `~/Library/LaunchAgents/dev.volante-kit.ui.plist` (macOS), naming `node` and the launcher by absolute path - no
  login shell, so zsh or bash does not matter - with the `PATH` of the install, so it finds git and the notifiers.
- `--dry-run` prints the file and every command instead; start there to write the file by hand.
- Other options go into the service: `--allow-host <name>`, `--port <n>` (default 4317), `--read-only`,
  `--no-notify`.
- **Run `service install` again** after a node upgrade (nvm: the file names that node) and after
  `npm install -g volante-kit-ui@latest` - it rewrites the file and restarts the service.
- Logs: `journalctl --user -u volante-kit-ui -f` on Linux, `~/Library/Logs/volante-kit-ui.log` on macOS.
- Linux: the service starts at your login. On a machine you do not log into (a homelab, a server), also
  `loginctl enable-linger $USER` - `service install` reminds you when it is off.
- Without `ui.json` the service has no repos to show; `service install` says so.

### Step by step: a Mac and a Linux box on one tailnet

Both machines show their own projects and the other one's, and you open either from a phone on the tailnet too.

1. **Tailscale on both**, signed in to the same tailnet. In the admin console (DNS) turn on MagicDNS and *HTTPS
   Certificates* once. On Linux let your user configure `tailscale serve` once:
   `sudo tailscale set --operator=$USER`. On macOS the CLI of the Tailscale app is found by itself.
2. **The dashboard on both**, and the repos it shows:

   ```sh
   npm install -g volante-kit-ui
   mkdir -p ~/.config/volante-kit && echo '{ "scan": ["~/dev"] }' > ~/.config/volante-kit/ui.json
   ```

3. **The service on both**:

   ```sh
   volante-kit-ui service install --tailscale
   ```

   It finds the machine's tailnet name, starts the service with `--allow-host <that name>`, runs
   `tailscale serve --bg --https=4317 http://127.0.0.1:4317` and prints the address and the command for the other
   machine, e.g.:

   ```text
   OK the dashboard runs as a service: http://localhost:4317 (5 projects)
      on the tailnet: https://box.tail1234.ts.net:4317
      on another machine, to see this one's projects there: volante-kit-ui remote add box https://box.tail1234.ts.net:4317
   ```

4. **Each one follows the other** - run on the Mac the line the Linux box printed, and the other way round:

   ```sh
   volante-kit-ui remote add box https://box.tail1234.ts.net:4317         # on the Mac
   volante-kit-ui remote add mac https://my-mac.tail1234.ts.net:4317      # on the Linux box
   ```

   A running dashboard picks the change up within 30 s. `remote list` and `remote remove <name>` show and undo it.
5. **Check** with `volante-kit-ui service status` on each machine, and open both addresses. A Mac asleep stays on the
   Linux dashboard, greyed, until it wakes up.
6. **A Linux box you do not log into**: `loginctl enable-linger $USER`, so the service starts at boot.

Only your tailnet reaches these addresses (`tailscale serve`, never `tailscale funnel`): a page on them can close
user tasks and remove queues - `service install --tailscale --read-only` turns that off.

### Step by step: over SSH only

No Tailscale: the dashboard of the remote machine stays on its `127.0.0.1` and you reach it through an SSH tunnel.

1. **On the remote machine** (as in steps 2 and 6 above): `npm install -g volante-kit-ui`, a `ui.json`, then
   `volante-kit-ui service install` (without `--tailscale`).
2. **On your machine**, a tunnel - once (`ssh -N -L 4317:127.0.0.1:4317 you@box`), or for good in `~/.ssh/config`:

   ```text
   Host box
     HostName box.example.com
     LocalForward 4400 127.0.0.1:4317
   ```

   `ssh -N box` (or any `ssh box` session) opens it; then `http://localhost:4400`. Another local port than 4317, so it
   does not clash with your own dashboard.
3. **Its projects on your own dashboard** while the tunnel is open: `volante-kit-ui remote add box http://localhost:4400`.
   Without the tunnel they stay greyed, as a machine asleep.

## What you see

With more than one project the sidebar has two parts. On top, the views over **all projects**: *All projects* (who
works where, every project's progress, what needs a look - each row with its project's coloured chip), *Waiting for
you* (the user tasks of every project, with a filter per project) and the *Live log* (every project's events, a
project filter). Below, the **project switcher** - a dropdown of every project with an agent-working dot and the
number of tasks waiting, worktrees under their repo - and the views of the chosen project: its overview, commits, run
logs and queues. The chosen project is in the URL (`#/p/<project>/queue/<name>/<task>`), so a link (or a notification)
opens the right one; the dashboard remembers the last one. With one project it looks as it always did.

| View | What it answers |
| --- | --- |
| **All projects** | Every agent working now, in which project and on which task; a card per project (progress, queues, waiting, red, branch, last change); what needs a look in each, condensed to a line per kind. |
| **Overview** | Is an agent working now, on which task, doing what (last tool call)? What needs my attention (red gates, lint errors, blocked or uncommitted tasks, user tasks, unverified work, a kit/lock version mismatch, uncommitted files)? Progress of every queue and its next task. |
| **Queue** | Every task grouped by where it stands: running, blocked, ready (in loop order, `next` marked), waiting for you, later (dependency not done), done (verified by a green gate run or not). Filter and search. The lint result of `state.yaml`. The **Specs** tab renders the spec files. |
| **Task drawer** | Status, dependencies and what it unblocks (clickable), note, `done_when`, `read`, gates of a fix task, the definition (the `### <id>` section of the spec, or the inline `scope`), the task commit with its diff, the activity of this task in the log, and for a user task a **Done** button (below), with the equivalent `queue.mjs set ... status=done note=...` command for a shell. |
| **Waiting for you** | All `decision`, `check`, `action` and `session` tasks across queues, plus anything the agent stopped on. Each user task has a **Done** button, here and in its queue's task list. |
| **Live log** | One stream of: agent activity (prompts, tool calls, replies, tool errors) of Claude Code sessions and their `spec-run` subagents, including every `claude -p` of the headless loop; task status changes, new derived and fix tasks, notes; commits; gate runs (green/red); new loop and gate log files. Filter by source, problems only, queue, text; pause; follows the end until you scroll up. |
| **Task time** | How long each task took, or how long it has been running (a live counter) - in the task list, the task drawer (every run with its start and end), the *Now* panel, and per queue (agent time, average per task). |
| **Notifications** | When a task starts waiting for you (a `decision`, `check`, `action` or `session`) or the agent stops on one (`blocked`, `uncommitted`): a desktop notification - with the browser closed too - and a toast in the dashboard that opens the task. What already waited when the dashboard started is not news. |
| **Removing a queue** | A small grey trash icon next to every queue (in the sidebar, on its card and on its page). A click asks first; the confirmation removes the queue directory. A finished one (every task done, gates green) goes after one click; for any other the icon is fainter, and the confirmation lists the open work and the warnings and asks you to type the queue name. |
| **Commits** | Recent commits, task commits linked to their task, the full diff. |
| **Run logs** | The headless loop's `$TMPDIR/spec-run-<queue>.*` and `gates.mjs`'s `$TMPDIR/volante-kit-gates-<repo>-*` directories: every file, the growing one refreshed every 2 s. |

## Where the data comes from

The dashboard reads; the two things it writes are closing a user task and removing a queue (below), both on your
click. It never writes to the transcripts.

- **Queues** - `<queue.root>/*/state.yaml` and the specs, read with the kit's own `core/skills/spec-prep/queue.mjs`
  (`readQueue`, `lintQueue`, `nextTask`, `pendingVerification`), so the dashboard and the loop never disagree on
  what is next or what is verified. Config through `lib/config.mjs`.
- **Git** - `git status`, `git log`, `git show` in the repo.
- **Agents (opencode)** - opencode keeps its sessions in one SQLite database, `~/.local/share/opencode/opencode.db`
  (or `$XDG_DATA_HOME/opencode`), read-only through Node's own `node:sqlite`: the `session_v2` rows whose `directory`
  is the repo (a subagent has `parent_id`) and their `session_message` rows from the last seen `seq` on. The task and
  the queue come from the first prompt, as for Claude Code. A session is active while opencode marks it busy
  (`time_busy` after `time_idle`) and it changed in the last 10 minutes, or a subagent of it is active (spec-batch
  waiting for its spec-run). The newest answer of a busy session is logged once it is followed (a tool may still
  fail). No opencode, or another schema: this source is empty.
- **Agents (Claude Code)** - Claude Code transcripts in `~/.claude/projects/<repo path with dashes>/`: `<session>.jsonl` and
  `<session>/subagents/agent-*.jsonl` (+ `.meta.json`). Only appended bytes are read. The task of a session is the
  first task id in its prompt (the loop and `spec-batch` both name it), the queue is `<queue.root>/<name>` in it or
  the argument of `/spec-batch`. A session is active while its transcript changed in the last 90 s.
- **Task time** - every agent run of a task is one transcript (or one opencode session) whose prompt names the queue and the task (`do one
  run for the queue <root>/<queue>, task <id>` from `spec-batch` and the loop, or `/spec-run <queue> <id>`): its
  first and last timestamps are the run, and a task's time is the sum of its runs (a retry is a second run). Only
  the head and the tail of each transcript are read, and cached. A task whose transcripts are gone (Claude Code
  deletes old ones) gets an estimate marked `≈`: from the parent commit to the task commit, only when that gap is
  under 3 hours. Other sessions that merely mention a task id do not count.
- **Run logs** - the private temp directories the loop and the gate runner write, matched to the repo by the `.repo`
  file in them (kit 0.6.1+; older ones by the queue or directory name). Only real directories of this user are listed,
  never a symbolic link, and a log file is opened without following a link.

The server polls and pushes changes over server-sent events. The poll starts no process: HEAD and the branch are read
from the files in `.git`, transcripts and queues are `stat`-ed; `git status` runs in the background, lint and
verification are recomputed only when the queue's files or HEAD change, the commit list only when HEAD moves.

### Many projects at the cost of one

Measured on four real repos (one with 45 queues and 1200 transcripts): starting takes 0.4 s of CPU with the cache
below, and all four together cost about 1% of one core while an agent works in one of them - what the single-repo
dashboard used to spend on that one repo alone.

- **Hot and quiet projects.** A project is polled every second while an agent works there or something changed in
  the last two minutes; a quiet one every third second (quiet ones spread over different seconds). `git status` and
  the full rebuild follow the same pace.
- **Only what changed is read.** A queue's `state.yaml` is parsed again only when it changes; the git state of all
  queue directories is two `git` calls per change (not two per queue); an old transcript is not `stat`-ed again for
  minutes (a resumed session shows up within two); the temp directory (thousands of entries) is listed at most every
  3 s, once for all projects; opencode's database is read with one query for all projects, and only when it changed
  (`PRAGMA data_version`).
- **A restart reads only what changed since the last run.** What each transcript says about task runs, and the lint
  and verification of each queue (by HEAD and its files), are kept in `~/.cache/volante-kit/ui` (or
  `$XDG_CACHE_HOME`). Deleting it costs one slower start.
- **Loading does not block.** Projects are read one after another, each in its own turn of the event loop: the page
  answers at once and shows each project as it is read.
- **Small messages for the views over all projects.** The event stream carries, for every project, a summary of a
  few KB (totals, working sessions, running tasks, what needs a look) and its waiting list only when it changes; the
  full snapshot of a project (every task of every queue - over 500 KB in a big repo) goes only to a client looking at
  that project (`/api/events?focus=<project>`). Switching projects reconnects with `?after=<last event>`, so the log
  is not sent again.

## Notifications

The server sends them, so the dashboard tab does not have to be open: on macOS through Notification Center
(`osascript`), or through [terminal-notifier](https://github.com/julienXX/terminal-notifier) when it is installed -
then a click opens the task in the dashboard; on Linux through `notify-send`. Tasks that start waiting within 3 seconds
of each other (e.g. `spec-prep` adding eight checks) become one notification. `--no-notify` (or `VK_NOTIFY=0` for
`npm run dev`) turns them off; the sidebar shows whether they are on. A title from `state.yaml` goes to the notifier
as a separate argument, never through a shell or a built script.

## Closing a user task

A waiting `decision`, `check`, `action` or `session` task has a **Done** button (on the *Waiting for you* cards, in
its queue's task list and in the task drawer) - for the case where you did the check or confirmed it in a session and
nothing else closes it. The dialog takes an optional outcome that replaces `note` (required for a decision: the
answer); the server sets `status: done` and `date` with the kit's own `setFields` (what `queue.mjs set` does) and
commits `state.yaml` alone: `<commit.docs_scope>: <id> done (<kind>, closed in the dashboard)`. When `state.yaml`
already has uncommitted changes (an agent in the middle of a run) or is not in git, the file is written and left for
the next commit - the dashboard never commits someone else's half-done edit. Agent tasks (`task`, `fix`) are refused.
If the answer creates new work, run `/spec-prep <queue>` afterwards.

## Removing a queue

Every queue has a trash icon, and the server checks everything again on fresh data right before it removes anything.
A queue is *finished* when every task is `done` and the gates are green with no unverified work (`queue.mjs pending`)
- unless the repo records no verification (`verify.mode: task`, or no gates) - and nothing below warns about it. A
finished queue goes after one click in the confirmation. Any other (`removable.finished: false`; `removable.reason`
says what is open, `removable.warnings` what removing it now breaks: an agent working on it, another queue depending
on its tasks, uncommitted changes in its directory) needs its name typed, and the request carries
`{"unfinished": true}` - without it the server refuses, so a stale page cannot drop open work by accident; its commit
says `remove the unfinished queue <name> (<done> of <total> tasks done)`. The only queue that cannot go
(`removable.ok: false`) is one whose directory could not be checked; the dialog says why.

A tracked queue is removed with `git rm -r` in one commit of its directory alone
(`<commit.docs_scope>: remove the finished queue <name> (...)`); changes someone else staged stay staged, and a commit
a hook rejects restores the directory. The notice after it shows how to bring it back:
`git checkout <commit>^ -- <queue dir>`. A tracked directory with uncommitted changes goes to the system trash whole
first (the changes are kept there, not in git), then the commit records the removal; without a system trash that is
refused. A queue outside git (`queue.committed: false`) goes to the system trash
(macOS `~/.Trash`, Linux `~/.local/share/Trash`). Files outside the queue directory - a source document the spec was
made from, say - stay. `--read-only` turns the action off.

## Security

The server listens on `127.0.0.1` only and answers only requests whose `Host` is `localhost`, `127.0.0.1`,
`[::1]` or a name given with `--allow-host` - a web page on another origin cannot read it through DNS rebinding. The API is `GET` only, except
`POST /api/p/<project>/queues/<name>/remove` and `POST /api/p/<project>/queues/<name>/tasks/<id>/done`, which also need a localhost `Origin` and the session token from
`/api/session` in the `x-vk-token` header: another origin can neither read the token nor send that header without a
CORS preflight, which this server never answers. `POST /api/projects` (add a repo to watch, used by a second
`volante-kit-ui`) needs the same token, which the CLI reads from `server.json` (mode 600); a request with an `Origin`
must come from localhost. A project is addressed by its id only; the server maps it to the path it found itself. Specs are served
by file name within a queue directory, log files only from the listed run directories, commits only by hash. The
transcripts and logs it shows can contain anything an agent saw (commands, file contents): keep the dashboard on your
machine.

## Develop

```sh
VK_REPO=~/dev/my-project npm run dev    # Vite with HMR; the API runs inside the Vite server (plus ui.json; VK_NO_CONFIG=1: that repo alone)
npm run typecheck                       # TypeScript 7 (tsgo): the app and the server
npm test                                # node --test, the server against temporary repos and transcripts
npm run build                           # dist/, served by `npm start` / volante-kit-ui
npm run package                         # typecheck, tests, the npm package in pkg/, the smoke test - then npm publish ./pkg
npm run smoke                           # both packages from their tarballs in an empty directory: CLI, dashboard, closing a task
```

Layout: `server/` (Node, TypeScript with erasable syntax only), `src/` (React 19 + Vite), `shared/` (the JSON contract
between them, `types.ts`, and `summary.ts`, the project summary both sides compute from a snapshot), `test/`. On the
server, `registry.ts` finds the projects, `workspace.ts` holds one `Hub` (`hub.ts`) per project and drives them,
`app.ts` is the HTTP side.

This package is separate from the kit on purpose: the kit stays a zero-dependency CLI whose copies live in project
repos; the dashboard has dependencies (React, Vite, TypeScript) and is never generated into a repo. It imports the
kit's queue tool, so a queue format change is picked up here with no second parser - but a change to the format must
still be checked against `server/project.ts`.

The npm package (`npm run package`, `scripts/package.mjs`) differs from the checkout in two things. The server is
bundled into one JavaScript file, `pkg/server/main.mjs`, because Node does not strip TypeScript types under
`node_modules`; `bin/volante-kit-ui.mjs` runs `server/main.ts` when it exists and that file otherwise. And the kit is
not bundled: the imports of `../../core/skills/spec-prep/queue.mjs` and `../../lib/config.mjs` become `volante-kit/queue`
and `volante-kit/config`, the kit's `exports`, and `pkg/package.json` depends on the kit version of this checkout, so
the kit keeps its own files (`config.schema.json`, its version) next to its code. An import of any other kit file stops
the build - add it to the kit's `exports` first.

## Roadmap

1. **Actions from the dashboard** (opt-in `--write`): close a user task (note + `done`) through `queue.mjs set`, run
   `queue.mjs lint`, start `gates.mjs` and stream its output. Needs a CSRF token on top of the localhost check.
2. **Start and stop the headless loop** (`spec-run-loop.sh <queue> <n>`) from the queue view, with its output live.
3. **More notifications**: a gate turning red, the headless loop stopping, a run that exceeds its usual time.
4. **Codex transcripts** (`~/.codex/sessions`) next to Claude Code's and opencode's.
5. **History**: task timelines from `git log -p state.yaml` (when each task moved), gate durations, time per task
   kind and per spec.
