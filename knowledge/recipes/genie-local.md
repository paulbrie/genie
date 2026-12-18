---
type: VPS Recipe
title: genie-local
description: Installs or upgrades genie-local (the server's own admin dashboard) as a job of its own on the server, which the Manager follows until it ends.
resource: https://github.com/paulbrie/genie/blob/main/packages/manager/src/default-recipes.ts
slug: genie-local
icon: MonitorCog
tags: [recipe, genie-local, provisioning, install, upgrade, detached-job]
timestamp: 2026-12-18T00:00:00Z
---

`genie-local` is the [Recipe](./recipe.md) that puts genie-local (the
`paulbrie/genie-local` repository: the admin dashboard, PostgreSQL, nginx, the
local MCP) on a server, or upgrades it in place. New servers get it from the
Manager's "Manage VM" panel (Install / Re-apply) or a project's Recipes.

# Why it runs as a job

genie-local's `deploy/install.sh` can wait **about an hour** for a person to
confirm the server's public host on its setup page, printing nothing meanwhile.
Until 2026-12-18 the recipe ran it in the foreground of its SSH session
(`bash install.sh | tee log`). On a new server that day the admin exec's
10-minute silence limit closed the channel during that wait; the next line
install.sh printed died on the closed pipe and the install with it, while the
Manager reported the recipe as installed (a silent close resolved as success)
and the owner went on to the next provisioning steps. Both halves are fixed:

* a quiet stretch is now an error ("Command timed out: no output for …"), never
  success (`idleIsError`, see [Recipe](./recipe.md#long-running-work-a-job-on-the-server-followed));
* the install and the upgrade no longer run in the session at all.

# What the recipe does

1. **A job is running** (the unit `genie-install` active, or the setsid job's
   pid alive with no exit status yet): it prints the follow line with
   `"attached": true` and stops. The Manager follows that job from the last
   6 KB of its log. A re-apply never starts a second install.
2. **An `install.sh` it didn't start is running** (by hand, or a Manager from
   before this change in a session of its own): it refuses with exit 1 and the
   pid, rather than race it.
3. Otherwise it checks the PAT and apt, installs git/curl/jq/psmisc, clones the
   repository to `/tmp/genie-local-src`, and starts a job:
   * **upgrade** when the tree (`/opt/project/admin/package.json` and `.git`)
     and `/etc/systemd/system/admin.service` are there and the last job on this
     boot was not a failed install;
   * **install** (from the start) otherwise, so a box whose first install
     failed or never reached its services is installed again cleanly. A setup
     page left running by an earlier attempt (`node …deploy/setup-server.mjs`
     holding :3001) is stopped first; `/tmp/genie-setup` is kept.

## The job

| | |
|---|---|
| Unit | `genie-install` (`systemd-run --collect`, `KillMode=control-group`, so stopping it stops what it started); without systemd, `setsid -f nohup` |
| Job dir | `/run/genie-install` (0700, root): `run.sh`, `pid`, `rc` (its exit status, written last), `reason` (why it failed), `kind`, `mode` |
| Secrets | `PUBLIC_HOST`, `ADMIN_PASSWORD`, `GENIE_VPS_TOKEN` go in `/run/genie-install/env` (0600), read once by the job and removed: never on a command line or in the unit's properties |
| Log | `/var/log/genie-local-install.log` (0640 root:adm), the previous run's kept as `.log.1` |
| Deadline the Manager follows for | 100 min for an install (the hour's wait included), 40 min for an upgrade |

The **install** job runs `deploy/install.sh` with `GENIE_INSTALL_DETACHED=1`
(and, under systemd, `INVOCATION_ID` set), then the same health check as
before (`admin.service` active, `/admin/login` answering 200 on :3000), then
removes the clone. The **upgrade** job runs the old in-session upgrade (fetch,
reset, Node, `npm install` in admin and tools, migrations, restart, privileged
helpers, code-server) as root, then the health check.

## Old and new install.sh

genie-local's `install.sh` is being made resumable and to detach itself when
it is started in a session. With this recipe:

* an **old** install.sh runs in the job, in the foreground, as it always did;
* a **new** one sees `GENIE_INSTALL_DETACHED=1` / `INVOCATION_ID` and should
  not detach again. If it does anyway (returns while a `bash …deploy/install.sh`
  process carries on), the job waits for that process to end (up to 2 h) before
  its health check, and the Manager keeps following the log.

Both write to the same log, so the Manager shows either.

# What the Manager shows

The recipe's last line is `GENIE_FOLLOW {…}`; the Manager follows the job
(see [Recipe](./recipe.md#long-running-work-a-job-on-the-server-followed)):
the log as it grows, then

* while the installer waits: "Waiting for you to confirm the host at
  `https://<domain>/?token=<code>` (setup code …)" (the domain from the
  instance or the TazCloud ingress; without one it describes the URL), again
  every 5 minutes, then "Host confirmed (…): the install goes on.";
* on success: "Done: the install finished successfully";
* on failure: the job's exit status and reason, the log's last 20 lines, and
  where the whole log is. Nothing that assumes a finished install runs.

Closing the panel stops the following, not the job; applying the recipe again
follows it. The recipe's commands include **Install job status**, **Tail
install log** and **Stop the install job**.

# Seeding

The script lives in `default-recipes.ts` (`GENIE_LOCAL_INSTALL_SCRIPT`,
`GENIE_LOCAL_JOB_SCRIPT`). Like every built-in recipe it is upserted by slug at
each Manager start, so the next start replaces the stored script; recipes are
not stored per server, so nothing needs migrating. A browser that loaded the
recipe list before then sends the old script until it reloads.

# Not covered

The bootstrap `setupShSnippet` still runs install.sh in the foreground of the
project's `setup.sh` (it isn't an SSH session the Manager holds open).

# Citations

[1] [GENIE_LOCAL_* — default-recipes.ts](https://github.com/paulbrie/genie/blob/main/packages/manager/src/default-recipes.ts)
[2] [The follower — vps/detached-job.ts](https://github.com/paulbrie/genie/blob/main/packages/manager/src/vps/detached-job.ts)
[3] [Tests — genie-local-recipe.test.ts](https://github.com/paulbrie/genie/blob/main/packages/manager/src/genie-local-recipe.test.ts)
