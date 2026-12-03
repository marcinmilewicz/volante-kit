# volante-kit - repo rules

The core of the task-queue skills for many repos. Design: `docs/ARCHITECTURE.md`, format: `docs/FORMAT.md`,
how-to: `README.md`.

## Rules

- Everything is in English: docs, templates, CLI messages, code, JSON keys and commit messages. The language an
  agent writes queue content in is a project setting (`language.content`), not a property of the kit.
- Zero npm dependencies in the kit (`bin/`, `lib/`, `core/`): it runs through `node`/`npx` on any machine without
  installing anything. The dashboard `ui/` is a separate package with its own dependencies; the kit never imports
  it, and it reads queues only through `core/skills/spec-prep/queue.mjs`. Changes there: `npm run typecheck` and
  `npm test` in `ui/`.
- The core (`core/`, `lib/`, `examples/`, docs) never names a real project or its paths. A trait of one repo
  goes into that repo's `.volante-kit/addendum.md`. Private per-project drafts live in the git-ignored `local/`.
- A new variation = a key in `config.schema.json` + a flag in `lib/context.mjs` + its use in a template + a test
  in `test/generate.test.mjs`. A template computes nothing itself.
- Do not add a new addendum section or a hook on a step - that is a channel for overriding the core, which the
  kit deliberately does not have.
- A queue format change (`docs/FORMAT.md`, `queue.mjs`) = a `format` bump, a migration in
  `lib/migrate.mjs` and a CHANGELOG entry.
- Every change to `core/`, `lib/` or the schema: `npm test`, `volante-kit diff` on real repos (or
  `diff --config local/adoption/<repo>/config.json`), a version bump in `package.json` and an entry in
  `docs/CHANGELOG.md`.
- Project repos are read-only for the kit until the user decides to run `sync` (or `migrate --write`) there.
- The kit's `exports` in `package.json` (`./queue`, `./config`) are the dashboard's whole API: the npm package
  `volante-kit-ui` imports them from the `volante-kit` of the same version. Moving or renaming those files = a
  change of `exports`.
- No `git push`, no tags and no `npm publish` unless the user asks. A release publishes the kit first, then `ui`
  (`npm run package`, `npm publish ./pkg`).
- `docs/` is also the GitHub Pages site (Jekyll, `main` /docs; `index.html` is the landing page). The `docs/*.md`
  stay plain Markdown without front matter (`FORMAT.md` ships in the npm package); the layout comes from
  `docs/_config.yml`. A content change to the how-to in `README.md` goes to `docs/index.html` too; preview with
  `npm run docs`. The dashboard demo in `docs/demo/` is generated: after a change to `ui/`, `npm run demo` in `ui/`.
