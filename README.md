<p align="center">
  <a href="https://marcinmilewicz.github.io/volante-kit/"><img src="https://raw.githubusercontent.com/marcinmilewicz/volante-kit/main/docs/assets/favicon.svg" alt="volante-kit logo" width="96" height="96"></a>
</p>

<h1 align="center">volante-kit</h1>

<p align="center">
  <strong>A deterministic software factory loop for Claude Code.</strong><br>
  Same steps, same queue, same gates in every repo - and one dashboard across your machines.
</p>

<p align="center">
  <a href="https://github.com/marcinmilewicz/volante-kit/actions/workflows/ci.yml"><img src="https://github.com/marcinmilewicz/volante-kit/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://www.npmjs.com/package/volante-kit"><img src="https://img.shields.io/npm/v/volante-kit?label=volante-kit&color=4f5bd5" alt="volante-kit on npm"></a>
  <a href="https://www.npmjs.com/package/volante-kit-ui"><img src="https://img.shields.io/npm/v/volante-kit-ui?label=volante-kit-ui&color=4f5bd5" alt="volante-kit-ui on npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4f5bd5" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522-4f5bd5" alt="Node 22 or newer">
  <img src="https://img.shields.io/badge/dependencies-0-4f5bd5" alt="zero dependencies">
  <a href="https://claude.com/claude-code"><img src="https://img.shields.io/badge/made%20for-Claude%20Code-d97757" alt="made for Claude Code"></a>
</p>

<p align="center">
  <a href="https://marcinmilewicz.github.io/volante-kit/"><strong>Website</strong></a> ·
  <a href="https://marcinmilewicz.github.io/volante-kit/demo/"><strong>Live demo</strong></a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="docs/FORMAT.md">Queue format</a> ·
  <a href="docs/CHANGELOG.md">Changelog</a>
</p>

```sh
npx volante-kit init        # in your repo: the skills, generated from one core
npx volante-kit-ui --open   # the dashboard over all your queues
```

<p align="center">
  <a href="https://marcinmilewicz.github.io/volante-kit/demo/">
    <img src="https://raw.githubusercontent.com/marcinmilewicz/volante-kit/main/docs/assets/dashboard-demo.gif" alt="The volante-kit dashboard: an agent works through a task live - the queue, the task drawer and the live log update as it goes" width="880">
  </a>
  <br><sub>An agent at work, live in the dashboard (sample data) - <a href="https://marcinmilewicz.github.io/volante-kit/demo/">try the live demo</a>.</sub>
</p>

## How it works

A plan becomes a queue of small tasks. Each task is built by a fresh subagent, committed, and checked by your
gates - red ones come back as fix tasks.

<p align="center">
  <img src="https://raw.githubusercontent.com/marcinmilewicz/volante-kit/main/docs/assets/readme/how-it-works.png" alt="One run, end to end: spec-prep turns plan.md into state.yaml, the only memory; spec-batch hands each task to a fresh spec-run subagent, then runs the gates once; a red gate becomes a fix task" width="580">
</p>

Three skills do the work, and a fourth commits what is outside the queue:

- **`spec-prep`** turns a plan, a spec or a conversation into a queue: specs `NN-*.md` split into small tasks, plus
  `state.yaml` - the state of the queue and the only memory between runs.
- **`spec-batch`** works through a queue like a production line. Every task goes to a fresh `spec-run` subagent that
  writes code and tests, and the main session accepts each result. The gates (typecheck, lint, tests - whatever the
  repo has) run **once at the end of the run**; a red gate becomes a `fix` task for the task that caused it.
- **`spec-run`** does exactly one task in one context: load only that task, do it, record the state, commit, stop.
  It also runs by hand, or headless (`spec-run-loop.sh`: one `claude -p` per task, the gates at the end).
- **`commit`** commits outside the queue on a cheap model in its own context: the message comes only from the diff and
  the caller's note, in the repo's language and subject pattern, and the user is the only author.

<p align="center">
  <img src="https://raw.githubusercontent.com/marcinmilewicz/volante-kit/main/docs/assets/readme/term-spec-batch.png" alt="/spec-batch auth 8 in Claude Code: four tasks accepted from spec-run subagents, one check waiting for you, the gates red on one test, a fix task, the gates green, and a report" width="880">
  <br><sub>One <code>/spec-batch</code> run: tasks go to subagents one by one, the gates run once, a red gate becomes a fix task.
  An illustration of a session, not real output.</sub>
