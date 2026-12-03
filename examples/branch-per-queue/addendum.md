# branch-per-queue - volante-kit addendum

## Hard rules

- **User files**: never delete, move or overwrite anything in `media/uploads/` (the only copy, outside git). Try
  things on copies in `out/spec-run/`; never commit `out/`.
- **Cost and the outside world**: no command that spends API credits or publishes (`npm run tts`, `npm run post`),
  not even with `--dry`. Publishing is prepared by the user.
- **The user's preview** (`npm run preview`): do not start or stop it, and never send it a POST.

## Verification

- A UI change: typecheck on the agent side; looks and behavior as a `check` task for the user (address, click, what
  to expect).

## Acceptance

- The task commit contains no `.env`, `.secrets/` or `out/`.

## Review

Also skip: `docs/`, `.claude/`, `public/**/*.json`.

Sensitive files, in this order:

- publishing and accounts: `scripts/lib/publish.ts`, the `/api/publish` route (public and irreversible),
- server safety: the POST allow-list in `server/app.ts` and every new route in `server/routes/*`, paths taken from
  parameters (`..`).
