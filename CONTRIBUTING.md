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

`npm run e2e` runs the kit end to end with the real Claude Code on a fresh repo. It costs tokens and is not part of
`npm test`; run it when you change what a skill tells the agent to do.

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

## Releases

Maintainers release: a version bump in `package.json` (and `ui/package.json` for the dashboard), the CHANGELOG entry
dated, a tag, `npm publish`. Contributors do not bump versions or publish.

## License

By contributing you agree that your contribution is licensed under the [MIT license](LICENSE).
