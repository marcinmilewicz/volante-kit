# Security

## Reporting a vulnerability

Report it privately through GitHub: the repository's **Security** tab -> **Report a vulnerability**. Please do not
open a public issue. Include the version (`volante-kit --version`, the volante-kit-ui version), the OS, and the steps
to reproduce. A fix goes into the next release, with credit in the CHANGELOG unless you prefer otherwise.

Only the latest release of `volante-kit` and `volante-kit-ui` gets security fixes.

## What is in scope

**The dashboard (`volante-kit-ui`)** is a local server that shows queues, git history, run logs and agent
transcripts - which can contain anything an agent saw.

- It listens on `127.0.0.1` only, and answers only requests whose `Host` is `localhost`, `127.0.0.1`, `[::1]` or a
  name given with `--allow-host` (against DNS rebinding).
- The API is read-only except closing a user task, removing a queue and adding a repo to watch. Those are `POST`s
  that need the session token in the `x-vk-token` header and, when the request has an `Origin`, a local (or
  `--allow-host`) one. The server never answers a CORS preflight, so another origin can neither read the token nor
  send that header. `--read-only` turns all writes off.
- `--allow-host <name>` is meant for the machine's Tailscale name behind `tailscale serve`. A page served from that
  name can read everything and, with the token, use the write actions - give it only a name you trust, never a
  `tailscale funnel` address.
- Files are reached by id, never by a path from the request: a project by its id, specs by name within a queue
  directory, log files only from the listed run directories (no symbolic links followed), commits by hash.

A response to a host that is not allowed, a write without the token, a bypass of the Origin check or a path escape
are all vulnerabilities.

**The headless loop (`spec-run-loop.sh`)** runs `claude -p --permission-mode acceptEdits` once per task, in your
repo, with your user's permissions and whatever `.claude/settings.json` of that repo allows. It runs the commands the
queue and the gates name. Treat a queue like code: run the loop only on queues and repos you trust.

**The CLI (`volante-kit`)** writes only where you point it: into the repo (`.volante-kit/`, the generated skills,
`kit.lock`, migrated queues) on `init`, `sync` and `migrate --write`, into the config you name with
`migrate --config <file> --write`, and into the directory you name with `render`. `diff`, `check` and `lint` write
nothing. A write anywhere else - a generated path escaping the repo, say - is a vulnerability.

Out of scope: what an agent does with the permissions you gave it, and the security of Claude Code itself (report
that to Anthropic).