</p>

## Why a loop, not a prompt

- **Deterministic** - the same steps every run, the queue as the only memory, nothing left to the agent's mood.
- **Every repo** - one core, generated into each project; `check` catches a hand edit.
- **Every machine** - one dashboard follows the laptop and the homelab, over Tailscale or SSH.

## Requirements

Node 22 or newer, git and Claude Code, on Linux or macOS. Windows is not supported: the headless loop is a bash
script and nothing is tested there (WSL is Linux and works).

## Getting started

### 1. Install the CLI

The generated skills are committed in each project, so *using* them needs nothing installed. You need the CLI only
to create or update the copies (`init`, `sync`, `check`, `migrate`). It is on npm and has no dependencies:

```sh
npx volante-kit@0.9.0 init           # nothing to install: npx fetches it once and caches it
npm install -g volante-kit           # or put `volante-kit` on your PATH
volante-kit --version
```

Pin the version with `npx` (`volante-kit@0.9.0`): every machine then generates the same copies, and `check` does not
see a newer kit than the one in `kit.lock`. Update a global install with `npm install -g volante-kit@latest`.

### 2. Add the kit to a project

```sh
cd ~/dev/my-project
volante-kit init      # writes .volante-kit/config.json (+ an empty addendum.md) with detected values
$EDITOR .volante-kit/config.json
volante-kit diff      # what sync would create or change - writes nothing
volante-kit sync      # generates the skills and kit.lock
git add .volante-kit .claude && git commit -m "chore(volante-kit): 0.9.0"
```

`init` detects:

- **`paths.skills`** - `.agents/skills` if the repo keeps its skills there (link it for Claude Code with
  `ln -s ../.agents/skills .claude/skills`), otherwise `.claude/skills`.
- **`rules_file`** - `AGENTS.md`, or `CLAUDE.md` when only that exists.
- **`verify.gates`** for the repo's stack:
  - Node: `typecheck`/`lint`/`test` scripts in the repo's package manager, `tsc --noEmit`, `nx affected ... --base=<base>`
  - Python: mypy or pyright, ruff, pytest - through `uv run` or `poetry run`
  - Rust: `cargo fmt --check`, clippy, `cargo test`
  - Go: gofmt, `go vet`, `go test`
  - or the `lint`/`test`/`typecheck` targets of a Makefile

Check at least `queue.root` (where queues live, default `docs/specs`), `commit.example` (how a task commit starts)
and `verify.gates`.

> [!TIP]
> Run `volante-kit check` in the project's pre-commit hook. It fails when someone edited a generated copy, or
> changed `.volante-kit/` without running `sync`.

If the repo already has its own `spec-*` skills, `sync` stops. Move anything worth keeping into the kit or the
addendum, then `volante-kit sync --adopt` replaces them.

### 3. Use the skills

In Claude Code, inside the project:

| Command | What happens |
| --- | --- |
| `/spec-prep auth docs/plan-auth.md` | creates the queue `docs/specs/auth/` from the document: specs and `state.yaml` |
| `/spec-prep auth "add rate limiting to login"` | adds one task to an existing queue |
| `/spec-batch auth 8` | runs up to 8 tasks through subagents, accepts each one, runs the gates once, repairs red ones, ends with a report |
| `/spec-batch auth review` | the same, then a code review of everything the queue changed; on a finished queue only the review |
| `/spec-batch` | lists the queues with their ready and waiting tasks, and asks which to run |
| `/spec-run auth` or `/spec-run auth T01-03` | one task in the current session |
| `bash .claude/skills/spec-run/spec-run-loop.sh auth 5` | headless: one `claude -p` per task, then the gates and the repair rounds |
| `/commit src/auth -- why, what was checked` | a commit of the given paths outside the queue; the agent also calls it itself when you ask it to commit |

<details>
<summary><strong>What each command looks like in a session</strong> (illustrations, not real output)</summary>
<br>

`/spec-prep` - a plan becomes specs, tasks and `state.yaml`:

<img src="https://raw.githubusercontent.com/marcinmilewicz/volante-kit/main/docs/assets/readme/term-spec-prep.png" alt="/spec-prep auth docs/plan-auth.md: three specs with 4, 3 and 2 tasks, one check waiting for you, state.yaml with 10 tasks and the next one" width="880">

`/spec-run` - one task in one context: tests, state, commit, stop:

