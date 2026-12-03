# monorepo-batch - volante-kit addendum

## Hard rules

- The hard rules in `AGENTS.md` (push, writes to a remote database, production builds, e2e runs nobody asked
  for, DDL outside a migration file) are a hard blocker: a `blocked` task or an `action` task for the user.
- Apply migrations locally and regenerate the database types as usual, also in runs dispatched by `spec-batch`.

## Verification

- SQL changes: `pnpm exec supabase test db <file>` for new and changed files in `supabase/tests/`.
- Changes in `public/locales`: `pnpm i18n:baseline`, then `git status --short i18n-baseline.json` is empty.

## Review

Sensitive files:

- `supabase/migrations/` (DDL, RLS, `SECURITY DEFINER` functions, grants),
- `**/server/**`, `apps/**/api/**`, route access and middleware,
- `libs/billing/**`, `libs/payments/**`, webhooks and workers.
