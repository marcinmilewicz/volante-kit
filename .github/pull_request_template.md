## What and why

<!-- One or two sentences. Link the issue if there is one. -->

## Checklist

- [ ] `npm test` passes at the root
- [ ] A change in `ui/`: `npm run typecheck && npm test` in `ui/`
- [ ] An entry in `docs/CHANGELOG.md` (what changed for a user, and whether repos need a `sync`)
- [ ] A queue format change (`docs/FORMAT.md`, `queue.mjs`): a `format` bump, a migration in `lib/migrate.mjs`, a test
- [ ] A new variation: a key in `config.schema.json`, a flag in `lib/context.mjs`, its use in a template, a test in `test/generate.test.mjs`
- [ ] No npm dependency in `bin/`, `lib/`, `core/`
- [ ] `core/`, `lib/`, `examples/` and the docs name no real project or its paths
- [ ] Everything in English, `-` (spaced hyphen) instead of em dashes