<img src="https://raw.githubusercontent.com/marcinmilewicz/volante-kit/main/docs/assets/readme/term-spec-run.png" alt="/spec-run auth T01-03: reads only the files of the task, writes 4 passing tests, marks T01-03 done in state.yaml and commits it" width="880">

Headless loop - one `claude -p` per task, then the gates:

<img src="https://raw.githubusercontent.com/marcinmilewicz/volante-kit/main/docs/assets/readme/term-headless.png" alt="spec-run-loop.sh auth 3: three tasks, each done by its own claude -p and committed, then the gates green at the last commit" width="880">

</details>

## Your part of the loop

The agents do the tasks; some are left for you.

- **`waiting` tasks are yours.** A `decision` (pick an option), an `action` (do something outside the repo), a
  `session` (work live with an agent) or a `check` (look at something on a device or in production). Write the
  outcome into `note` and set `status: done` - or run `/spec-prep <queue>` when it creates work - and the tasks that
  depend on it start moving again. `node .claude/skills/spec-prep/queue.mjs status docs/specs/*/` shows what waits.
- **Verification happens once per run.** `spec-batch` reports green, or the red gates and the fix tasks it is
  working through. A gate that was already red before the run is reported and left to you.
- **Code review is your call.** The report says whether the run deserves one (`review` or `skip`). Start it with
  `/spec-batch <queue> review`; what it checks and where your business rules go:
  [Code review and business rules](#code-review-and-business-rules).
- **Start a fresh session per stage.** Every message in Claude Code pays for the whole conversation so far, and a batch
  makes it long. Everything the loop needs is in the queue files, so run `/clear` after `/spec-prep`, after the report
  of `/spec-batch`, and before any other topic. In measured sessions 45% of the tokens went into other work done in the
  session of the batch; one small request there cost almost as much as a whole task.

> [!IMPORTANT]
> The headless loop cannot ask for permissions. Allow the Bash commands a run needs (git, node, your verification
> commands) in the project's `.claude/settings.json`. Claude Code reads those rules only in a directory you trusted:
> open `claude` in the repo once and accept the trust dialog - on every new clone or machine too - otherwise a run
> cannot commit and the loop stops.

### What a queue looks like

A queue is a directory (the format: [`docs/FORMAT.md`](docs/FORMAT.md)):

```
docs/specs/auth/
  01-login.md     spec: goal, map, shared rules, decisions, tasks (### T01-01 ...)
  state.yaml      every task (id, title, kind, spec, depends_on, status, commit, note)
                  + the last gate run
```

```yaml
format: 3
verification: { ... }          # written by gates.mjs: green or red at <commit>
tasks:
  - id: T01-01
    title: Login form
    spec: 01-login.md
    depends_on: []
    status: done
    commit: abc123456
  - id: T01-01a
    kind: check
    title: The form on a phone
    status: waiting
    done_when:
      - "On an iPhone: the form fits the screen and the keyboard does not cover the button."
```

## The dashboard

`volante-kit-ui` is a separate package (`ui/` here): a local web dashboard over the queues of one repo or of all
your repos.

- what is done and what is next, and what waits for you (with a ready command to close it)
- whether the work passed the gates, commits and run logs
- a **live log** of what the agents do right now: Claude Code sessions, `spec-run` subagents, the headless loop,
  gate runs

It only reads the repo, except that you can mark a user task done (a commit of `state.yaml`) and remove a queue - a
git commit you can undo. Details: [`ui/README.md`](ui/README.md).

```sh
cd ~/dev/my-project
npx volante-kit-ui --open        # or: npm install -g volante-kit-ui, then volante-kit-ui --open
```

Always on, on your tailnet, with your other machines' projects next to this one's:

```sh
npm install -g volante-kit-ui
volante-kit-ui service install --tailscale    # systemd / launchd + tailscale serve; prints the address
# on the other machine: the line this one printed
volante-kit-ui remote add mac https://my-mac.tail1234.ts.net:4317
volante-kit-ui service status
```

Step by step for a Mac and a Linux box on one tailnet, and for SSH only: [`ui/README.md`](ui/README.md).

## Configure a project

Everything a project can change is in `.volante-kit/config.json`. The full list with defaults is
[`config.schema.json`](config.schema.json), and [`examples/`](examples/) has complete setups. Unknown keys are an
error - a project cannot add its own settings or steps.

<details>
<summary><strong>All settings</strong></summary>
<br>

| Key | Default | Meaning |
| --- | --- | --- |
| `format` | (required) `3` | queue format version |
| `queue.root` | (required) | directory of the queues, e.g. `docs/specs`, `.scratch` |
| `queue.example` | (required) | an example queue name for argument hints |
| `queue.unit` | `queue` | what the skills call one queue: `queue` or `feature` |
| `queue.committed` | `true` | `false`: the queue is local (e.g. git-ignored) and only code is committed |
| `queue.cross_deps` | `false` | allow dependencies on other queues as `<queue>/<id>` |
| `commit.example` | (required) | pattern for the first line of a task commit |
| `commit.docs_scope` | `docs(<area>)` | prefix of commits with queue files only |
| `commit.coauthor` | `false` | end task commits with `Co-Authored-By: <model>` |
| `language.content` | `English` | language of queue files and commit messages, e.g. `Polish` |
| `rules_file` | `AGENTS.md` | the repo rules the skills refer to |
| `paths.skills` / `paths.agents` | `.claude/skills` / `.claude/agents` | where the copies go |
| `branch.mode` | `current` | `per-queue`: `spec-batch` switches to `<branch.prefix><queue>` |
| `verify.mode` | `run` | `run`: tasks write tests, the gates run once at the end of the run; `spec`: also at every spec boundary; `task`: every task runs the gates |
| `verify.gates` | `[]` | `[{ "name": "test", "run": "pnpm test", "fix": "..." }]` - the repo's checks; `<base>` in `run` = the commit the unverified work starts at |
| `verify.final` | `[]` | heavier gates once at the end, after the gates are green (pre-PR, e2e, build) |
| `verify.parallel` | `false` | run the gates at the same time |
| `verify.retry` | `true` | run a red gate once more; green the second time = flaky, reported, no fix task |
| `runner.model` | `opus` | model of the `spec-run` agent, in `spec-batch` and in the headless loop (`opus`, `sonnet`, `haiku`, `fable`, `inherit`) |
| `runner.extra_tools` | `[]` | MCP tools the subagent may use (`mcp__server__tool`) |
| `readonly_paths` | `[]` | directories outside the repo that tasks may read but never change |
| `review.mode` | `ask` | `ask`: a code review only on request; `auto`: also after every green `spec-batch` run that needs it |
| `review.base` | `origin/main` | the branch to compare with when the queue records no commit yet |

</details>

Repo-specific rules that no setting covers go into `.volante-kit/addendum.md`. It may contain only these sections,
at most 60 lines each, and their text is appended at a fixed place in the core:

```markdown
# my-project - volante-kit addendum

## Hard rules
- No `npm run deploy`, no writes to the production database.

## Verification
- SQL changes: also `npm run test:db` for the changed migration at the gate run.

## Acceptance
- The task commit contains no `.env` or `out/`.

## Review
Business rules: `docs/business-rules.md`.
Sensitive files: `server/auth/**`, `server/billing/**`.
```

After a change in `.volante-kit/`, run `volante-kit sync`.

### Code review and business rules

The gates say that the code works; the review says whether it does the right thing. It looks for broken business
rules, logic and security bugs, and differences from the spec - not for style.

**1. Write the rules down**, one checkable sentence each, e.g. in `docs/business-rules.md`:

```markdown
1. After the trial ends a user can read their data, but not change it.
2. Amounts are integers in cents, never floats.
```

**2. Point the reviewer to them** in the `Review` section of the addendum, as above, and run `volante-kit sync`. A short
list can stay in the section itself. A broken rule is a finding even when the tests pass and the spec does not mention it.

**3. Run it.** `/spec-batch auth review` works through the queue and, once the gates are green, reviews everything the
queue changed; on a finished queue it only reviews. With `review.mode: auto` every green `spec-batch` run that needs a
review gets one, for the changes of that run. The headless loop never reviews.

**4. What comes back.** A fresh subagent reads the rules and the task commits and changes nothing. Each finding names the
file, the broken rule and the scenario that goes wrong:

| Finding | What happens |
| --- | --- |
| `confirmed` - checked step by step in the code | a task in the queue, fixed in the same run and checked by the same gates |
| `decision` - rules contradict each other, or the fix changes the product | a `decision` task that waits for you |
| `plausible` - could not be checked | a line in the report only |

When you ask for a review in the middle of a conversation instead, you see the findings first and say whether to fix them.

Where a rule belongs depends on who has to know it:

| Rule | Where | Who reads it |
| --- | --- | --- |
| every task must follow it from the start | `AGENTS.md`, or `Hard rules` of the addendum | task runs and the reviewer |
| to be checked when the work is done | `Review` of the addendum, or a file it names | only the reviewer |
| applies to one feature | section 3 or 4 of its spec | runs of that spec and the reviewer |
| a script can check it | a test or a gate | nobody has to: it fails by itself |

## Keep many repos in sync

- **Change the kit, never a copy.** Edit `core/`, run `npm test`, preview on real repos with
  `volante-kit diff <repo>`, bump the version and `docs/CHANGELOG.md`. Then, in every project:

  ```sh
  for repo in ~/dev/project-a ~/dev/project-b; do volante-kit sync "$repo"; done
  ```

  Review `git status` in each one and commit it as `chore(volante-kit): X.Y.Z`.
- **Found a better rule while working in a project?** Put it into the kit (or, if it really is specific to that
  repo, into its addendum), then `sync`. A hand edit of a generated file is caught by `check` and blocks `sync`.
- **Another machine** needs only `git pull` of the project to use the skills. Install the CLI there only if you
  also run `sync`/`check` from it.
- **No global config, on purpose.** The copies must be reproducible from what is committed in the repo, or `check`
  would fail on the next machine. A setting every repo needs becomes a default (or a rule) in the kit.

## Under the hood

The kit is a zero-dependency Node CLI. It renders the skills from `core/` with each repo's
`.volante-kit/config.json`, writes them into the repo, and records their hashes, so a hand edit of a copy is caught.
Made for Claude Code (`.claude/skills`, `.claude/agents`). The design: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

```
volante-kit/core/*.tmpl  +  <repo>/.volante-kit/config.json (+ addendum.md)
                  |  volante-kit sync
                  v
<repo>/.claude/skills/{spec-prep,spec-batch,spec-run,commit}/   generated, committed, never edited by hand
<repo>/.claude/agents/spec-run.md
<repo>/.volante-kit/kit.lock                    kit version + hashes of the copies
```

## Commands

```
volante-kit init    [repo]                           create .volante-kit/ with detected values
volante-kit diff    [repo] [--config <file>] [--full]  what sync would change (writes nothing)
volante-kit sync    [repo] [--adopt]                 generate the skills, write kit.lock
volante-kit check   [repo] [--strict]                config valid, copies untouched and up to date
volante-kit lint    [repo] [--config <file>]         validate every queue of the repo
volante-kit migrate [repo] [--write]                 queues and config, format 1 or 2 -> 3
volante-kit migrate --config <file> [--write]        migrate only a config file and its addendum
volante-kit render  <config.json> <dir>              render the files into a directory (preview)
```

`repo` defaults to the current directory. `--config` lets you try a config that is not in the repo yet. `migrate`
without `--write` is a dry run.

<details>
<summary><strong>Upgrade from an older format</strong> (kit 0.1-0.3)</summary>
<br>

0.4.0 moved the queue to `state.yaml` (format 3): `state.md` rows become task entries, `Decision:`/`User:`/
`Session:` prefixes become kinds, the open items of `checks.md` become `check` tasks, and `verify` commands become
named gates. A format 1 repo (kit 0.1-0.2, Polish keywords) goes through both steps at once. Titles and notes are
not translated.

```sh
volante-kit migrate ~/dev/my-project           # dry run: every file it would change
volante-kit migrate ~/dev/my-project --write   # originals go to .volante-kit/migrate-backup-<time>/
volante-kit lint ~/dev/my-project
volante-kit sync ~/dev/my-project              # regenerate the skills, then review and commit
```

The migrated config keeps the verification you had (`verify.mode` `spec` or `task`); set `"mode": "run"` to run
the gates once per `spec-batch` run. A table row with the wrong number of cells stops that queue - fix it and run
`migrate` again. Any other tool that reads queues (an importer, a dashboard) has to understand format 3 before you
migrate the repos it reads. The full mapping is in [`docs/FORMAT.md`](docs/FORMAT.md).

</details>

## Contributing

Bug reports and focused pull requests are welcome. How to run the tests, the rules for changes, the end-to-end
run, the website and releases: [`CONTRIBUTING.md`](CONTRIBUTING.md). Every change goes into
[`docs/CHANGELOG.md`](docs/CHANGELOG.md).

## License

MIT - see [`LICENSE`](LICENSE).
