# Contributing

Bug reports, fixes and small focused changes are welcome. For a larger change - a new step, a new config key, a
queue format change - open an issue first, so we agree on the shape before you write it.

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (how the core becomes skills in a repo, and why) and
[docs/FORMAT.md](docs/FORMAT.md) (the queue contract) before touching `core/` or `lib/`.

## Setup and tests

Node 22 or newer (the dashboard: 22.18), Linux or macOS.

```sh
git clone https://github.com/marcinmilewicz/volante-kit.git && cd volante-kit
npm test                                  # the kit: CLI, generation, queue tool, gates, migrations - no install needed

cd ui && npm install
npm run typecheck && npm test             # the dashboard
```

To use your clone instead of the npm package: `npm link` in the root puts the clone's `volante-kit` on your PATH (a
symlink; `git pull` updates it), and `cd ui && npm install && npm run build && npm link` does the same for
`volante-kit-ui`.

### The end-to-end run

`npm run e2e` (`scripts/e2e.mjs`) goes through the README with the real `claude`: it installs the packed kit into an
empty directory, makes a small Node repo, runs `init`, `diff`, `sync` and `check`, `/spec-prep` on a plan, the
headless loop, closes the decision the plan asks for and runs `/spec-batch` on the rest. It passes when every task is
done with its own commit, the gates are green, the repo's tests pass, the code does what the plan says and `check`,
`lint` and `git status` are clean.

It costs tokens and is not part of `npm test`: a few minutes and about $1-2 with opus; `--model sonnet` is cheaper,
`--from-npm [version]` tests a published kit, `--keep` leaves the repo and the logs. Run it when you change what a
skill tells the agent to do, and before a release that changes `core/`.

To see what a core change does to a real repo, without touching it: `node bin/volante-kit.mjs diff <repo>` (or
`render <config.json> <dir>` into an empty directory).

## Rules

- **Zero dependencies in the kit.** `bin/`, `lib/` and `core/` use only Node's standard library: the kit runs through
  `npx` on any machine and its copies live in other people's repos. The dashboard (`ui/`) is a separate package with
  its own dependencies; the kit never imports it, and it reads queues only through `core/skills/spec-prep/queue.mjs`.
- **A new variation is a config key, not a branch in a template.** A key in `config.schema.json`, a flag computed in
  `lib/context.mjs`, its use in a template, a test in `test/generate.test.mjs`. A template computes nothing itself.
- **No override channels.** No new addendum section and no hook on a step: a trait of one repo goes into that repo's
  `.volante-kit/addendum.md`, and the core stays the same for everyone.
- **A queue format change needs a migration.** Anything in `docs/FORMAT.md` or `queue.mjs` that changes the files:
  bump `format`, add the step to `lib/migrate.mjs`, test it in `test/migrate.test.mjs`. The dashboard reads the same
  format - check `ui/server/project.ts` too.
- **Nothing project-specific in the core.** `core/`, `lib/`, `examples/` and the docs never name a real project or
  its paths.
- **English everywhere** - docs, templates, CLI messages, code, JSON keys, commit messages. The language an agent
  writes queue content in is a project setting (`language.content`), not a property of the kit. In prose, a spaced
  hyphen (` - `) instead of an em dash.

## Pull requests

One change per pull request, with its tests and an entry in [docs/CHANGELOG.md](docs/CHANGELOG.md) under the next
version: what changed for a user, and whether repos need a `volante-kit sync`. The pull request template has the
checklist.

## The website

`docs/` is also a Jekyll site for GitHub Pages (Settings > Pages: deploy from a branch, `main`, `/docs`): the landing
page `docs/index.html` and the documents of `docs/` as pages. `npm run docs` serves it at
`http://localhost:4000/volante-kit/` with the GitHub Pages gems in Docker (no Ruby needed); `npm run docs:build`
writes `docs/_site` once. A release bumps `kit_version` in `docs/_config.yml` with `package.json` (a test checks it).

The site's dashboard section is the real dashboard on sample data, built into `docs/demo/`. After a change to `ui/`,
refresh it with `cd ui && npm run demo`: it makes three sample repos in a temp directory, records what the server
sends for them (`ui/demo/fixture.json`) and builds the app in its demo mode (`src/demo.ts`, absent from the normal
build). `npm run demo:build` rebuilds from the recorded fixture only.

## Releases

Maintainers release: a version bump in `package.json` (and `ui/package.json` for the dashboard), the CHANGELOG entry
dated, a tag, `npm publish`. Contributors do not bump versions or publish.

The kit first - the dashboard depends on the kit of the same version:

```sh
npm publish                       # in the root: runs npm test first; the files are those of "files" in package.json
cd ui && npm run package          # typecheck, tests, the publishable package in ui/pkg/, then the smoke test
npm publish ./pkg                 # the ./ matters: `pkg` alone is a package name, `ui/pkg` a GitHub repo
```

The smoke test (`npm run smoke` in `ui/`, also the last step of `npm run package`) installs both packages from their
tarballs into an empty directory, as a user gets them, and runs `init`, `sync`, `check` and `lint` on a new repo with a
queue, then the dashboard: its app, the queue read through the kit, and closing a user task. It runs in a temporary
directory with its own `HOME`; `--keep` leaves the directory for a look. Run the kit's `npm test` and `npm run package`
on the lowest Node of `engines` (22) before a release too. A version on npm cannot be published again: bump it (and
`docs/CHANGELOG.md`) for every release.

## License

By contributing you agree that your contribution is licensed under the [MIT license](LICENSE).
