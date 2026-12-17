---
type: VPS Recipe
title: Genie Standard Setup
description: The baseline software Genie expects on every VPS — deploy user, Docker, Node 24, Claude Code, and the genie-stats service.
resource: https://github.com/paulbrie/genie/blob/main/packages/manager/src/default-recipes.ts#L59
slug: genie-standard
icon: Sparkles
tags: [recipe, bootstrap, vps, baseline]
timestamp: 2026-12-17T00:00:00Z
---

`genie-standard` is the foundational [Recipe](./recipe.md) that makes a bare VM
into a Genie-ready VPS. The Manager applies it as root over SSH; once it reports
`INSTALLED`, the per-VM "Genie" button goes active.

# Provisions

* The **`genie`** deploy user — passwordless sudo, same SSH key as the admin.
* **Docker** + the compose plugin (`docker compose`).
* **Node.js 24** + `npm`. Re-applying upgrades a node below the patched security
  release of its line (the floors live in `node-runtime.ts`, checked by the
  `node_is_patched` bash helper).
* **Claude Code** (`claude`) and **`dtach`** (used to persist terminal sessions).
* **`/opt/project`**, owned by `genie`.
* A **`genie-stats`** systemd service (the Manager syncs the stats bundle after install).
  It runs as `genie`, not root (it also writes in genie-local's `.activity`
  directory), with only `AmbientCapabilities=CAP_DAC_READ_SEARCH CAP_SYS_PTRACE`,
  the same two as `CapabilityBoundingSet`, and `NoNewPrivileges=yes`: the first
  reads any file (the root-only `sshd_config.d` files and host keys for
  `sshd -T`, other users' `/proc/<pid>/fd` for `ss -p`), the second lets `ss -p`
  name other users' sockets. The daemon only reads with them, but a hijacked one
  could read any file and, with the second, take over other processes. The same lines are in the
  drop-in `10-genie-postback.conf` that the Manager rewrites on every sync
  (the stats button, and after this recipe runs), so a server set up earlier
  gets them on its next sync without re-running the recipe. If systemd refuses
  them (an old systemd, a container without those capabilities), the sync
  writes `90-genie-no-caps.conf` taking them off again: the daemon runs as plain
  `genie`, the sshd values and port owners stay empty, and the sync says so.
  The daemon logs one line to the journal when `sshd -T` fails or `ss` shows
  sockets without an owner.
  Its samples go to `/run/genie/stats.jsonl` (tmpfs) as the last three only: each
  tick writes `stats.jsonl.tmp` and renames it over the file, so a reader (the
  admin's `stats.ts` and `stats-history.mjs` read the last parseable line) sees the
  old or the new file whole, and the size stays near 25 KB, across restarts too
  (a restart no longer empties it). Nothing is appended and nothing is on stdout
  (so not in the journal) when `--output` or the postback is used; a plain run
  with neither still prints the samples. A failed write is logged once and the
  loop goes on. Anything that held the file open or tailed it by descriptor would
  stop seeing updates after a rename; nothing known does.

# Schema

This is one row of the `recipes` table; see the [Recipe](./recipe.md#schema)
concept for the full field list. Notable values for this instance:

| Field    | Value                                                              |
|----------|-------------------------------------------------------------------|
| `slug`   | `genie-standard`                                                  |
| `label`  | `Genie Standard Setup`                                            |
| `icon`   | `Sparkles`                                                        |
| `port`   | `null` (provisions no single network service)                    |

# Check contract

The `checkScript` is a single idempotent expression that prints `INSTALLED` only
when **every** baseline artifact is present, else `NOT_INSTALLED`:

```bash
if id genie >/dev/null 2>&1 \
  && sudo -n test -s /home/genie/.ssh/authorized_keys \
  && command -v docker > /dev/null 2>&1 \
  && docker compose version > /dev/null 2>&1 \
  && command -v node > /dev/null 2>&1 \
  && command -v npm > /dev/null 2>&1 \
  && command -v claude > /dev/null 2>&1 \
  && command -v dtach > /dev/null 2>&1 \
  && [ -d /opt/project ] \
  && [ "$(stat -c %U /opt/project 2>/dev/null || stat -f %Su /opt/project)" = "genie" ] \
  && systemctl list-unit-files --type=service 2>/dev/null | grep -q '^genie-stats.service'; \
then echo "INSTALLED"; else echo "NOT_INSTALLED"; fi
```

## Two non-obvious decisions

These were bug fixes worth remembering when editing the check:

* **Docker group membership is deliberately *not* checked.** `usermod -aG docker`
  only takes effect on the user's next login, and even a fresh SSH session can
  hold a stale group list (NSS cache, logind, sshd PAM session reuse). Checking it
  made the button report `NOT_INSTALLED` right after a successful install. The
  docker group is a UX nicety, not a marker of "installed".
* **`authorized_keys` is read with `sudo -n test`**, not a bare `[ -s ... ]`.
  `/home/genie/.ssh` is mode `700` and owned by `genie`; when the saved SSH user
  is the image default (`ubuntu`/`debian`/`almalinux`) the unprivileged test
  silently fails on the unreadable parent dir and reports `NOT_INSTALLED` on every
  refresh. `sudo -n` is safe here because the install itself relies on passwordless
  sudo — if install succeeded, `sudo -n` works.

# Install notes

The `installScript` calls `force_ipv4_dns` (a [`${BASH_HELPERS}`](./recipe.md#shared-bash-helpers)
helper) before fetching the NodeSource `setup_24.x` script: that script runs its
own `apt-get update` against a Cloudflare-fronted host, which stalls over IPv6 on
TazCloud VMs. Patching `/etc/gai.conf` makes all subsequent DNS prefer IPv4.

# Citations

[1] [genie-standard recipe — default-recipes.ts](https://github.com/paulbrie/genie/blob/main/packages/manager/src/default-recipes.ts#L59)
[2] [Recipe concept](./recipe.md)
