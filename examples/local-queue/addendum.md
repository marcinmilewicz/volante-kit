# local-queue - volante-kit addendum

## Hard rules

- No real `claude -p` and no `claude` in any form (tests, "just to check"). Test the CLI runner against a stub
  (`CLAUDE_BIN=test/stub-claude.sh`); a check against the real CLI is a `session` task for the user.
- Do not read or change the real `~/.claude/` or `~/.claude.json`; tests and the CLI get a temporary `HOME`.
- `.claude/settings.json`, `.claude/settings.local.json` and `.mcp.json` are changed by the user - an `action` task.
- Servers only on `127.0.0.1` and a free port, PID remembered (`$!`) and `kill <PID>` before you finish. No `pkill`,
  `killall`, or `kill` by name or port.

## Acceptance

- Before the first dispatch: `git branch --show-current` is `main` and `git config --get core.hooksPath` is
  `scripts/hooks`.
