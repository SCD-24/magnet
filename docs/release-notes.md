# Release notes

Upgrade-time changes for operators, newest first. Each entry says who is affected and what to do.
Entries are keyed by the change that introduced them, not by version tag (the only tag so far is `v0.1.0`).

## The outside sign-up check now needs a clear refusal from Keycloak

**Who:** Compose installs with a public domain. **Action:** run the new `deploy/acceptance.sh --domain <name>` once from another host. No service needs a deploy or restart.

- An earlier PASS on the sign-up line did not prove that sign-up is closed. The old check passed whenever the answer had no registration form in it, also on a redirect or on no answer, and open sign-up normally answers this request with a redirect.
- The check now passes only when Keycloak answers 400. If the line `auth registrations (400 = sign-up closed)` says FAIL with 200 or 302, turn "User registration" off in the Keycloak admin console (realm `magnet`, Realm settings, Login) and run the script again.
- The expected answers come from reading the Keycloak 26.8.2 source. The new check has not run against a real Keycloak.

## `restore.sh` could restore only part of a backup, or miss a link or the version marker

**Who:** Compose installs that restore backups with `deploy/backup/restore.sh`. **Action:** update the checkout before the next restore. If you have already restored or rolled back with an older script, check that restore as described below. Backups do not change.

- An older script could print "restore: done" although `minio-data` (shared files), `computer-runtime-state` (agent computers), `proxy-data` (certificates) or `.agent-vm-image` was not restored. There was no warning. If the host already had that volume or directory, its old content could stay.
- To check an earlier restore, compare it with the backup. `age -d -i KEY FILE | tar -tf -` lists what the backup holds. `docker volume ls` shows the volume names, and `docker run --rm --network none -v VOLUME:/v:ro alpine:3.24 find /v -type f` lists the files in one. Copy VOLUME from the `docker volume ls` output: a mistyped name creates a new empty volume, which looks like missing data. `.agent-vm-image` is a directory, not a volume: run `find .agent-vm-image -type f` in the checkout. That a volume exists proves nothing, because starting the stack creates missing volumes empty. Matching names do not rule out old content if the host had data before the restore. If something is missing or you are not sure, restore again with the updated script and `--force`. That replaces everything written since the first restore. So first copy the backup you want to restore, with its `.sha256` file, to a directory outside `--out`, and then make a new backup. The new backup does not hold `computer-runtime-cold-tier`, the disks of agent computers that were idle, or in a failed state, for 30 days, and `--force` empties that volume. To keep those disks, follow "What the backup does not hold" in `deploy/backup/README.md` before you make the new backup. A backup run with `--max-age-days` or `--keep`, also a scheduled one, can delete the old file from `--out`.
- The script could read a match in the member list as "not found". The longer the list, the more likely this was. An archive with a symbolic or hard link could then be restored instead of refused, and the check that a backup is not newer than the checkout could be skipped with the warning "this backup has no files/VERSION".
- A good backup could also be refused with "the archive has no volumes" or "the archive has no TLS directory". Nothing was changed in that case; run the restore again with the updated script.
- If you restored a backup you did not make yourself with an older script, list its members with `age -d -i KEY FILE | tar -tvf -` and look for links and devices.
- `deploy/update.sh --rollback` runs the `restore.sh` of the release it goes back to, so a rollback to an older release still uses the old checks and can leave out the same parts. The checkout then holds the old script. To restore again, run `git fetch --tags origin` and `git checkout REF -- deploy/backup/restore.sh` in the checkout first, where REF is a release or commit that has this note. After the restore, run `git checkout HEAD -- deploy/backup/restore.sh` to put the old file back, because `update.sh` refuses a checkout with changes.

## Choose the provider first, then its model (follow-up of #291)

**Who:** everyone who sets a model for a tier or for an agent. **Nothing to do.** Saved choices stay as they are.

- The Fast, Balanced and Deep tiers, an agent's Model setting and the New agent dialog now have two fields: **Provider**, then **Model**. Provider lists only providers that offer you models, and Model lists only the models of that provider. You can type in either field to search.
- "Not set" and "Platform default (not pinned)" are now choices of the Provider field.
- Changing the provider clears the model. Saving, or creating the agent, is blocked until you choose a model or the empty choice. Going back to the saved provider brings the saved model back.
- While the model list is loading or could not be loaded, a tier that works no longer shows "(not connected)".

## Keep-awake checks keep the routine they come from (#299)

**Who:** operators whose agents keep background programs awake. **Deploy `agent-runtime` only. Optional: stop programs that a routine was already keeping awake.**

- A keep-awake check now takes over the routine of the task that started or last renewed the program. The secret's "Allow routines" switch and its audit event now apply to the check and, with `ROUTINE_GRANT_MODE=enforce`, so does the routine's command grant. A routine that relied on such a check to use a secret may need the switch turned on.
- Checks that were already repeating at the upgrade have no stored routine, and neither do the checks that follow from them. This lasts until the program stops or a task that comes from a routine renews it. To end it sooner, stop the program and, if you still need it, start it again from a chat.
- After a cold boot of the VM, any checks of a restored program follow the task that started it, not the one that last renewed it. They have no routine, so the switch, its audit event and the command grant do not apply to them until a task that comes from a routine renews the program again.
- Every check, from a routine or not, now starts with the outside-content labels of the task that started or last renewed the program. With `GATE_MODE` and `EGRESS_VM_GATE_MODE` both on `enforce` (the Compose and Helm default) and egress-proxy reporting, renewing and stopping a program still need no approval because of those labels. Otherwise a labelled check asks for approval; if nobody answers, the program may freeze when the VM sleeps.
- Every check now also belongs to the run of that task. "Allow for this run" covers later checks too, for at most 24 hours after it was given.

## Default agent instructions and development skills (#284)

**Who:** everyone who creates agents or uses the built-in development skills. **Nothing to do.**

- The default instructions and the agent templates (coordinator, developer, designer, QA, product manager) now ask for sourced facts, small scope and reuse of what exists. An agent that already has instructions keeps them.
- The built-in skills for planning, implementing, reviewing and testing code gained matching checks, for example against dead code and swallowed errors.

## Decision records in a thread: migrations 0353 to 0356 (#17, #277, #278)

**Who:** every install, for the migrations; users who want agents to keep agreed decisions. **Action:** apply the migrations as in any upgrade.

- An agent with the new `decision` tool can record a decision agreed in a thread (at most 1,000 characters each, 50 per thread). Records stay word for word when the thread is compacted, and the agent gets its own records of that thread as context.
- The tool is opt-in: no agent has it by default, and sub-agents cannot get it. When the agent has outside content in context, the record is stored with that label in every gate mode; the exception is content first read in the same batch of tool calls as the record. With the gate in enforce (the Compose and Helm default), recording from labelled content asks for approval first, unless a skip-all switch is on.
- A **Decisions** chip in the thread opens a read-only list. Records based on web content are marked.
- 0353 adds the table `runtime.decision_record` with row-level security and the role `agent_worker_decision`. 0354 adds the tool to the catalogue. 0355 and 0356 let memory-engine and platform-api read the records. Deleting an agent or a room deletes its records.

## Search and memory: choose an embedding model from a live list (#275, #276)

**Who:** users who set an embedding model in the account settings, under **Search and memory**. **Nothing to do.**

- The model field is now a searchable list read from the connected provider. A model ID that is not listed can still be typed and is kept.
- A saved provider without an API key is flagged and blocks **Save** until you add a key or choose another provider.

## Web app: settings, lessons and lower CPU use (#266, #272, #273, #274)

**Who:** all users of the web app. **Nothing to do.**

- Settings pages have a new layout with search and filters.
- The Lessons page shows groups next to their lessons, with filters, sorting, pages and bulk delete. Bulk delete cannot be undone. Lessons stored with an empty program name are now listed under their tool.
- The app uses less CPU while agents run, and avatars and timers rest when they are not needed.
- **Reload** in the new-version banner now loads the new build in an installed app (PWA). It clears the app's offline cache first.

## Compose Postgres allows 300 connections (#263)

**Who:** operators of a Compose install. **Action:** expect a Postgres restart on the next `docker compose up`.

- `max_connections` of the bundled Postgres goes from 200 to 300. Compose recreates the `postgres` container for it, so database connections drop briefly; upgrade when no agent is working.
- Each agent-worker process now opens up to 16 database connections and each agent-runtime process up to 20 (both were 10, the driver default). The new variable `PG_POOL_MAX` (1 to 200) overrides this for a service that has it set; Compose does not pass it on. If you run your own Postgres, check that its limit leaves room.
- Sub-agents that start together are now prepared in parallel. Those that use the same repository still take turns.

## Rooms and work items: pauses, approvals and turns (#261, #262)

**Who:** users with several agents. **Nothing to do.**

- Resuming a paused room now also wakes agents that were held by the wake limit, not only by the hop limit.
- A work-item wake that was held for approval now goes ahead once you approve it, unless the item has changed since or something else holds it, such as a paused room or the wake limit.
- Messages from another agent now wait their turn in a thread, as your own messages do. Delegated sub-tasks do not wait.
- Agents in a room see which members are active. Later wakes for the same work item outside a room reuse its thread instead of opening a new one.
- Stored replies and room posts now keep the outside-content labels of what the agent had in context. With the gate in enforce, a later step that reads them may ask for approval where it did not before.

## Agent computers: crashed VMs and shutdown (#260)

**Who:** operators who run agent computers with Firecracker. **Nothing to do.**

- When a VM's Firecracker process has died, computer-runtime now notices it on the next operation and cleans up, instead of treating the VM as registered.
- While computer-runtime shuts down it refuses to start computers (`shutting_down`).
- Waking a computer does its disk preparation in parallel and checks for readiness sooner.

## `COMPOSE_PROJECT_NAME`: uninstall, backup and restore check it (#229, #246, #252)

**Who:** operators who export `COMPOSE_PROJECT_NAME` in their shell. **Action:** run `unset COMPOSE_PROJECT_NAME`, or write the same value to `.env`.

- `deploy/uninstall.sh`, `deploy/backup/backup.sh`, `restore.sh` and `reapply-erasures.sh --store computer` use one rule for the project name: the environment, then `.env`, then the lower-cased directory name.
- If the environment and `.env` name different projects, each script stops before it changes anything.
- If only the environment sets it, and it is not the directory-name default, the scripts warn and use it. `uninstall.sh --purge` refuses instead, because it deletes volumes. See `deploy/backup/README.md`, "Limits".

## Restore: delete the VM directories of pending erasures (#179, computer-runtime-state)

**Who:** operators who restore with `/var/lib/magnet/erasure-ledger` entries. **Nothing to do otherwise.**

- New `deploy/backup/reapply-erasures.sh --store computer [--apply]`, after `--store uids --apply`, with `computer-runtime` stopped: for each user id in `deploy/rendered/erasure-uids` it counts (dry run) or deletes (`--apply`) every VM directory in `<project>_computer-runtime-state` whose `root/owner` file holds that id, then counts again and fails unless none is left. Only then it notes `<hash> computer-state <time>` in `erasure-reapplied`. The marker and `erasure-uids` stay and the proxy stays held back. - It runs one throwaway container from the image `restore.sh` uses (`MAGNET_BACKUP_IMAGE`), with no network, a read-only root and only that volume mounted. It does not start `computer-runtime` and refuses to run while it is up.
- A directory with no readable owner (no `owner` file, an empty or malformed one, or a link) is never deleted. It stops the run before anything is noted; check `computer.vm` and delete it by hand.
- It deletes no database row and does not touch `computer-runtime-cold-tier` (never in a backup).
- Tested with a fake `docker` and a real `sh` over a temporary directory tree; not run against a real Docker volume or on a Docker host.

## Restore: delete a re-erased account's MinIO objects (#179, fourth store)

**Who:** operators who restore with `/var/lib/magnet/erasure-ledger` entries. **Nothing to do otherwise.**

- New `deploy/backup/reapply-erasures.sh --store minio [--apply]`, after `--store uids --apply`: with only `minio` running, it counts (dry run) or deletes (`--apply`) the objects under `<user id>/` and `shared/<user id>/` in the shared-files bucket (`SHARED_FILES_S3_BUCKET`, from the environment, then `.env`, then `magnet-shared`) for each user id in `deploy/rendered/erasure-uids`. It lists again afterwards, fails unless those prefixes are empty, and only then notes `<hash> minio <time>` in `erasure-reapplied`.
- It deletes only those two prefixes of the listed users; `step-checkpoints/`, other users and other buckets are untouched. The marker and `erasure-uids` stay and the proxy stays held back. computer-runtime-state is still by hand.
- `mc` runs inside the `minio` container with that container's root login; ids go in on stdin and nothing secret is printed or put on a command line.
- Tested with a fake `docker` and a fake `mc`. Not run against a real MinIO or Silo container.

## Restore: delete a pending erasure's Vault keys (#179, fourth store)

**Who:** operators who restore with `/var/lib/magnet/erasure-ledger` entries. **Nothing to do otherwise.**

- New `deploy/backup/reapply-erasures.sh --store vault [--apply]`, after `--store uids --apply`, with only `vault` running and unsealed: for each user id in `deploy/rendered/erasure-uids` it lists everything under `secret/users/<id>/`, and with `--apply` deletes every key (all versions), lists again, and only if nothing is left notes `<hash> vault <time>` in `erasure-reapplied`. A second run deletes nothing.
- It makes a short-lived root token inside the `vault` container from the unseal key (as `infra/vault/init.sh` does), uses it only to create a 5-minute child token with the `magnet-services` policy, and revokes the root token on every exit path. It prints counts only. The marker and `erasure-uids` stay and the proxy stays held back; MinIO and computer-runtime-state are still re-erased by hand.
- Tested with a fake `docker` and a fake `vault`; not run against a real Vault or on a Docker host.

## Restore: re-open pending erasures in the restored Postgres (#179, third store)

**Who:** operators who restore with `/var/lib/magnet/erasure-ledger` entries. **Nothing to do otherwise.**

- New `deploy/backup/reapply-erasures.sh --store postgres [--apply]`, after `--store uids --apply`: for each user id in `deploy/rendered/erasure-uids` it makes the user's `registry.erasure_request` `running` with its grace period over (a new row, or a `pending` one moved on; a `running` one stays), in one transaction, reads it back in a second read-only session and notes `<hash> postgres-reopened <time>` in `erasure-reapplied`. A second run changes nothing. The account is then blocked (`erasure_pending`: no sign-in, API or routine, no new VM, every tool action refused by policy-guard). A wake or task seed in agent-runtime still creates a task and starts a model run for it; whether the model's final text reply is delivered is not verified (#179 N-b, agent-runtime does not read the account status yet).
- **It deletes no row.** The erasure worker removes the rows once its row stages exist (#1430, slice 3); until then they stay in the restored database, blocked. The marker and `erasure-uids` stay and the proxy stays held back. Vault, MinIO and computer-runtime-state are still by hand.
- It re-checks `erasure-uids` first (regular file, owner, no group/other write, line format, hashes in the marker) and refuses one hash that maps to several user ids, or one user id on several lines (exit 1, counts only, no override).
- Tested with a fake `docker` and a fake `psql`. The SQL was verified against a migrated PostgreSQL 17 (single-user backend, all migrations applied); not run on a Docker host.

## Audit event when the owner flips "allow in routines" on a secret (#198)

**Who:** operators. **Migration only (0348): no worker restart, no VM image change.**

- Turning a secret's `allow_unattended` switch on or off now appends one `policy.secret_allow_unattended_changed` event in the same transaction, with the secret's name and host, `from`, `to` and `changed_by` (the owner's user id). It never holds a value or token. A repeat write of the stored value appends nothing.
- The event is written by a trigger (a `SECURITY DEFINER` function of `runtime_owner`), so it covers every writer. `platform_api_secrets` gets no grant on the event log. The type starts with `policy.`, so triggers and runtime subscribers cannot read it.

## Restore: resolve the user ids of pending erasures (#179, second store)

**Who:** operators who restore with `/var/lib/magnet/erasure-ledger` entries. **Nothing to do otherwise.**

- New `deploy/backup/reapply-erasures.sh --store uids [--apply]`: with only `postgres` running, it reads the restored `registry."user"` in a read-only session, hashes each `oidc_subject` (sha256, as for Keycloak) and, with `--apply`, writes `<hash> <user id>` for the users whose hash is in `deploy/rendered/erasure-pending` to `deploy/rendered/erasure-uids` (mode 600). The Postgres rows, Vault, MinIO and the computer state volume are all keyed by that id, so this list is what a per-store re-erase starts from.
- It deletes nothing, notes no store as re-erased, and never removes the marker: the proxy stays held back. `restore.sh` removes `erasure-reapplied` and `erasure-uids` on every restore that reaches the marker step, whether or not the ledger has entries. Delete `erasure-uids` together with the marker. `--apply` refuses (exit 1, nothing written) when the restored registry has no user with an OIDC subject, and warns when fewer users resolve than the marker has entries.
- Tested with a fake `docker` and a fake `psql`; not run against a real Postgres or on a Docker host. The Postgres, Vault, MinIO and computer-state deletes are still by hand.

## Restore: re-apply pending erasures to Keycloak (#179, first store)

**Who:** operators who restore with `/var/lib/magnet/erasure-ledger` entries. **Nothing to do otherwise.**

- New `deploy/backup/reapply-erasures.sh --store keycloak [--apply]`: after `restore.sh`, `install.sh --render-realm` and starting only the data stores, it deletes the Keycloak users whose id hashes (sha256 of the user id) are in `deploy/rendered/erasure-pending`, reads the realm back, and notes progress in `deploy/rendered/erasure-reapplied`. Without `--apply` it only counts.
- It never deletes the marker: the proxy stays held back until you have run the other stores (`--store uids`, `postgres`, `vault`, `minio`, `computer`) and removed it yourself. The ledger writer is not built either: the hash in the ledger must be the sha256 of the Keycloak user id text.
- Tested with a fake `docker` and a fake `kcadm`; not run against a real Keycloak or on a Docker host.

## Restore holds the proxy back while completed erasures are pending (#179)

**Who:** operators of the Compose install with the bundled proxy. **A new one-shot `erasure-guard` is part of `deploy/compose/proxy.yml`; run `deploy/update.sh` or `up -d --build` with the installer's flags to get it. Nothing to do if you keep no erasure ledger.**

- `deploy/backup/restore.sh` now reads `/var/lib/magnet/erasure-ledger` (`MAGNET_ERASURE_LEDGER`), a host file outside every backup, and refuses a malformed, linked, unreadable, group/world-writable or foreign-owned one before it changes anything. Entries make it write `deploy/rendered/erasure-pending` before it touches a volume; the proxy does not start while that file exists (`update.sh` exit 5). Only a ledger that was read and has no entries removes an old marker; with no ledger the marker is kept.
- The guard holds back the proxy only. Every other service (for example the scheduler, agent runtime, worker, channel gateway, connector runner, computer runtime and OAuth broker) still starts and can act for a restored, erased account, so after a restore with pending erasures run `deploy/install.sh --render-realm`, start only the data stores (`postgres`, `vault`, `minio`, `keycloak`), re-apply the erasures by hand in each store (the erasure worker is in `agent-runtime`/`agent-worker`, which stay stopped), delete the marker, then start the stack.
- It does not erase anything itself. Re-apply each erasure by hand, delete the marker, start again. See `deploy/backup/README.md`, "Erasures and restore". The ledger writer and the per-store restore steps (Postgres, Vault, MinIO, computer state, Keycloak) are still open.
- Tested with the fake Docker of `scripts/*.test.mjs`; not run on a Docker host.

## Temporal server 1.32.3 and OpenTelemetry 1.47 (#30)

**Who:** operators of the in-cluster Temporal (Helm) and of the Compose stack. **Schedule a Temporal restart; no schema change, no data migration.**

- The Temporal server is now 1.32.3 everywhere: `docker-compose.yml` (`temporalio/server` and `temporalio/admin-tools`),
  the Helm subchart (`temporal` 1.8.0 → 1.9.0, whose default server image is 1.32.3) and the Magnet server image
  built from `infra/temporal-server` (stock `temporalio/server:1.32.3` base, pinned by digest). The Go module
  uses `go.opentelemetry.io/otel`, `otel/sdk`, `otel/trace` and `otel/log` 1.47.0 (what server 1.32.3 requires).
- Upstream v1.32.3 is a patch release (Nexus completion request ID validation, schedule migration validation,
  a system-role check on Elasticsearch search-attribute operations, pgx 5.13.0, Alpine package upgrades). Its
  `schema/` directory is identical to 1.32.2, so `temporal-schema` has nothing new to apply.
- Subchart 1.9.0 renames the namespace job's init container from `create-default-namespace` to `create-namespace-0`
  (`kubectl logs job/temporal-namespace-… -c create-namespace-0`). Its web UI image moves to 2.59.0.
- Roll out by deploying the new `magnet-temporal-server` image and restarting Temporal. Running workflows survive a
  frontend restart, but pick a quiet moment.
- Tested: Go build, vet and tests of `infra/temporal-server`, and the Helm render. Not run: the image build, the Compose
  stack and the kind smoke (`deploy/ci/check-temporal-tls.sh`); run them before deploying.

## Per-call prefix-layer hashes in the step call log (#91)

**Who:** operators of `agent-worker` (and anything that reads a step checkpoint). **Nothing to do on upgrade; deploy `agent-worker`. Rollback note: an old worker cannot read checkpoints written by the new one.**

- Each entry of a step's call log now carries `layers` (short sha256 hashes of the tools, system, context and message-history layers, salted with the user and agent id; never content) and `firstChangedLayer`. The call-log schema is strict, so a worker from before this change fails to parse a checkpoint that holds them. Before rolling `agent-worker` back, let in-flight steps finish (drain), or expect those steps to fail until the new worker is back.

## Helm: one value for `TEMPORAL_PAYLOAD_STRICT`, and optional alerts (#946)

**Who:** Helm installs that plan to turn strict payload mode on. **Nothing to do on upgrade; behaviour is unchanged (strict stays off).**

- `temporalPayload.strict` (default `false`) now feeds `TEMPORAL_PAYLOAD_STRICT` on agent-runtime, agent-worker and task-scheduler, so the rollback is one value (`--set temporalPayload.strict=false`, then restart the three services) instead of three `env` entries. The three per-service defaults are gone from `values.yaml`; an overlay that sets `services.<name>.env.TEMPORAL_PAYLOAD_STRICT` still wins for that service. `helm upgrade --reuse-values` keeps the old per-service `'false'` entries from an earlier release, and they win: before setting `temporalPayload.strict=true`, remove them (`--set services.<name>.env.TEMPORAL_PAYLOAD_STRICT=null`; a `null` entry counts as unset on Helm 3 and 4) or use `--reset-then-reuse-values`; the render fails if all three decoders still carry one.
- `temporalPayload.alerts.enabled=true` renders an optional `PrometheusRule` (Prometheus Operator CRD needed): a warning while plaintext is still accepted, a critical alert on failing workflow tasks once strict is on. **The services do not export the plaintext counter or the task-failure metric yet**, so the rules stay silent until a scrape target provides those series.
- Render and unit-tested only; not run against a live Temporal, Prometheus or kind cluster.

## Per-routine grant stage runs in shadow in the shipped deploy files (#860 S1)

**Who:** operators of policy-guard. **Behaviour change in logs only; decisions are unchanged. Deploy `policy-guard`. Rollback = set `ROUTINE_GRANT_MODE` to `off`.**

- `deploy/services.yaml` now sets `ROUTINE_GRANT_MODE=shadow` on policy-guard: Helm always, Compose through `${ROUTINE_GRANT_MODE:-shadow}` (set `ROUTINE_GRANT_MODE` in `.env` to change it). The Guard reads the routine's grant for an unattended routine's `exec`, `run_job`, `start_program` and `exec_root`, logs `routine grant would refuse (shadow)` where `enforce` would refuse, and decides as before. This starts the 7-day count that `enforce` waits for.
- The code default stays `off`: a Guard run without these files, or with the variable unset, reads nothing.
- Rollback = set `ROUTINE_GRANT_MODE=off` (Helm: `services.policy-guard.env.ROUTINE_GRANT_MODE`; Compose: `.env`) and upgrade. The Guard needs migrations `0303` and `0304`; run them before this deploy, or it logs an unreadable store in shadow.
- Only `off`, `shadow` or `enforce` are valid: `gen-deploy` (`pnpm deploy:check`) fails on any other value in `deploy/services.yaml`, and the Guard refuses to start with one.
- Do not set `enforce` yet: it waits for the 7-day shadow count and the user grant UI (#860 S4, S5).

## Agents can ask you a question with options: opt-in (#958)

**Who:** every user; nothing changes for an agent unless you switch it on. **Nothing to do on upgrade; deploy `platform-api`, `agent-worker` and `web-app`.**

- Agents can now pause a task and ask you one question with options (`ask_user`). It is **off**: it is not in the default tools, existing agents are not changed, and an agent that does not have it is not told it is missing.
- Switch it on for one agent with the **Questions** switch in that agent's Overview tab (after Notifications), or for new agents with **Ask the user** on the Tools page (Settings).
- It asks only where you can see the question: in a chat or room where you started the task. It does not ask in a routine, in a task another agent started, from a sub-agent, or on a Slack, Teams, email or SMS turn; there it asks in its reply instead.
- The task waits until you answer or the question expires (1 day unless the agent sets another time, at most 7 days).
- It no longer needs `NATIVE_DEVELOPMENT` (#1314). That removes the flag as a way to roll it back; to turn it off, switch it off per agent or on the Tools page. Setting the flag off no longer does it.

## A sub-agent never holds `ask_user` (#958)

**Who:** agents that have the `ask_user` tool and start sub-agents. **Behaviour change, nothing to do on upgrade; deploy `policy-guard` and `agent-runtime`.**

- `ask_user:*` is on the list of tools a sub-agent can never be granted, in the Guard and in `@magnet/runtime-contracts`. A sub-agent no longer inherits the tool by default, a spawn that names it is refused (`sub_agent_never_grantable`), and a call from a sub-agent is blocked. Before, the tool passed to sub-agents with the rest of the parent's tools and a question it filed went to a child thread nobody watches.
- Sub-agents that already exist keep their stored ceiling, but the Guard blocks the call at use.

## A routine run's sub-agents and delegated tasks meet the routine's grant (#860 M1, migration `0304`)

**Who:** operators of policy-guard and agent-runtime. **Deploy the migration, then `agent-runtime`, then `policy-guard` and `agent-worker`. Nothing changes while `ROUTINE_GRANT_MODE` is `off`.**

- Migration `0304_task_origin_routine` adds the nullable `runtime.task.origin_routine_id` and `policy.task_routine_origin(ulid)` (read-only, `SECURITY DEFINER`, `EXECUTE` only for the Guard's role, the caller's tenant only). Additive; a second run changes nothing.
- agent-runtime now stores, on a delegated child, a sub-agent's child and an agent-message wake task, the routine its parent task runs for or descends from. `routine_id` itself is unchanged (the run list and the overlap gate still count only the routine's own run).
- With `ROUTINE_GRANT_MODE=shadow` or `enforce`, the Guard reads the routine's grant for those tasks as it does for the run itself, so a routine's sub-agent can no longer run a command its grant does not name. Tasks created before the upgrade have no stored origin; the Guard finds the routine through the parent task and the run's root task.
- New reason `grant_origin_unresolved`: in `enforce`, an unattended task's `exec`, `run_job` or `start_program` is refused when its parent chain cannot be read, instead of being let through as "no routine". In `shadow` it is logged.
- Read the `routine grant would refuse` lines of the children under `shadow` before `enforce`. Wakes, keep-awake checks and restart continuations that do not come from a routine are unchanged.

## Routine grant Guard stage, off by default (#860 F3, migration `0303`)

**Who:** operators of policy-guard; nothing changes until `ROUTINE_GRANT_MODE` is set. **Deploy `policy-guard` (the migration first) and `agent-worker`; set `shadow`, then `enforce`.**

- The Guard can now refuse an unattended routine's `start_program`, `exec`, `run_job` and `exec_root` that the routine's grant does not cover. It is switched by `ROUTINE_GRANT_MODE` on policy-guard (`off`, `shadow` or `enforce`; unset is `off`, so nothing changes on upgrade). `shadow` only logs what `enforce` would refuse. The reasons are `grant_missing`, `grant_revoked`, `grant_expired`, `grant_not_yet_valid`, `grant_spec_changed`, `grant_unreadable`, `grant_command_not_granted`, `grant_action_not_covered` and `grant_limit_exceeded`, each with a hint to the model. See `docs/architecture/routines.md`.
- Migration `0303_policy_routine_grant_facts` adds `policy.routine_grant_facts(text)`: read-only, `SECURITY DEFINER`, `EXECUTE` only for the Guard's role. Additive; a second run changes nothing.
- Read the `routine grant would refuse` log lines under `shadow` before `enforce`: with `enforce`, an unattended routine's program start with no covering grant is refused with a `grant_` reason. The stage only refuses; it does not by itself allow a covered call.

## Routine grant store and routes (#860, migration `0299`)

**Who:** every install. **Nothing to do on upgrade; deploy `platform-api` after the migration. No behaviour changes.**

- Migration `0299_routine_grant` adds `scheduling.routine_grant` (RLS on `app.user_id`; `platform_api_routines` may select, insert and set `revoked_at`, nothing else; a trigger makes `revoked_at` set-once, so a revoked grant cannot be cleared). A routine's delete removes its grants.
- A grant is bound to the routine's `spec_hash` (agent, kind, event filter, prompt). A routine update that changes the schedule, timezone or delivery revokes the active grant.
- `GET`, `PUT` and `DELETE /v1/routines/{rid}/grant` store the per-routine grant of #860 section 1. `PUT` needs a fresh step-up. The grant is **not enforced**: nothing reads it to allow an unattended `exec`, `run_job` or `start_program`, which stay blocked or allowed exactly as before.
- Rollback: the table is new and unread, so dropping `platform-api` to the previous version is safe; the table can stay.
- Migration `0300_follow_up_ensure_revokes_grant` replaces `scheduling.plan_follow_up_ensure`: when it switches an off plan follow-up routine back on with a different schedule, it also revokes that routine's active grant, as a user edit of the schedule does. Additive; a second run changes nothing.
- Routine and grant API follow-ups (design review of the grant routes): routine responses (`GET` list, `POST`, `PATCH`) carry `spec_hash`; `GET /v1/routines/{rid}/grant` adds `state` (`active`, `expired`, `spec_changed`) and the server's `now`; a 400 on `PUT` names the command (`commands.1.action`) and says why for `exec_root` and a `desktop` mode. Additive; a client that ignores the new fields is unaffected.

## `ask_user` is refused on a Slack, Teams, email or SMS turn (#958)

**Who:** agents that have the `ask_user` tool and answer in an outside channel. **Behaviour change, nothing to do on upgrade; deploy `agent-worker`.**

- A task a user started from Slack, Teams, email or SMS now gets the tool error `not_available: no question can be asked in this task` for `ask_user`, instead of a question card that the channel user never sees and the task waiting until it expires. The prompt already told the model not to ask there; the worker now refuses it too.
- On a channel turn the error now ends with `Ask it in your reply instead.`, so the model asks in its reply and does not retry. Other refusals keep the text above.
- Web chat and room turns are unchanged. A turn whose source is unknown is unchanged (the existing thread and task checks still apply).

## The license server's public key is built in

**Who:** every install that runs `platform-api`. Nothing to do on upgrade.

- Magnet ships the deployed license server's public key in `LICENSE_PUBLIC_KEYS` (`packages/service-kit/src/license.ts`), with `kid` `2bz_mhuQTYGxQbgIrvAsBCc7pAFbm5wP-yvGdgZNlVg`. Leases from that server verify with no key step. Adding or rotating a key is in the next section.

## Licensing uses a signed lease; there is no trial; accounts are capped

**Who:** every install that runs `platform-api`, and anyone who runs a license server for Magnet. Set `MAGNET_LICENSE_SERVER_URL` to get more than one account, **but publish the privacy notice first** (the "Owner gate" bullet below).

- **No trial.** The 30-day trial is gone. Nothing runs a trial clock any more.
- **Unregistered means 1 account.** Without a valid lease the server allows one account.
- **Registering gives 3 accounts.** An approved user gets a lease with a cap of 3 (`max_accounts`). Set `MAGNET_LICENSE_SERVER_URL` to the license server, then add a key on the License page or in `MAGNET_LICENSE_KEY`.
- **Owner gate: privacy notice first, for the lease call too.** With `MAGNET_LICENSE_SERVER_URL` and a key set, platform-api sends `POST {url}/v1/leases` with the license key and the instance ID, at start, when a key is saved and about every 24 hours. The license server also sees the source IP address. The key ties the instance to a registration, so to a person. **No environment may set `MAGNET_LICENSE_SERVER_URL` until the privacy notice is published, names this call (key, instance ID, IP address, daily) and the legal basis is confirmed.** That is the same gate as for `MAGNET_LICENSE_HEARTBEAT_URL`, and it is an owner decision that no code checks. No deploy file in this repository sets the URL, and `infra/usage-report-url.test.ts` fails if one does. What is sent is listed in [docs/license.md](license.md#what-the-license-server-sees-and-what-to-do-before-you-set-the-url). Do not publish a license server URL, or tell operators to set it, before then.
- **Upgrading can suspend accounts, administrators too.** A server that was over its cap after the upgrade suspends its extra accounts until it has a valid lease. A suspended account is refused with `account_suspended`, administrators included. Accounts from before account approval have no stored email, so at first no listed administrator can be told apart and the oldest approved account is kept. A listed administrator who then signs in with a verified email is restored on that sign-in (migration `0251` stores the email), within the cap. If no listed administrator has an approved or suspended account, nobody can reach the license page: put the email of the kept account (the oldest approved one) in `MAGNET_ADMIN_EMAILS`, restart platform-api and sign in with it.
- **Clock: only your own clock going back counts.** The state becomes `invalid` with reason `clock_rollback` only when this server's clock is more than 5 minutes behind the last server time it stored from an earlier answer. A license server whose clock runs ahead does not cause it: a new answer is never judged against its own `server_time`, and the stored time is never later than the time the answer arrived. The License page then says "This server's clock went back by more than 5 minutes since the last license check"; set the correct time on this server and the next renewal clears it. See [docs/license.md](license.md), "Clock".
- **Adding or rotating a license server's public key.** Magnet accepts a lease only when its `kid` is in `LICENSE_PUBLIC_KEYS` in `packages/service-kit/src/license.ts`. Add the key from `pnpm keygen` as `['<kid>', { kty: 'OKP', crv: 'Ed25519', x: '<x from the public JWK>' }]`, then ship a Magnet release. The map is compiled in; nothing else can add a key. A lease whose `kid` is not in the map is refused.

Details are in [docs/license.md](license.md).

## Plaintext Temporal payloads are logged and counted (#946 step 2, observe only)

**Who:** every install that runs Temporal with `TEMPORAL_PAYLOAD_KEY`. **Nothing to do on upgrade; deploy `agent-runtime`, `agent-worker` and `task-scheduler`.**

- When one of these services decodes a Temporal payload that is not `binary/encrypted` and `TEMPORAL_PAYLOAD_STRICT` is off, it still accepts it, and now also logs a `warn` line with `event: "temporal.plaintext_payload_decoded"`, the `service`, a short `encoding` label (`json/plain`, `none`, ...), `since_last_line` and the running `total`. The first one is logged at once, then at most one line a minute per process. The line holds no payload data.
- Use it to decide when strict is safe: after this release has run, alert on any such line. Turn `TEMPORAL_PAYLOAD_STRICT` on only when none has appeared for the longer of the namespace retention and your longest-running workflow (check that `notificationDigestWorkflow` has continued as new since this release).
- Not counted: `policy-guard` (Rust) has no counter; it encrypts its signal when it holds the key, and the three services above count what they receive from it. A deployment with no `TEMPORAL_PAYLOAD_KEY` (Compose dev) writes and reads plaintext by design and logs nothing.
- Behaviour is otherwise unchanged. Strict mode still throws before it would count.

## `TEMPORAL_PAYLOAD_STRICT`: refuse unencrypted Temporal payloads (opt-in, #946)

**Who:** every install that runs Temporal with `TEMPORAL_PAYLOAD_KEY`. **Off by default; nothing to do on upgrade.**

- With `TEMPORAL_PAYLOAD_STRICT=true` (or `1`), `agent-runtime`, `agent-worker` and `task-scheduler` throw when they decode a Temporal payload that is not `binary/encrypted`. Without it, plaintext is still passed through, so anything that can write to Temporal can still plant a plaintext input or signal. Strict mode rejects plaintext. It does **not** authenticate the sender or bind a payload to its workflow: all services share one key, so someone who can write to Temporal could copy an encrypted payload from one workflow into another. Each approval signal carries its approval id inside the encryption and a workflow only accepts its own ids, so no way to exploit this is known today. Binding payloads to workflows, or a separate key for `policy-guard`, is design work tracked on #946.
- **Do not turn it on until every writer encrypts and old plaintext has finished.** Writers: the three services above and `policy-guard` (its `approvalResolved` signal is sealed since #1079 **only when it holds the key**, which production requires; a policy-guard without the key sends a plain signal that strict mode rejects, so the approval never resumes the task. `policy-guard` has no flag of its own and does not decode). Workflows started before `TEMPORAL_PAYLOAD_KEY` existed hold plaintext in their history: under strict mode a task that is still running then fails on its next decode. Let tasks finish, or cancel them, first. Payloads that our code did not write (signals sent from the Temporal CLI or UI, failure details the server creates, data from older versions) have **not** been checked against strict mode and would fail the task too.
- A value other than `true`, `1`, `false`, `0` or empty is a startup error (a typo never silently leaves it off). Strict without `TEMPORAL_PAYLOAD_KEY` is a startup error too.
- Compose: set `TEMPORAL_PAYLOAD_STRICT` in `.env`. Helm: the services take it from `env` (`TEMPORAL_PAYLOAD_STRICT: 'false'` in the chart values); override it in your overlay.
- Unit-tested only (parsing, decode refusal). **Not run against a live Temporal** (the test server cannot start in this sandbox), and no rolling upgrade with mixed old and new pods was checked.

## model-gateway stays not ready after a restart with a dead Vault token (#819)

**Who:** Helm installs. Nothing to do.

- If the first `renew-self` call of a starting model-gateway is refused (400 or 403), it now asks `auth/token/lookup-self` once (the `default` policy allows it). A token Vault refuses there too makes `/healthz` answer 503 at once, so a pod restarted by the liveness probe no longer comes back green with a dead token. A token Vault still accepts is ready until its own TTL is over. Nothing else about the probes changed, so a pod with a dead token is now restarted and shown not ready until the token is replaced (`helm-issue-tokens.sh`).
- Unit-tested with a mocked `fetch`; **not run against a live Vault or a cluster.**

## `deploy/install.sh` refuses an unsupported system (#1020)

**Who:** someone about to run `deploy/install.sh` for a new install. An install that already exists is not touched, and `--render-only`, `--verify` and `--render-realm` are unchanged.

- The preflight now stops, before it looks at Docker, on anything other than Debian 12 or 13 or Ubuntu 22.04 or 24.04 on x86-64, and says what it found. Supported systems are written in `deploy/proxy/README.md` ("Supported systems").
- If you ran the installer on another system before, it may have worked; it is now refused. There is no flag to skip the check yet. Say so on #1020 if you need one.
- Tested only against a fake `/etc/os-release` and `uname`; **not run on a real Debian or Ubuntu host.**

## model-gateway does not follow a Vault redirect (#819)

**Who:** every install. Nothing to do.

- model-gateway's calls to Vault (credential reads and writes, and `renew-self`) now set `redirect: 'error'`, so a redirect answer from the address in `VAULT_ADDR` fails the call instead of sending the `X-Vault-Token` header to the redirect target. oauth-broker, egress-proxy and the shared renewal code already refused redirects. A single Vault does not redirect. A standby node of an HA Vault redirects (307) only when it cannot forward the request to the active node (from the Vault docs, not checked here); if you run HA and see `redirect` errors, point `VAULT_ADDR` at the active node or at a load balancer.
- Unit-tested with a mocked `fetch`; **not run against a live Vault.**

## Compose `spire-agent` keeps the Docker socket: accepted risk, with its conditions (#819)

**Who:** every Compose install. Nothing changes and there is nothing to do on upgrade; this entry records a decision. Helm installs are not affected (`spire.enabled: false`, no Docker socket).

- **The risk.** `spire-agent` is the one Compose service that mounts `/var/run/docker.sock`, and it also runs with `pid: host` and `label=disable`. Whoever controls that container can control the Docker daemon, which is root on the host. Compose stays dev-grade and single-user, loopback-only (see the README and `deploy/compose/production.env`).
- **Why the socket stays.** The SPIRE unix workload attestor selects on uid, gid, path or sha256 of the caller. `agent-worker` (the SPIFFE delegate) and its sibling `agent-runtime` both run as uid 10001 with the same node binary (`deploy/docker/node-service.Dockerfile`), so a unix selector cannot tell them apart; only the docker attestor's Compose service label can. `pid: host` is needed for any selector, because the agent resolves the caller's PID from the admin socket. So switching `infra/spire/agent.conf` to the unix attestor alone is not feasible without first giving `agent-worker` its own identity.
- **What a socket-free Compose would need** (not built; needs a live Docker host to test): (1) a distinct uid for `agent-worker` and a `unix:uid:<n>` selector in `infra/spire/bootstrap.sh`. `pid: host` stays, and the selector then matches any host process with that uid, which is weaker than a Compose label; or (2) a read-only Docker API proxy (only `GET /containers/{id}/json`) mounted instead of the socket, which keeps the label selector and drops the socket but not `pid: host`. Both are unverified designs. Nothing was run.
- **Conditions of the acceptance** (security review, comment on #819: https://github.com/SCD-24/magnet/issues/819#issuecomment-7217235053):
  - the image is pinned by tag and digest (done in #1095), bumped together with the `spire-server` build stages and the chart's SPIRE version;
  - `spire-agent` stays the only service with the Docker socket or `pid: host` (pinned by `infra/compose.test.ts`);
  - the risk stays named in the comment above `spire-agent` in `docker-compose.yml`, in the README and in `deploy/compose/production.env`;
  - Helm never uses the Docker socket;
  - a socket-free design is a separate follow-up, not part of this acceptance.
- Documentation only, plus a test that these statements stay true. Reasoned from the files and the #819 comment; **not run against Docker or a live SPIRE.**

## `deploy/status.sh` reports whether the Compose stack is healthy (#1020)

**Who:** Compose installs made with `deploy/install.sh`. Optional; nothing changes if you do not run it.

- `deploy/status.sh [--wait SECONDS] [--light]` lists every service with `OK` or `FAIL` and exits 0 only when each long-running service is running (and healthy, where it has a healthcheck) and each one-shot (`migrate`, `vault-init`, `signup-guard`, ...) exited 0. Exit 1 is not healthy, 2 is "cannot tell" (no `.env`, Docker or Compose unreadable). It prints no logs or secrets. See `deploy/proxy/README.md`, "Stack health".
- With `COMPOSE_PROFILES=tools`, `seed-agent` no longer shows `FAIL` ("no container"): it is started with `docker compose run --rm`, which leaves no container, so the script now shows it as `OK` unless a container of it exists and did not exit 0.
- Tested with a fake `docker` (`node --test scripts/status.test.mjs`). **Not run:** a real Docker host; the exact `docker compose ps --format` output of your Compose version is assumed, not observed.

## Compose: `vault-init` revokes a per-service Vault token that `.env` no longer names (#819)

**Who:** Compose installs. Nothing to do on upgrade; it acts the next time you rotate one of the `VAULT_*_TOKEN` values.

- Until now, editing `VAULT_MODEL_GATEWAY_TOKEN`, `VAULT_OAUTH_BROKER_TOKEN`, `VAULT_EGRESS_PROXY_TOKEN` (or the deprecated `VAULT_DEV_ROOT_TOKEN`) and running `docker compose up` created a token under the new value and left the old one valid for its whole TTL (87600h by default). Now `vault-init` writes the accessor (never the token value) of each live token to `token-accessors/<service>` on the `vault-init-data` volume (mode 600, one per line) and, on a later run, revokes the recorded accessors that are no longer the current token of that service.
- It revokes only a token that is an orphan with exactly the policies `default` and `magnet-<service>` and the display name `token-magnet-<service>` (the same checks as `helm-issue-tokens.sh revoke-previous`; a revoke by accessor also revokes child tokens). Any other token is reported with its accessor on stderr, left alone and dropped from the record. An accessor Vault calls invalid is already gone. A lookup or revoke that fails for another reason keeps the accessor and prints a WARNING; `vault-init` still succeeds and tries again on the next `up`. It never revokes a token that any service currently uses.
- **An old token is recorded the first time the new `vault-init` runs with it**, and a later rotation then revokes it. If you change a `VAULT_*_TOKEN` in the same update that brings this change, the old value is never recorded (the same happens if the record step is skipped, which prints a WARNING): revoke that old token by hand. In the `vault` container run `read -r -s VAULT_TOKEN && export VAULT_TOKEN`, paste the old value, then `vault token revoke -self`. This keeps the value out of the command line and shell history and needs no root token (Vault's `default` policy allows it). Not run against a real Vault. The record is in `vault-init-data`, so `backup.sh` and `restore.sh` carry it.
- With `VAULT_REVOKE_SHARED_TOKEN=1` (or once the shared token is retired), `vault-init` records no new accessor for `VAULT_DEV_ROOT_TOKEN`, but it still revokes by accessor a shared token that an earlier run recorded and that was rotated before it was retired (infosec I2 on #1121). Helm: `helm-issue-tokens.sh` now refuses a TTL or max TTL of `0` (such as `0h`), which Vault reads as "no explicit max"; and its operator capability list names `sudo` on `auth/token/create`, which `issue` needs for `-orphan`.
- Tested with a stand-in `vault` CLI (`pnpm --filter @magnet/infra test`). **Not run against a real Vault or Docker:** the JSON shape of `vault token lookup -format=json` (`accessor`) and `vault write -format=json auth/token/lookup-accessor` (`orphan`, `display_name`, `policies`), the exact text of Vault's "invalid accessor" error, and that the root token of `vault-init` may call `lookup-accessor` and `revoke-accessor`.

## oauth-broker and egress-proxy renew their own Vault token (#819)

**Who:** every install. Nothing to do; model-gateway already did this.

- On start, each service calls `auth/token/renew-self` on its `VAULT_TOKEN` and again at half of the lease Vault reports (at least 30 s, at most one day apart; a network error or 5xx is retried after 60 s). The token value does not change, so no restart is needed. The `default` policy already allows the call.
- A 400 or 403, or a token that is not renewable, stops renewing and logs `vault token renewal stopped` at error level; the service keeps running until the token expires. Renewing does not lift the token's max TTL: tokens are still bound by `max_lease_ttl` (or the explicit max TTL), so the rotation interval is now the new `VAULT_SERVICES_TOKEN_MAX_TTL` (an explicit max TTL set by `vault-init` and `helm-issue-tokens.sh issue`; default 87600h on Compose, the TTL, 2160h, on Helm), and `VAULT_SERVICES_TOKEN_TTL` is only the renewal window. Tokens that already exist keep the max TTL they were created with (none, so the system `max_lease_ttl`): on Helm run `issue` and `revoke-previous` again to get a bounded token.
- Unit-tested with a mocked Vault and a paused clock; **not run against a live Vault or Docker.**

## model-gateway `/healthz` goes 503 when its Vault token has expired; `uninstall.sh --purge` refuses a `.` path component (#819)

**Who:** every install. Nothing to do.

- When model-gateway's renewal loop has stopped by itself (400/403 or a token that is not renewable) and the last lease Vault granted is over, `/healthz` answers 503 `not_ready` with the reason, so `docker compose ps` and the Helm probes show it instead of staying green until every Vault call fails. Until the lease is over, and when no renewal ever succeeded, health is unchanged.
- `deploy/uninstall.sh --purge` refuses a `MAGNET_TLS_DIR` with a `.` component after a directory name (`tls/.`, `tls/./ca`), as it already did for `..`. It failed closed before (`rm` refuses `.`); now the refusal says why.
- Unit-tested with a mocked Vault and a manual clock, and with the stub-docker script tests; **not run against a live Vault, Docker or a cluster.**

## Daily usage report scheduler, off by default; migration `0248` (#977 slice F2b)

**Who:** every install runs migration `0248`. **Helm without `dbBootstrap` and other-named logins need a grant.** Nothing is sent unless an owner sets `MAGNET_LICENSE_HEARTBEAT_URL`.

- **Migration `0248_usage_report_log`.** Creates the `NOLOGIN` role `platform_api_usage_report` (it may run `registry.count_accounts()` and use `runtime.usage_report_log`, and nothing else) and the table `runtime.usage_report_log` (one row per UTC day: outcome, reason, HTTP status, receiver host and the three counts; never the URL, body, key, key id or instance id). Additive, no existing table is touched, no down step. `platform-api` does `SET LOCAL ROLE platform_api_usage_report` in short transactions, so **its login role must be allowed to `SET ROLE` to it**. The migration grants it to the dev login `magnet_platform_api` when that login exists. On Helm without `dbBootstrap` and on any login with another name, grant it once: `GRANT platform_api_usage_report TO <platform-api login> WITH INHERIT FALSE, SET TRUE;`. Without the grant, the report logs `count_error` or a claim error (Postgres code only) and sends nothing; nothing else breaks.
- **Off unless set.** The scheduler starts only when `MAGNET_LICENSE_HEARTBEAT_URL` is an `https://` URL without credentials **and** `NODE_ENV=production`. A set but unusable URL logs one warning (`url_not_https`) and stays off. No default, no proxy setting: a network that needs a proxy cannot report.
- **Owner gate: privacy notice first.** No deploy file in this repository sets the URL, and `infra/usage-report-url.test.ts` fails if one does. That is all the code can enforce. **No environment may set the URL until the privacy notice is published and the lawyer has confirmed the legal basis.** This is a decision for the owner, and no check covers it.
- **What it does.** One attempt per UTC day, started between 30 and 90 minutes after boot at the earliest, never at startup, spread over the day by a fixed per-instance offset. The database claims the day (unique `day`), so a second replica or a restart sends nothing more. A failed day is not retried. The key status is read again on every attempt, so an expired or revoked key stops the report.
- **Check.** `select day, outcome, reason, http_status, host from runtime.usage_report_log order by day desc` (as a superuser or `runtime_owner`). A `pending` row that never finished still counts as that day's attempt.

## Optional light Compose override: no object store, no computer feature (#1017 Part C)

**Who:** nobody has to act. The default stack is unchanged. This is for a small single-team install that does not need shared folders or agent computers.

- Start it with `docker compose -f docker-compose.yml -f deploy/compose/light.yml up -d`. It needs Compose 2.24 or later (the file uses `!reset`).
- It removes `minio`, `minio-init`, `computer-runtime` and `computer-cold-tier-init`. Shared folders answer 503, agents get no `computer@*` tools, and a tool result over 16 KiB is not checkpointed. SPIRE stays, on purpose: without it every agent would share one Guard certificate.
- Keep the `MINIO_*` and `COMPUTER_*` values in `.env`: Compose still reads them. Back up the light stack with `deploy/backup/backup.sh --light` (and `export COMPOSE_FILE=docker-compose.yml:deploy/compose/light.yml` so the stop and start use the same files): it skips `minio-data` and the two computer volumes when they are missing. Without `--light`, a missing volume still stops the backup, as before; `restore.sh` creates only the volumes the archive holds. Run on a fake Docker only, not a real host.
- **Updating a light install:** pass `--light` to `deploy/update.sh` (update and `--rollback`). It adds `deploy/compose/light.yml` to every Compose call of the script and passes `--light` to `backup.sh`. Without it the script uses only `docker-compose.yml` and `proxy.yml` (its own `-f` flags ignore `COMPOSE_FILE`), so an update would start MinIO and the computer services again and the backup would stop on the missing volumes. `deploy/install.sh` does not know the override: start a light stack by hand. Check it with `deploy/status.sh --light`; without `--light` the script would list the removed services as `FAIL` (no container). `update.sh --light` is tested with the fake `docker` only.
- Read from each service's config and merged with a Compose parser library; **not run on Docker**, idle memory not measured.

## `deploy/update.sh` updates and rolls back a Compose install (#1020)

**Who:** Compose installs made with `deploy/install.sh`. Optional; the manual runbook still works.

- `deploy/update.sh --ref <tag|commit> --out DIR --recipient age1...` takes an encrypted backup first (it stops if that fails), then fast-forwards the checkout, recreates `vault` first when its config changed, and starts the stack with the installer's flags. Keep `--out` outside the repository (a lock file or backup inside it makes the tree dirty and later updates refuse to run). It never rewrites `.env`, never touches a volume and never unseals Vault. `--rollback --identity FILE` restores the pre-update backup at the pre-update commit and loses what was written after the update. See `deploy/backup/README.md`, "Update and roll back".
- `--keep N` (at least 2) makes the update's backup rotate old backups in `--out` like `backup.sh --keep` (the rollback target is never deleted). Without it nothing is deleted.
- `--max-age-days D` (#178) on `backup.sh` and `update.sh` deletes backups in `--out` older than `D` days by the time in the file name, after the new backup is complete. It is the 30-day retention rule when run with `30` (daily cron example in `deploy/backup/README.md`). Unlike `--keep`, it also deletes an old rollback target (exempt only while younger than `D`). Without it nothing expires by age. Tested with the fake `docker` only.
- Needs a pinned `MAGNET_IMAGE_TAG`, or `--build-from-checkout` (the Magnet images are built from the checkout; there is no image signature check yet).
- `deploy/uninstall.sh --uninstall` stops the stack and keeps all data; `--purge` deletes the 12 named volumes, `.env`, the TLS directory and the rendered files after a typed domain and a recent backup (or `--no-backup`). Deleting does not scrub the disk; see README "Uninstall and purge".
- Tested with a fake `docker` (`node --test scripts/update.test.mjs scripts/uninstall.test.mjs`). **Not run:** a real Docker host, a real migration, a real Vault recreate.

## policy-guard encrypts its Temporal signal; Temporal payload keys can rotate (#946)

**Who:** every install that sets `TEMPORAL_PAYLOAD_KEY` (Helm: Vault `magnet/temporal/payload-codec`). Nothing to do if the key is already set for the other three services.

- policy-guard now gets `TEMPORAL_PAYLOAD_KEY` too (same Vault path and key as agent-runtime, same Compose variable) and encrypts the `approvalResolved` signal with it. With `NODE_ENV=production` it **refuses to start without the key** (like the three TypeScript services). Without a key (dev, Compose) the signal stays plain JSON.
- `TEMPORAL_PAYLOAD_KEY` may list up to 8 keys with distinct ids, comma separated: `<newId>:<b64>,<oldId>:<b64>`. The first encrypts, all decrypt. Format and the two-step rotation: Helm README, "Temporal payload encryption". A single key behaves as before.
- Rolling update: agent-runtime, agent-worker and task-scheduler already decode encrypted signals; roll policy-guard after them (or together, with no tasks waiting for an approval).
- Not changed: the codec still reads plaintext payloads (no strict mode: older workflow histories hold plaintext).
- Tested: Rust unit and stub-server tests for the encryption, a known-answer vector shared between the Rust and Node codecs, vitest for rotation. **Not run:** a live Temporal, a worker decoding a signal sent by policy-guard, a rotation on a cluster, CI.

## Helm refuses an http:// Vault in production and can trust a private-CA Vault (#819)

**Who:** Helm installs with `NODE_ENV=production` services (the SaaS and self-host overlays). If `secrets.vaultAddr` is already `https://` and your Vault certificate chains to a CA the pods trust, nothing changes. The SaaS deploy workflow's `--set secrets.vaultAddr=...` keeps working.

- The render now fails when `secrets.vaultAddr`, or the `VAULT_ADDR` of model-gateway, oauth-broker or egress-proxy, is not `https://` while any enabled service has `NODE_ENV=production`. Set an `https://` address. Without `NODE_ENV=production` (the kind smoke overlay) `http://` still renders.
- New optional `secrets.vaultCaConfigMap` (an existing ConfigMap with a PEM CA) and `secrets.vaultCaKey` (default `ca.crt`): mounted at `/var/run/magnet/vault-ca/ca.pem` in those three services, with `VAULT_CACERT` (egress-proxy, oauth-broker) and `NODE_EXTRA_CA_CERTS` (model-gateway; this CA is then trusted for all of that process's outbound calls). Off by default. See the chart README, "Vault address and CA".
- Verified with `helm template` (Helm 3.16.4) on a copy of the chart without its subcharts; **not applied to a cluster and not run against a real Vault.**

## Helm defaults for Vault point at the TLS port 8210, not plain 8200 (#819)

**Who:** Helm installs that rely on the chart's default Vault address. If you already set `secrets.vaultAddr` (the SaaS deploy workflow does, with `--set secrets.vaultAddr=...`), nothing changes for you.

- `secrets.vaultAddr` and the `VAULT_ADDR` of model-gateway, egress-proxy and oauth-broker now default to `https://vault:8210` (were `http://vault:8200`). The chart substitutes `secrets.vaultAddr` for that default `VAULT_ADDR`, as before. `deploy/services.yaml` is the source; `values.yaml` is regenerated from it.
- The default host `vault` is a placeholder, not a Vault the chart installs: set `secrets.vaultAddr` to your real, TLS-serving Vault. The chart has no Vault CA setting in this entry; see the newer entry above (`secrets.vaultCaConfigMap`).
- Not changed: the tofu smoke and `deploy/ci/seed-vault.sh` keep `8200` (a dev-mode Vault in kind, reached through `kubectl port-forward`). The chart did not yet refuse an `http://` `secrets.vaultAddr` in production at that point; see the newer entry above.
- Reasoned from the files and unit tests; **not rendered with `helm template` and not run against a cluster or Vault.**

## Compose Vault has no plain-HTTP listener any more; 8200 is gone (#819, slice 3)

**Who:** anyone who reached the Compose Vault on `http://localhost:8200` (scripts, `vault` CLI, the tofu smoke against Compose). Nothing in the repo does. Helm installs are not affected.

- `infra/vault/config.hcl` now has one listener, TLS on 8210; `api_addr` is `https://vault:8210`. Compose no longer publishes 8200. Recreate the container once: `docker compose up -d vault` (or `pnpm infra:up`).
- Use `https://localhost:8210` with `VAULT_CACERT=<MAGNET_TLS_DIR>/ca.crt` (default `infra/tls/dev/ca.crt`) instead. Never set `VAULT_SKIP_VERIFY`.
- `infra/vault/init.sh` defaults to `https://vault:8210` with `/vault/tls/ca.crt` (already so since slice 2; no `8200` is left in `infra/vault/*.sh`).
- Reasoned from the files and unit tests; **not run against a real Vault or Docker.** The tofu smoke keeps its own `http://vault:8200` (a separate dev-mode Vault in the cluster, not this config). The Helm chart's default `VAULT_ADDR` was `http://vault:8200` at that time; it is `https://vault:8210` now (#819, Helm defaults entry above).

## `pnpm dev:all` reaches Vault over TLS on 8210 (#819, slice 2)

**Who:** developers who run `pnpm dev:all` against the Compose infrastructure. Compose-only installs are not affected.

- Compose now also publishes Vault's TLS listener, `${MAGNET_BIND_ADDR:-127.0.0.1}:8210`. Run `docker compose up -d vault` (or `pnpm infra:up`) once so the container is recreated with the new port.
- `pnpm dev:all` sets `VAULT_ADDR=https://localhost:8210` for model-gateway, oauth-broker and egress-proxy and trusts the Compose dev CA, `<MAGNET_TLS_DIR>/ca.crt` (default `infra/tls/dev/ca.crt`, written by `tls-init` during `pnpm infra:up`). A `VAULT_ADDR` in `.env` still wins.
- Plain `8200` was still published then; slice 3 (entry above) removes it. `infra/vault/init.sh` now defaults to `https://vault:8210` with `/vault/tls/ca.crt` (Compose sets both anyway).
- Reasoned from the files and unit tests; **not run against a real Vault or Docker.**

## Upgrade from 5976c877 (#939) to main 1a746601 (#1117): checklist, backup, update and uninstall scripts, proxy and install script, Vault TLS only and token renewal, license key and usage report, migrations 0244 to 0248

**Who:** everyone who runs `5976c877` (the build deployed when this was written) and moves to `main` at `1a746601`
(#1117) or newer. **The part after `4d682fa8` (#1075) is [its own section](#after-4d682fa8-vault-token-renewal-migration-0248-and-the-usage-report-update-and-uninstall-scripts-backup-and-restore-819-977-1020-1092-1094-1108-1117)**
and the table rows marked "since `4d682fa8`". (Earlier versions of this entry ended at `4adaf460` (#1061) and at `ab7f50c7` (#1071); the part after `4adaf460` is
[its own section](#after-4adaf460-proxy-guard-backup-restore-helm-license-key-and-vault-address-migration-0247-1065-1066-1068-1070).) **Read this entry first, then the [full runbook for `b2466177`](#upgrade-from-5976c877-939-to-b2466177-1028-full-runbook-temporal-authorizer-keycloak-tls-vault-root-token)
below it.** That entry holds the detail for everything up to `b2466177` (Temporal authorizer, Keycloak https listener,
Vault root token, per-service Vault tokens, migrations `0233`-`0243`); this entry adds the nine commits that merged
after it (`b2466177..1d85e26a`: #1027, #1030, #1031, #1032, #1034, #1035, #1036, #1037, #1038) and the nine after that
(`1d85e26a..b3dc8355`: #1039, #1040, #1042, #1043, #1045, #1046, #1047, #1048, #1049; 18 commits in all) and the thirteen after
that (`b3dc8355..4adaf460`: 13 commits, #1051-#1063) and the nine after that (`4adaf460..ab7f50c7`: #1050, #1064, #1065, #1066,
`5f33fc7a` (Helm license key), #1068, #1069, #1070, #1071) and the four after that (`ab7f50c7..4d682fa8`: #1072, #1073, #1074, #1075), and says what
to do in what order. The ones that need action on an existing install are the proxy overlay (#1042), the Vault unseal
address (#1043), the optional license key (#1046-#1049), the proxy guards (#1055, #1056, #1062), the removal of Vault's plain `8200` (#1058) and, **for Helm and any production database login that is not the dev `magnet_platform_api`**, the new role of migration `0246` (#1061); see [after `1d85e26a`](#after-1d85e26a-proxy-install-script-vault-unseal-address-license-1042-1043-1046-1049) and [after `b3dc8355`](#after-b3dc8355-vault-on-tls-only-keycloak-and-proxy-guards-restore-1052-1055-1056-1058-1059). **Since `4adaf460`** ([section](#after-4adaf460-proxy-guard-backup-restore-helm-license-key-and-vault-address-migration-0247-1065-1066-1068-1070)): the proxy guard and `install.sh --verify` refuse any `\u` escape in the realm (#1065), a backup that holds `proxy-data` can only be restored by the `restore.sh` of the same or a newer release (#1066), Helm reads the license key from Vault `magnet/platform-api/license` (`5f33fc7a`), the Helm chart defaults to the Vault TLS port 8210 (#1070) and **refuses an `http://` Vault in production** (#1075), and migration `0247` is new (#1068). It is written from the merged commits, files and READMEs; **nothing here was run on a real Compose host,
cluster, Vault or Keycloak.**

### What you must do, in one table (from `5976c877`)

| What | Affects | Action |
| --- | --- | --- |
| **Stop running tasks first** | all | Let tasks finish or cancel them; check that none is `running` or waiting. Deploy, then start tasks. Why: the task workflow changed (#971, #973), Temporal restarts, and payloads are encrypted from the first new write. A task that is mid-flight while services roll can meet old and new code. Replay of old histories was not verified. |
| **`TEMPORAL_PAYLOAD_KEY`** (#947, #946, #1079) | `agent-runtime`, `agent-worker`, `task-scheduler` and, since #1079, `policy-guard` | **Generate it once and do not change the first key during this upgrade.** Format `k1:<base64 of 32 bytes>`: `k1:$(openssl rand -base64 32)`. Compose: host `.env`. Helm: Vault `magnet/temporal/payload-codec`, key `key`. One value for all four services (policy-guard reads the same Vault entry and the same Compose variable). Rotation exists: the variable may list up to 8 keys, the first encrypts and all decrypt ([top entry, #946](#policy-guard-encrypts-its-temporal-signal-temporal-payload-keys-can-rotate-946)). A changed or lost key still makes the encrypted Temporal history unreadable. Keep a copy outside the server and outside the Temporal backup. The services refuse to start without it, and **`policy-guard` refuses to start without it under `NODE_ENV=production`**: roll it after or together with the other three, with no approval pending. |
| **Per-service Vault tokens** (#970, #976) | Compose | **Set `VAULT_MODEL_GATEWAY_TOKEN`, `VAULT_OAUTH_BROKER_TOKEN`, `VAULT_EGRESS_PROXY_TOKEN`** in `.env` (three different random values, all different from `VAULT_DEV_ROOT_TOKEN`) or `up` stops with `set in .env`. Keep `VAULT_DEV_ROOT_TOKEN`; leave `VAULT_REVOKE_SHARED_TOKEN` empty until nothing uses the shared token. [Order of steps](#compose-per-service-vault-tokens-970-and-retiring-the-shared-token-819). Helm: optional `infra/vault/helm-issue-tokens.sh`. |
| Migrations `0233`-`0248` | every install | None to prepare on Compose with the dev login. **18 files** run in the deploy (`0239` and `0241` each exist twice; that is not an error). A second run applies none. Details: [list to `0243`](#migrations-in-this-range) and the table below for `0244` to `0247` (`0247` is additive and needs no grant). `0248` (since `4d682fa8`, #977) needs its own grant on Helm without `dbBootstrap`: see the row below. **Helm without `dbBootstrap`, and any production database login other than `magnet_platform_api`, must also hold the new role `platform_api_license` (`0246`, #1061); with `dbBootstrap.enabled` the login is created before `migrate` and the grant is automatic, and installs that set `MAGNET_LICENSE_KEY` need no grant: [below](#license-key-and-migrations-0245-and-0246-977-1046-1049-1061).** Back up first. |
| **Vault changes** (#1028, #1038, #1043, #1052, #1058, #1059) | Compose | The root token is no longer stored; `vault-init` now unseals with `vault write sys/unseal` and `infra/vault/config.hcl` gained one line. **Recreate the `vault` container after the update** (see [below](#vault-unseal-and-generate-root-1038)). The auto-unseal in the `vault` container now uses the TLS listener on `8210`: **remove any `VAULT_ADDR` override that points at `http://127.0.0.1:8200`** ([below](#after-1d85e26a-proxy-install-script-vault-unseal-address-license-1042-1043-1046-1049)). **Plain `8200` is gone** (listener and published port, #1058): use `https://localhost:8210` with the dev CA, and the auto-unseal reads the key from the file (#1059); [below](#after-b3dc8355-vault-on-tls-only-keycloak-and-proxy-guards-restore-1052-1055-1056-1058-1059). |
| **Keycloak** (#1021, #1034) | Compose and Helm | One Keycloak restart. Compose: automatic https listener on 8443 (own `MAGNET_TLS_DIR` needs `keycloak/{tls.crt,tls.key,ca.crt}`). Helm: opt-in `keycloakTls.enabled`. Realm `magnet` now pins `verifyEmail: false`; a running realm is not touched. |
| **Bundled Caddy proxy** (#1035) | Compose, **only if you use `deploy/compose/proxy.yml`** | Optional. **Turn off open sign-up before the proxy is public**, set the `.env` names, rebuild the web-app. See [below](#bundled-caddy-proxy-1035-before-you-make-it-public). |
| **Proxy overlay now needs `MAGNET_REALM_DIR` and `proxy-guard`** (#1042) | Compose installs that already run `deploy/compose/proxy.yml` | **Breaking.** `docker compose ... up` and `config` fail without `MAGNET_REALM_DIR`, and neither Keycloak nor the proxy starts unless `proxy-guard` passes (#1055); the proxy also waits for `signup-guard`, which refuses while sign-up is open in the **live** realm (#1056). Render the realm and set the variable first, then close sign-up in the live realm if it is open: [below](#after-1d85e26a-proxy-install-script-vault-unseal-address-license-1042-1043-1046-1049). |
| **`signup-guard` also checks redirects, extra clients and trusted identity providers** (#1078, #1084), since `4d682fa8` | Compose with the proxy overlay (`deploy/compose/proxy.yml`) | **Can stop the proxy stack; the proxy stays down (exit 5).** `signup-guard --check-redirects` needs `MAGNET_DOMAIN` and refuses unless the live `magnet-web` client has exactly `https://<domain>/callback`, web origin `https://<domain>` and post-logout URI `https://<domain>`, the live realm has no client besides Keycloak's built-ins and `magnet-web`, and no identity provider has `trustEmail` on. Installs made with `deploy/install.sh` pass; a realm from the localhost template or an edited one must be fixed in the admin console. A client you added on purpose: set `MAGNET_ALLOW_CLIENTS="<id> <id>"` in `.env`. Nothing is exposed while it fails. Not run against a real Keycloak. [Below](#after-b3dc8355-vault-on-tls-only-keycloak-and-proxy-guards-restore-1052-1055-1056-1058-1059) (the two "Later change" bullets). |
| **Helm `temporalTls.enabled`: the render refuses a bare Temporal image repository, an empty tag or the placeholder tag `0.0.0-dev`** (#1081, #1025), since `4d682fa8` | Helm with `temporalTls.enabled` | **Can fail `helm upgrade` at render time, before anything is applied.** Set `temporal.server.image.repository` to a registry path and `tag` to a tag you pushed; the placeholder `0.0.0-dev` is not published. [Below](#temporal-authorizer-in-enforce-mode-1011-1024-1026-new-since-87c169fc). |
| License key, optional (#1046-#1049, #1061), migrations `0245`, `0246` | every install | None required on Compose. `MAGNET_LICENSE_KEY` is optional; empty means a 30-day trial that starts when `0245` runs, and an administrator can paste a key in Settings (`PUT /v1/admin/license`, stored by `0246`). **Helm without `dbBootstrap` / production logins with another name: grant `platform_api_license` to the platform-api login role, or the stored key is unreadable and unsavable (not needed with `dbBootstrap.enabled`, or when `MAGNET_LICENSE_KEY` is set).** Nothing is blocked in any state. [Below](#license-key-and-migrations-0245-and-0246-977-1046-1049-1061). |
| **Proxy guard and `install.sh --verify` refuse `\u`** (#1065) | Compose with the proxy overlay, **only if you edited `deploy/rendered/realm/magnet-realm.json` by hand** | **Can stop the proxy stack.** Any JSON `\u` escape anywhere in the rendered realm (also in a description) now fails `proxy-guard`, so neither Keycloak nor the proxy starts. The realm that `install.sh` renders has none. Re-render with `deploy/install.sh --render-realm` or write the text plainly: [below](#after-4adaf460-proxy-guard-backup-restore-helm-license-key-and-vault-address-migration-0247-1065-1066-1068-1070). |
| **Backups with `proxy-data` need a `restore.sh` of the same or a newer release** (#1066) | Compose, backup and restore | From `ab7f50c7` the backup also holds the `proxy-data` volume when it exists. A `restore.sh` of `4adaf460` or older refuses such a backup as a whole (nothing is changed). **Restore with the `restore.sh` of the same or a newer release.** Older backups restore with the new script. [Below](#after-4adaf460-proxy-guard-backup-restore-helm-license-key-and-vault-address-migration-0247-1065-1066-1068-1070). |
| **Helm: license key from Vault; default Vault address 8210** (`5f33fc7a`, #1070) | Helm | Optional for the key: write it to Vault `magnet/platform-api/license`, key `license_key`, and restart platform-api; never in Helm values. Without the entry the pod starts (trial). Helm installs that relied on the default `http://vault:8200` now default to `https://vault:8210`: **set `secrets.vaultAddr` to your real TLS Vault**. [Below](#after-4adaf460-proxy-guard-backup-restore-helm-license-key-and-vault-address-migration-0247-1065-1066-1068-1070). |
| **Helm refuses an `http://` Vault when any service has `NODE_ENV=production`; optional Vault CA** (#1075) | Helm with the SaaS or self-host overlay (`NODE_ENV=production`) | **Can fail `helm upgrade` at render time, before anything is applied.** If `secrets.vaultAddr` (or a per-service `VAULT_ADDR` of model-gateway, oauth-broker or egress-proxy) is not `https://`, set an `https://` address. Installs that already use `https://` with a certificate the pods trust: no change; the SaaS deploy workflow's `--set secrets.vaultAddr=...` is accepted. Vault with a **private CA**: put the PEM CA in an existing ConfigMap and set `secrets.vaultCaConfigMap` (and `secrets.vaultCaKey`, default `ca.crt`). [Below](#after-4adaf460-proxy-guard-backup-restore-helm-license-key-and-vault-address-migration-0247-1065-1066-1068-1070). |
| **Migration `0248` and the daily usage report** (#977, #1104, #1113), since `4d682fa8` | every install; **Helm without `dbBootstrap` and other-named logins need a grant** | Run `GRANT platform_api_usage_report TO <platform-api login> WITH INHERIT FALSE, SET TRUE;` once (not needed on Compose with the dev login or with `dbBootstrap.enabled`). Nothing is sent unless an owner sets `MAGNET_LICENSE_HEARTBEAT_URL`, and **that stays off until the privacy notice is published**. [Below](#after-4d682fa8-vault-token-renewal-migration-0248-and-the-usage-report-update-and-uninstall-scripts-backup-and-restore-819-977-1020-1092-1094-1108-1117). |
| **model-gateway, oauth-broker and egress-proxy renew their own Vault token** (#819, #1112, #1115), since `4d682fa8` | Compose and Helm | No action; no restart of its own. Services renew at half the lease; the token's max TTL still ends it (`VAULT_SERVICES_TOKEN_MAX_TTL`). Tokens that already exist keep the max TTL they were created with. [Below](#after-4d682fa8-vault-token-renewal-migration-0248-and-the-usage-report-update-and-uninstall-scripts-backup-and-restore-819-977-1020-1092-1094-1108-1117). |
| **`deploy/update.sh`, `--rollback`, `deploy/uninstall.sh --purge`, `backup.sh --keep`, backup lock, restore checks** (#1020, #1092, #1094, #1106-#1111, #1116, #1117), since `4d682fa8` | Compose, optional tools | Nothing runs unless you call it. Read before you use them: `--rollback` and `--purge` lose data on purpose, `backup.sh --keep N` and `update.sh --keep N` (#1125) delete old backups in `--out`, and `restore.sh` now refuses a few more `.env` values. [Below](#after-4d682fa8-vault-token-renewal-migration-0248-and-the-usage-report-update-and-uninstall-scripts-backup-and-restore-819-977-1020-1092-1094-1108-1117). |
| `deploy/status.sh` (#1020, #1120), after `1a746601` | Compose installs made with `deploy/install.sh`, optional | Nothing runs unless you call it. `deploy/status.sh [--wait SECONDS]` lists each service as `OK` or `FAIL`; exit 0 healthy, 1 not healthy, 2 cannot tell. Use it after the update. [Entry](#deploystatussh-reports-whether-the-compose-stack-is-healthy-1020). Tested with a fake `docker`; **not run on a real Docker host.** |
| **`vault-init` revokes a per-service Vault token that `.env` no longer names** (#819, #1121), after `1a746601` | Compose | No action on upgrade; it acts the next time you change a `VAULT_*_TOKEN` value. A token is recorded the first time the new `vault-init` runs with it; if you change a `VAULT_*_TOKEN` in the same update, the old value is not recorded and you revoke it by hand (steps in the entry). With `VAULT_REVOKE_SHARED_TOKEN=1` (#1126) it records no new accessor for the shared `VAULT_DEV_ROOT_TOKEN`, but still revokes by accessor a shared token that an earlier run recorded and that was rotated before it was retired. [Entry](#compose-vault-init-revokes-a-per-service-vault-token-that-env-no-longer-names-819). **Not run against a real Vault or Docker.** |
| **`helm-issue-tokens.sh` refuses a TTL of `0`; the operator token needs `sudo` on `auth/token/create`** (#819, #1126), after `1a746601` | Helm, only if you run the optional script | `VAULT_SERVICES_TOKEN_TTL` and `VAULT_SERVICES_TOKEN_MAX_TTL` must be positive: `0`, `0h` or `00s` now stop the script with exit 1 before any Vault call (Vault reads a `0` max TTL as "no explicit max"). Use a duration such as `2160h`. A policy for the operator token that gives `auth/token/create` only `update` makes `issue` fail with 403: `issue` runs `vault token create -orphan`, which Vault allows only with `sudo`. Compose `vault-init` already refused a `0` TTL, so nothing changes there. [Helm entry](#helm-retiring-a-shared-vault-token-819). Read from the script and the Helm README; **not run against a real Vault.** |
| Temporal web UI is opt-in on Compose (#1072) | Compose | The `temporal-ui` service (port 8233) no longer starts with a plain `up -d`. If you use it, add `--profile temporal-ui` to the command. Nothing else depends on it. Read from the compose diff; not run. |
| Encrypted backup and restore (#1027) | Compose | Optional, nothing is deployed. Use it for the backup in step 1: [limits below](#encrypted-backup-and-restore-1027-what-to-know-before-you-rely-on-it). |
| Temporal authorizer, `internal-frontend`, SAN check (#1011, #1024, #1026) | Helm with `temporalTls.enabled` | Breaking. Provide the Magnet Temporal server image, check the four client certificates and the internode CA. See the full runbook below. |
| **EKS** network policy (#962), GKE (#1001) | `tofu apply` of `infra/tofu/providers/aws` or `gcp` | **Staging first.** Enforces every NetworkPolicy in the cluster. [Section](#eks-and-gke-network-policy-962-1001-refs-961-staging-first). If you have no staging cluster, leave the apply for later: nothing else in this entry depends on it. |
| `ask_user` asks only where the user can see the question (#1032), migration `0244` | agents with the tool, `agent-worker` | Deploy `agent-worker` together with the migration (below). |
| Room member ids in the prompt, agent link without waking (#1037); connector templates (#1030); rail section tooltip (#1036) | `agent-runtime`, `agent-worker`, `web-app` | None. All additive; deploy all services together. |

### Steps in order (from `5976c877`)

1. **Back up** Postgres (including the Temporal and Keycloak databases) and, on Compose, the volumes and `.env`.
   Compose can use `deploy/backup/backup.sh` (it stops the stack; read the limits below first), or `deploy/update.sh`, which takes the same
   backup first and then updates (since `4d682fa8`; [section](#after-4d682fa8-vault-token-renewal-migration-0248-and-the-usage-report-update-and-uninstall-scripts-backup-and-restore-819-977-1020-1092-1094-1108-1117)). Record the running
   commit and image tags.
2. **Stop running tasks** (first row of the table). Check that none is `running` or waiting.
3. **Generate `TEMPORAL_PAYLOAD_KEY`** once and store it (table). Compose: set the three Vault tokens in `.env`.
   Helm: write the key to Vault, render your overlays with `helm template` and fix what the checks refuse
   (see the full runbook below, steps 4 and 5).
4. **Compose with the proxy:** make the sign-up and `.env` changes in the proxy section first. If you already run the
   proxy overlay, also render the realm and set `MAGNET_REALM_DIR` (step 1 of
   [after `1d85e26a`](#after-1d85e26a-proxy-install-script-vault-unseal-address-license-1042-1043-1046-1049)), or step 6 fails.
5. **EKS / GKE:** staging first, separately from the application deploy.
6. **Deploy `b3dc8355` (or newer):** `helm upgrade ...` with your overlays, or
   `docker compose --env-file .env --env-file deploy/compose/production.env up -d --build`
   (add `-f docker-compose.yml -f deploy/compose/proxy.yml` for the proxy). With the proxy, `signup-guard` keeps the proxy down while
   sign-up is open in the live `magnet` or `master` realm: close it in the console, then run the same command again
   ([after `b3dc8355`](#after-b3dc8355-vault-on-tls-only-keycloak-and-proxy-guards-restore-1052-1055-1056-1058-1059)).
7. **Compose: recreate `vault`** so it reads the new `config.hcl`. Use the same flags as step 6, so `bind-guard`
   sees `MAGNET_NODE_ENV=production`: `docker compose --env-file .env --env-file deploy/compose/production.env
   [-f docker-compose.yml -f deploy/compose/proxy.yml] up -d --force-recreate vault`, then the same command **without**
   `--force-recreate vault` (the full `up -d`). On a host that already ran `b2466177`, step 6 can leave `vault-init`
   failed with 403, and Compose then leaves `model-gateway`, `egress-proxy` and `oauth-broker` down; `up -d vault-init`
   alone does not start them, the full `up -d` does. Check the `vault-init` log. Do not stop at `b2466177`: go straight to `4d682fa8` (or at least `1d85e26a`).
8. Check that `migrate` exited 0 and applied **18 files** from `5976c877` (17 up to `4d682fa8`; a second run applies none; the "13 files"
   in the full runbook below counts to `b2466177` only). Check `vault-init` (Compose) and `temporal-san-check` (Helm).
9. After the services run with their own tokens: Helm `helm-issue-tokens.sh revoke-previous`; Compose set
   `VAULT_REVOKE_SHARED_TOKEN=1` and `up -d vault-init` once nothing else uses the shared token.
10. Run the smoke checklist at the end of this entry and the one of the full runbook, then start tasks again.

### Migrations after `b2466177`: four files (`0244`-`0247`)

| Change | Affects | Action |
| --- | --- | --- |
| Migration `0244_agent_worker_reads_task_origin` (#1032) | every install | None to prepare. One `GRANT SELECT (requested_by, parent_task_id) ON runtime.task TO agent_worker_writer`: additive, idempotent, no table rewrite (catalog lock only), no down step. `agent-worker` needs it: deploy it together with the migration. |
| Migration `0245_instance_license` (#1048) | every install | None to prepare. Creates `runtime.instance` (one row: a random `instance_id` and `first_started_at = now()`), grants `SELECT` to `platform_api_reader`, no existing table is touched, no down step. The row is inserted when the migration runs, so the 30-day trial counts from your upgrade. See [license section](#license-key-and-migrations-0245-and-0246-977-1046-1049-1061). |
| Migration `0246_instance_license_key` (#1061) | every install; **Helm without `dbBootstrap` and other-named logins need a grant** | Creates `runtime.instance_license` (one row: the key an administrator saves in Settings, its `key_id`, who and when) and the `NOLOGIN` role `platform_api_license` with `SELECT, INSERT, UPDATE` on it (no `DELETE`). `platform-api` does `SET LOCAL ROLE platform_api_license` for every read of the stored key and for the save, so **the login role of `platform-api` must be allowed to `SET ROLE` to it**. The migration grants it to the dev login `magnet_platform_api` only if that role exists. **On Helm without `dbBootstrap` (with it, `db-bootstrap` creates `magnet_platform_api` before `migrate` and the grant is automatic) and on any database login with another name, grant it yourself** (as for the other `platform_api_*` roles, see `packages/db/schema-ownership.yaml`) or `GET /v1/me` leaves `license` out and the save answers 500 (verification does not reach the key; reasoned from the code, not run). No existing table is touched, no down step. See [license section](#license-key-and-migrations-0245-and-0246-977-1046-1049-1061). |
| Migration `0247_user_last_seen_count_accounts` (#1068) | every install | None to prepare, no new role, no grant. Adds `registry.user.last_seen_at` (nullable, default `now()`; metadata only, no table rewrite), replaces `registry.ensure_user` with the same signature plus one `UPDATE` that writes `last_seen_at` at most once a day per user, and adds the `SECURITY DEFINER` function `registry.count_accounts()` (three integers: total, approved, active in 30 days; `EXECUTE` for `registry_service` only). Users that exist when it runs keep `last_seen_at` NULL until their next sign-in. Nothing sends the counts and no service calls the function yet. No down step. See [section below](#after-4adaf460-proxy-guard-backup-restore-helm-license-key-and-vault-address-migration-0247-1065-1066-1068-1070). |
| `ask_user` asks only where the user can see the question (#1032) | agents that have the tool | Behaviour change, no setup. In a chat thread, a task that an agent message woke, or that another task delegated, now gets the tool error `not_available: no question can be asked in this task` instead of a question card nobody sees. A task the user started in the thread (no parent task) and any room the agent is a member of work as before. |

### Vault unseal and generate-root (#1038)

**Who:** Compose (`vault-init`, `vault`). Helm has no `vault-init`.

- `vault-init` now unseals a sealed Vault with `vault write sys/unseal key=@<file>`: the key is read from the file and
  is not in the process list. The earlier `vault operator unseal "$(cat file)"` put it in the process list of the
  `vault-init` container. `infra/vault/entrypoint.sh`, the auto-unseal loop inside the `vault` container, did the same
  and now uses the same `vault write sys/unseal key=@<file>` call (#1020). It is a bind-mounted script: **recreate the
  `vault` container** (see below) for it to take effect.
- `infra/vault/config.hcl` has a new top-level line `enable_unauthenticated_access = ["generate-root"]`. Vault 2.x
  answers 403 on `sys/generate-root` for a caller without a token, and `vault-init` has none when it makes its
  short-lived root token from the unseal key on every run after the first (#1028). Only `generate-root` is listed; the
  endpoint is useless without the unseal key, and `rekey` stays closed.
- **Do not stop at `b2466177`.** A Compose host that ran `b2466177` once has deleted `root-token` (#1028), so its next
  `vault-init` run uses `generate-root` and gets 403 ("could not generate a root token") without the new config line.
  `model-gateway`, `egress-proxy` and `oauth-broker` wait for `vault-init` (`service_completed_successfully`), so they
  stay down while it fails. Go straight to `1d85e26a`.
- **Operator action:** `config.hcl` is a bind mount, so `docker compose up -d` does not recreate the `vault` container
  for a changed file, and Vault reads its config only at start. **Recreate `vault` after the update**
  (`docker compose up -d --force-recreate vault` with the same `--env-file` and `-f` flags as the deploy, then the full
  `up -d` so the services that waited for `vault-init` start; `docker compose restart vault` also restarts the process, but whether
  it sees a replaced file is not tested). Then let `vault-init` run; `entrypoint.sh` unseals again on its own. The
  first run on an install that still has the old `root-token` file uses that token and does not hit the endpoint.
  Reasoned from the files and the commit message, not run here. The commit message says it was checked on a Vault
  2.2.2 binary.
- Anyone who can reach Vault's API can now start or cancel a `generate-root` attempt without a token. They cannot
  finish one without the unseal key, but they can disturb `vault-init`. **Never publish Vault's port beyond loopback** (`8210` since #1058; `8200` no longer exists); keep
  `MAGNET_BIND_ADDR` on loopback.
- A Vault image other than `hashicorp/vault:2.2.2` was not considered.

### Bundled Caddy proxy (#1035), before you make it public

**Who:** Compose installs that add the overlay `deploy/compose/proxy.yml`. Nothing changes without it. Read
[`deploy/proxy/README.md`](../deploy/proxy/README.md) in full first.

1. **Open sign-up must be off before the proxy is reachable from the internet.** Both realm files
   (`infra/keycloak/magnet-realm.json`, `deploy/helm/magnet/files/keycloak/magnet-realm.json`) still have
   `"registrationAllowed": true`. Since #1042 `deploy/install.sh` renders a copy with sign-up off and `proxy-guard`
   refuses to start the proxy when the realm **file** allows it, but neither touches a realm that Keycloak already
   holds (see [after `1d85e26a`](#after-1d85e26a-proxy-install-script-vault-unseal-address-license-1042-1043-1046-1049)).
   Once `auth.<domain>` is public, anyone can create an account. `verifyEmail: false` (#1034) is not a substitute: it is the reason an unverified address can be claimed.
   - **New install:** set `"registrationAllowed": false` in `infra/keycloak/magnet-realm.json` **before the first `up`**.
     Keycloak `--import-realm` skips a realm that already exists, so a later edit of the file changes nothing.
   - **Running install (this upgrade):** the realm is in the Keycloak database. Turn "User registration" off in the
     Keycloak admin console (realm `magnet`, Realm settings, Login). The proxy does not publish `/admin`: use an SSH
     tunnel to `127.0.0.1:8080` (`KC_HOSTNAME_ADMIN`).
   - **Check:** `https://auth.<domain>/realms/magnet/protocol/openid-connect/registrations?client_id=magnet-web&response_type=code`
     must answer "Registration not allowed" (HTTP 400). If you land on the app or on any other page, sign-up may be
     open. Create users in the admin console afterwards; they still wait for Magnet admin approval. Not run here.
2. **Set the names in the host `.env`** (list in the proxy README): `MAGNET_DOMAIN`, `KC_HOSTNAME=https://auth.<domain>`,
   `OIDC_ISSUER`, `VITE_OIDC_ISSUER`, `VITE_PLATFORM_API_URL`, `VITE_PLATFORM_WS_URL`, `VITE_EVENT_INGESTION_URL`,
   `WEB_ORIGIN`, `OAUTH_REDIRECT_URI`. The `VITE_*` values are build arguments: **the web-app image must be rebuilt**.
   The realm's redirect URIs and web origins in the file say `http://localhost:5173`; a running realm needs the
   client `magnet-web` changed to `https://<domain>` in the console (new install: edit the file before the first `up`).
3. Four DNS names point at the server (`<domain>`, `api.`, `events.`, `auth.`), and ports 80 and 443 are reachable
   for the certificates. Caddy 2.11.9 is pinned by digest.
4. **No HSTS.** The Caddyfile sets no `Strict-Transport-Security` header and nothing else in the repo does. Port 80
   redirects to https, but a browser is not told to remember it. Do not add HSTS before you know the certificates
   renew and every name works; a browser cannot undo it.
5. Keycloak runs with `KC_PROXY_HEADERS=xforwarded` (set by the overlay), so **Keycloak restarts** when you add the
   overlay. Its loopback port 8080 trusts those headers from any local process: fine on a single-tenant server, never
   publish 8080. **Never add `trusted_proxies` to the Caddyfile.**
6. Helm installs do not use this proxy; the Ingress is a separate path (#930).

Not verified: no `docker compose` run with the overlay, no real ACME issuance or redirect, no Keycloak behind the
proxy, no browser check of the Keycloak login assets, and `scripts/proxy.test.mjs` ran on the same Caddy release from
PyPI, not on the Docker image (the proxy README lists the rest).

### Encrypted backup and restore (#1027), what to know before you rely on it

This replaces "the repo has no tested backup tool" in step 1 of the full runbook below, with the limits listed here.

- `backup.sh --recipient age1... --out <dir>` writes one age-encrypted file with the eight named volumes (including
  `vault-data`, `vault-init-data` and `postgres18-data`), `.env`, the TLS directory and `.agent-vm-image`. There is no
  unencrypted mode. Create the key pair on your own machine and keep the private key off the server. It needs `age` on
  the host (`apt install age`) and an age **public** key; it refuses to run without one.
- It **stops the stack** for a consistent copy and starts it again, also when the copy fails. Plan a short outage.
  `--keep-running` skips the stop and can produce an inconsistent copy.
- The file holds the Vault unseal key, every password in `.env` and `TEMPORAL_PAYLOAD_KEY`. Treat each backup as
  sensitive even though it is encrypted, copy it off the server and delete old ones yourself (no rotation).
- Restore needs the sha256 printed at backup time, stored **somewhere that is not the server** (`--sha256`; a `.sha256`
  file next to the backup catches corruption, not a swap). age gives confidentiality, not authenticity: a backup you
  did not make can plant its own secrets, so do not restore one without the checksum.
- Restore refuses to run while the project's containers are up, and refuses to write into data that already exists
  unless you pass `--force` (which empties the targets first). It needs room for one extra copy of the file. Delete the
  private key from the host afterwards.
- **After a restore, do not start with a bare `docker compose up -d`** (#1056). A backup does not hold `deploy/rendered/`,
  which the proxy overlay mounts. Run `deploy/install.sh --render-realm`, then the installer's start command, and expect
  `signup-guard` to hold the proxy back if the restored database has sign-up open; see
  [after `b3dc8355`](#after-b3dc8355-vault-on-tls-only-keycloak-and-proxy-guards-restore-1052-1055-1056-1058-1059).
- **From `ab7f50c7` (#1066) the backup also holds `volumes/proxy-data`** (the proxy's ACME account key and issued certificate
  private keys) when the `<project>_proxy-data` volume exists. That is encrypted like the rest, but it is one more
  secret in the file. **A `restore.sh` of `4adaf460` or older refuses such an archive as a whole** (its member list has no
  `proxy-data`; nothing is changed): **restore a backup with the `restore.sh` of the same or a newer release.** A backup made
  before `ab7f50c7` restores with the new script, and `restore.sh` creates the `proxy-data` volume only when it is in the archive.
- **From the version-marker change (#1020) the backup also holds `files/VERSION`** (format number, git commit, newest
  migration file name; not secret). `restore.sh` **refuses a backup whose newest migration is not in the checkout's
  `db/migrations`** (a backup from a newer release than the code you are restoring into; nothing is changed; `--force` does
  not override it: check out that release or a newer one) and a backup with a newer format number. A backup without the
  marker restores with a warning. **A `restore.sh` older than this change refuses a new backup as a whole** ("unexpected
  member 'files/VERSION'"): restore with the `restore.sh` of the same or a newer release.
- **A backup of an install from before the install script (#1042)** has no `MAGNET_REALM_DIR` in its `.env`, so
  `deploy/install.sh --render-realm` stops and now says so: append `MAGNET_REALM_DIR=./deploy/rendered/realm` to the
  restored `.env` and run it again (nothing was changed by the refusal). **`restore.sh` takes the TLS directory from the
  restored `.env`** (`MAGNET_TLS_DIR`, default `infra/tls/dev`), as Compose does. An exported `MAGNET_TLS_DIR` that
  names a different directory makes it stop before it changes anything: unset it or export the same value. Before this,
  the shell value alone decided, so TLS files could land where Compose did not look. `backup.sh` still reads the shell
  value (export the one in your `.env` when you back up). Both items are in the
  [backup README](../deploy/backup/README.md#restore).
- It does not cover a Helm install. **Not covered yet** (later slices of #1020): `update.sh` taking a backup first,
  rotation, install-time key setup, and a restore test on a real Docker host. The scripts are tested with a fake
  `docker` (`node --test scripts/backup.test.mjs`). Do a trial restore on a spare host before you depend on it.

### Keycloak `verifyEmail` (#1034), what it means for admins

The realm has no SMTP server, so `verifyEmail: true` would leave every new user stuck at the login. Email
verification therefore stays off. A self-registered user can claim any address, and `MAGNET_ADMIN_EMAILS` only matches
a token with `email_verified: true`, so **no self-registered address becomes an admin** until you configure SMTP and
turn `verifyEmail` on. To make someone an admin, use an account whose address Keycloak marks as verified (for example
one an admin created in the console: switch **Email verified** on for that account, as far as is known a console-created
user does not have it on by default; not confirmed on Keycloak 26). New accounts also wait for admin approval. With the proxy, also see the sign-up section above.

### After `1d85e26a`: proxy install script, Vault unseal address, license (#1042, #1043, #1046-#1049)

Source: the merged diffs of `1d85e26a..b3dc8355` (the security reviewer's delta list, checked against the files). Docs only;
nothing was run on a real host.

**1. Compose with the proxy overlay: `MAGNET_REALM_DIR` is now required (#1042). Breaking for an existing proxy install.**

- `deploy/compose/proxy.yml` mounts the realm from `${MAGNET_REALM_DIR:?...}` in two places: the Keycloak import
  directory and the new `proxy-guard` service. An install that already runs the #1035 overlay and upgrades without
  setting it fails at `docker compose ... up` **and** at `docker compose ... config` with "run deploy/install.sh
  --domain <name> first". Installs that do not use `proxy.yml` are not affected.
- `deploy/install.sh --domain <name>` is written for a **new** server. On a host that already has `.env` it stops with
  "`.env` already exists; this script never overwrites secrets", and on a host with Magnet volumes it refuses to
  start. So on an existing install do **not** run it in place. Render the realm in a scratch copy and take the realm
  directory over (from the repo root of the host; replace `<domain>` with your `MAGNET_DOMAIN`):

  ```sh
  tmp="$(mktemp -d)" && git archive HEAD deploy infra/keycloak | tar -x -C "$tmp"
  (cd "$tmp" && bash deploy/install.sh --render-only --domain <domain>)
  mkdir -p deploy/rendered && cp -rp "$tmp/deploy/rendered/realm" deploy/rendered/
  grep -q '^MAGNET_REALM_DIR=' .env || printf '\n%s\n' 'MAGNET_REALM_DIR=./deploy/rendered/realm' >> .env
  rm -rf "$tmp"
  ```

  Run this **after** the `git pull` (the checkout must already contain the #1042 files), and use the same `<domain>` as
  `MAGNET_DOMAIN` in `.env`. The `grep` guard keeps an existing `MAGNET_REALM_DIR` line from being added twice; the
  `printf` starts on a new line even if `.env` has no trailing newline. The scratch run also writes a throwaway `.env`
  with new random secrets inside `$tmp`; the `rm -rf` deletes it, so do not copy that file. Any directory that holds the rendered `magnet-realm.json` works for `MAGNET_REALM_DIR`. A tested render
  (scratch copy, `--render-only`, then `proxy-guard.sh` on the result) passed; the `cp`/`.env` steps above and the
  `docker compose` run were not run.
- **The proxy does not start unless `proxy-guard` passes.** The proxy now has `depends_on: proxy-guard:
  service_completed_successfully` (a one-shot `alpine:3.24` container, tag only, no digest). It reads the realm **file**
  and refuses unless `registrationAllowed` is `false`, `redirectUris` is exactly `https://<domain>/callback`,
  `webOrigins` is exactly `https://<domain>`, and the file has no `localhost` and no `*` in those lists. A
  hand-edited realm file that differs is refused; the unedited `infra/keycloak/magnet-realm.json` fails it.
- **The guard checks the file, not the live realm.** Keycloak imports a realm only once, so an existing install keeps
  the realm in its Postgres database. A realm that was created earlier from the localhost template (sign-up on,
  localhost redirects) stays live behind the public proxy **even though the guard passes**. After the upgrade, check
  the live realm in the Keycloak admin console (SSH tunnel, see the proxy section above): sign-up off, and the
  `magnet-web` client's redirect URIs and web origins exactly the `https://<domain>` values. (security review, #1020, S5
  finding.) Two later changes act on this: Keycloak now waits for `proxy-guard` too (#1055), and `signup-guard` checks
  sign-up in the live realms (#1056); see [after `b3dc8355`](#after-b3dc8355-vault-on-tls-only-keycloak-and-proxy-guards-restore-1052-1055-1056-1058-1059).
  Redirect URIs and web origins of the live realm are still not checked by anything: look at them in the console.
- `deploy/acceptance.sh --domain <name>` (new) is a set of outside checks; run it from **another host** after the
  start. It was only run against a real Caddy and fake upstreams, not against Keycloak.
- `auth.${MAGNET_DOMAIN}` is now a network alias of the `proxy` service, so the backends reach Keycloak's discovery
  through the proxy allow-list instead of the public address. If something else on the Compose network already answers
  to that name, they collide. Unlikely; check if you have custom services.

**2. Vault auto-unseal uses `8210` (#1043). Compose.**

`infra/vault/entrypoint.sh` (the unseal loop inside the `vault` container) now defaults to
`VAULT_ADDR=https://127.0.0.1:8210` with `VAULT_CACERT=/vault/tls/ca.crt`. It needs the `tls-init` certificate in the
container; the #819 TLS listener already required that, so nothing new on the defaults. **If a Compose override file
sets `VAULT_ADDR=http://127.0.0.1:8200` for `vault`, remove that line**; otherwise the unseal keeps going over plain
HTTP. (At `1d85e26a` plain `8200` was still published for `pnpm dev:all`; #1052 moves `dev:all` to `8210` and #1058 removes `8200`, see [after `b3dc8355`](#after-b3dc8355-vault-on-tls-only-keycloak-and-proxy-guards-restore-1052-1055-1056-1058-1059).) This is part of the `vault` recreate in
step 7. Not run: no Vault container was started.

**3. Not in this range:** #1045 (PR template), #1040 (web connector presets) and #1039 (this runbook) have no deploy
impact.

### License key and migrations `0245` and `0246` (#977, #1046-#1049, #1061)

Additive. Nothing is blocked in any state, and nothing is sent anywhere: the key is checked offline on the server.

- **Migration `0245_instance_license`** inserts one row into the new `runtime.instance` table (random `instance_id`,
  `first_started_at` = the time the migration ran). With no key set, the **30-day trial counts from that moment**.
  Deleting the row would start the trial again; nothing in the product does that.
- **`MAGNET_LICENSE_KEY` (optional).** Empty or unset = no key (trial, then `unregistered`). A key that does not
  verify is reported as `invalid` and never stops the start. Compose: set it in `.env` (listed in `.env.example`,
  passed to `platform-api` only). Helm: read from Vault `magnet/platform-api/license`, key `license_key`, as an optional
  secret; do not set it in the Helm values, where it would end up in git (the values schema refuses it).
- Where it shows: `GET /v1/me` carries `license`; administrators see the state and details, everyone else only the
  `state`. The web app has a **Settings, License** page for administrators (#1049).
- Deploy `platform-api` together with the migration. Rollback: `0245` has no down step; an older `platform-api`
  ignores the table.
- **Saving a key in Settings (#1061, slice E) and migration `0246_instance_license_key`.**
  - `PUT /v1/admin/license` (administrators only), body `{key}`: a key that verifies offline with the embedded public
    keys is stored in the new table `runtime.instance_license` (one row, last write wins; an expired key is stored too
    and shows as `expired` or `grace`). The key is never returned or logged; `GET /v1/me` `license.keySource` is
    `environment`, `settings` or `none`. There is no way to remove a saved key in this version.
  - **`MAGNET_LICENSE_KEY` wins.** If it is set and not blank, the stored key is not read and the save answers 409
    `key_from_environment`. Unset it and restart `platform-api` to use the Settings key.
  - **Role needed.** `0246` creates the `NOLOGIN` role `platform_api_license`; it is the only role that can read or write
    the table (`platform_api_reader` gets nothing, on purpose, so that nothing else can read the key or move
    `first_started_at`). `platform-api` runs `SET LOCAL ROLE platform_api_license` in a transaction. The migration
    grants the role to the dev login `magnet_platform_api` only if that login exists, `WITH INHERIT FALSE, SET TRUE`, like the
    migrator's own grant below (dev only, no operator action). A database that ran `0246` before this change keeps the earlier
    grant without a `WITH` clause, so its dev login still inherits the role; to match, run
    `GRANT platform_api_license TO magnet_platform_api WITH INHERIT FALSE, SET TRUE` as the role that granted it.
    **On Helm, or with a production login of another name, make sure the `platform-api` login is a member of
    `platform_api_license` with `SET` allowed** (e.g. `GRANT platform_api_license TO <login> WITH INHERIT FALSE, SET TRUE`;
    the migration does this for the user that runs it when that user is not a superuser, which is the migrate login, not
    necessarily the `platform-api` one). Without it, reading the stored key fails: `GET /v1/me` leaves `license` out
    (the web app shows that the server does not report license status) and the save answers 500 `internal_error`. Nothing
    else breaks. Check with `select pg_has_role('<login>', 'platform_api_license', 'SET')`.
    **Installs that set `MAGNET_LICENSE_KEY` need no grant:** the stored key is never read and the save answers 409.
  - Deploy `platform-api` and the web app together with `0246`. Rollback: no down step; an older `platform-api` ignores
    the table, and a key saved in Settings is then not used (an older build knows only `MAGNET_LICENSE_KEY`).
- Not run: no database was migrated, no key was issued, saved or verified end to end here, and the grant on a Helm
  login was not tried.

### After `b3dc8355`: Vault on TLS only, Keycloak and proxy guards, restore (#1052, #1055, #1056, #1058, #1059)

Source: the merged diffs of `b3dc8355..4adaf460` (13 commits: #1051-#1063). Docs only; nothing was run on a real host.

**1. Vault: no plain-HTTP listener, `8200` is gone (#1052, #1058). Compose.**

- #1052 publishes Vault's TLS listener, `${MAGNET_BIND_ADDR:-127.0.0.1}:8210`, and `pnpm dev:all` uses
  `VAULT_ADDR=https://localhost:8210` with the Compose dev CA (a `VAULT_ADDR` in `.env` still wins). #1058 then removes
  the plain listener from `infra/vault/config.hcl` (`api_addr` is now `https://vault:8210`) and stops publishing `8200`.
  `infra/vault/init.sh` defaults to `https://vault:8210` with `VAULT_CACERT=/vault/tls/ca.crt`.
- **Action:** anything of yours that talks to Vault on `http://localhost:8200` (scripts, the `vault` CLI) must use
  `https://localhost:8210` with `VAULT_CACERT=<MAGNET_TLS_DIR>/ca.crt` (default `infra/tls/dev/ca.crt`). Never set
  `VAULT_SKIP_VERIFY`. The repo itself uses nothing on `8200` for Compose.
- `config.hcl` and `entrypoint.sh` are bind mounts, so **recreate `vault`** (step 7, same `--env-file` and `-f` flags as the
  deploy). The compose file's port change recreates the container on `up -d` by itself, but a changed bind-mounted file does not, so
  force it to be sure the new `config.hcl` and `entrypoint.sh` are read.
- Helm: at `4adaf460` the chart still defaulted `VAULT_ADDR` to `http://vault:8200`; since #819 (Helm defaults entry at the top) it defaults to `https://vault:8210`. The tofu smoke keeps its own `http://vault:8200` (a separate dev-mode Vault in the cluster).
- Vault's published port is `8210` now: keep `MAGNET_BIND_ADDR` on loopback.

**2. Vault auto-unseal reads the key from the file (#1059). Compose.**

`infra/vault/entrypoint.sh` no longer passes the unseal key as a command-line argument; it runs
`vault write sys/unseal key=@<file>`, the same API call (no token needed), so the key is not in the process list of the
`vault` container. This is part of the same `vault` recreate. #1038 had changed only `vault-init`; both
now behave alike. Not run against a real Vault.

**3. Compose with the proxy overlay: Keycloak and the proxy wait for guards (#1055, #1056).**

- **`proxy-guard` now gates Keycloak too (#1055).** Keycloak imports a realm only once, so it must not start before the
  rendered realm file passed. A bad hand-made realm file therefore stops Keycloak (and everything waiting for it), not only
  the proxy. `proxy-guard` is stricter: any spacing in `"registrationAllowed": true`, and the post-logout redirect URI
  must be exactly `https://<domain>` with no other value anywhere in the file. **#1062 tightens it again:** `redirectUris`,
  `webOrigins` and the post-logout key must each occur **exactly once in the file, counted per occurrence, not per line**
  (a second client, or a second value on the same line, now fails with "must be set exactly once"). A realm rendered by
  `deploy/install.sh` passes (one client); a hand-edited realm file with a second client or a duplicated key does not,
  and then neither Keycloak nor the proxy starts.
- **New one-shot `signup-guard` gates the proxy on the live realms (#1056).** It runs
  `apply-realm-security-retry.sh --check-signup-only` from the Keycloak image and asks the running Keycloak (admin API,
  realms `magnet` and `master`). The proxy does not start while sign-up is open (exit 5) or cannot be read (exit 4);
  it changes nothing. The rest of the stack keeps running. This closes the gap noted above for sign-up only: **an
  existing or restored database with sign-up open keeps the proxy down until you close it.** To fix: `ssh -L
  8080:127.0.0.1:8080 <server>`, open `http://localhost:8080`, realm `magnet` (and `master`, which is checked too), Realm settings,
  Login, User registration off, then run the start command again. `docker compose logs signup-guard` names the realm.
- `signup-guard` needs `KEYCLOAK_ADMIN_USER` and `KEYCLOAK_ADMIN_PASSWORD` in `.env` (already required by Keycloak) and
  the Keycloak CA (`${MAGNET_TLS_DIR}/keycloak/ca.crt`). It does **not** check redirect URIs, web origins or users; those
  still need the console look from item 1 of the section above. The Helm copies of the script got the same option and a
  usage text; Helm installs run no `signup-guard`.
- #1055 also changes `deploy/proxy/README.md` accordingly. Upgrading installs that only had `proxy-guard`: the first `up` after the
  update starts `signup-guard`; if the live realm has sign-up open, the proxy stays down on that first `up`.
- **Later change (#1020): `signup-guard` also checks the redirect settings.** It now runs with `--check-redirects` too and
  needs `MAGNET_DOMAIN` (already in `.env`). The proxy stays down (exit 5) unless the `magnet-web` client of the live
  `magnet` realm has `redirectUris` exactly `https://<domain>/callback`, `webOrigins` exactly `https://<domain>` and
  the post-logout URI `https://<domain>`. An install made with `deploy/install.sh` has these; an install whose realm came
  from the localhost template, or whose client was edited, must fix them in the admin console (Clients, `magnet-web`) before
  the proxy starts. Users are still not checked. Not run against a real Keycloak.
- **Later change (#1020, infosec 7211697789): the same check fails on extra clients and on a trusted identity provider.** The
  proxy stays down (exit 5) when the live `magnet` realm has a client other than Keycloak's built-ins (`account`,
  `account-console`, `admin-cli`, `broker`, `realm-management`, `security-admin-console`) and `magnet-web`, or an identity
  provider with `trustEmail` on. A realm made from the tracked template has neither. If you added a client on purpose, check
  that its redirect URIs are exact and set `MAGNET_ALLOW_CLIENTS="<id> <id>"` in `.env`; otherwise delete it (or turn Trust
  email off) in the admin console. Not run against a real Keycloak: the field names and list layout are those of the fake.

**4. Restore starts with the installer's command (#1056).**

- After `deploy/backup/restore.sh`, do **not** run a bare `docker compose up -d`: that starts without `production.env`
  and without the proxy overlay (no TLS proxy, development settings, none of the guards). `restore.sh` now prints the
  right steps, and `deploy/backup/README.md` has them:

  ```sh
  deploy/install.sh --render-realm
  docker compose --env-file .env --env-file deploy/compose/production.env \
    -f docker-compose.yml -f deploy/compose/proxy.yml up -d --build
  ```

- **`deploy/install.sh --render-realm` (new)** re-renders `deploy/rendered/realm/magnet-realm.json` from the
  `MAGNET_DOMAIN` in the existing `.env`, runs the install check on it, and writes nothing else (no secret is touched). A backup
  does not contain `deploy/rendered/`, so a restore on a fresh checkout needs it. It stops if there is no `.env`, or
  `--domain` differs from the `.env`, or it is combined with `--verify` or `--render-only`.
- **This option also replaces the scratch-copy recipe above** for an existing install **on a checkout that contains #1056**:
  `deploy/install.sh --render-realm` renders the realm into `deploy/rendered/realm/` of the real checkout. It still does
  not add `MAGNET_REALM_DIR` to `.env`; that line (`MAGNET_REALM_DIR=./deploy/rendered/realm`) has to be there, and the
  install check in `--render-realm` fails if it is not. Use the `grep`/`printf` line of the recipe for it.
- A Compose install without the bundled proxy starts with its own command, as before.

**5. Saving the license key in Settings (#1061): needs a role grant on Helm and production logins.** Migration `0246` adds
`runtime.instance_license` and the role `platform_api_license`, and `platform-api` must be able to `SET ROLE` to it. The
details, the check and the failure mode are in
[License key and migrations `0245` and `0246`](#license-key-and-migrations-0245-and-0246-977-1046-1049-1061). The
migration count was 16 files from `5976c877` up to `0246`; with `0247` it is 17.

**6. Not in this range:** #1051 (license notice in the web app), #1053 (`dev:all` smoke env: `MAGNET_LICENSE_KEY` optional),
#1054 and #1060 (agent pill), #1057 (connector docs) have no deploy impact. #1063 only updates the Compose production
notes (`deploy/compose/production.env` comments: Vault serves TLS on `8210`, no plain-HTTP listener) and one line of this file.

Not run: no Compose start with these changes, no Vault, Keycloak or `signup-guard` container, no restore. Reasoned from
the merged files and unit tests.

### After `4adaf460`: proxy guard, backup restore, Helm license key and Vault address, migration 0247 (#1065, #1066, #1068, #1070)

Source: the merged diffs of `4adaf460..ab7f50c7` (9 commits) and the security reviewer's delta list for `4adaf460..be34a1ea`, checked against the
files, plus `ab7f50c7..4d682fa8` (4 commits: #1072 to #1075, section 7 and the Temporal UI row). #1050, #1064, #1071 and #1073 are docs, #1069 and #1074 are web-app changes with no deploy impact. **Nothing was run on a real host.**

**1. Compose with the proxy: `\u` in the rendered realm stops the stack (#1065).**

- `deploy/proxy/proxy-guard.sh` now refuses a realm file that contains a backslash-u escape anywhere (a JSON `\u0055` can spell a key
  name such as `redirectUris` that no grep for the plain name sees). The guard gates Keycloak and the proxy (#1055), so a
  hand-edited `deploy/rendered/realm/magnet-realm.json` with such an escape, even inside a description or display name, keeps both down.
  The realm that `install.sh` renders from `infra/keycloak/magnet-realm.json` has none (0 found at `be34a1ea`).
- `deploy/install.sh --verify` (and the check inside `--render-realm`) gets the same checks: no `\u`, and `"redirectUris"`,
  `"webOrigins"` and `post.logout.redirect.uris` each exactly once. The once-only rule was already in `proxy-guard` since #1062.
- **Action:** only for a hand-edited rendered realm. Run `deploy/install.sh --render-realm` to render it again, or replace the
  escapes by the plain characters, then start again with the same command.

**2. Backup and restore: `proxy-data` (#1066).** See the new bullet in the [backup section](#encrypted-backup-and-restore-1027-what-to-know-before-you-rely-on-it).
`backup.sh` adds `volumes/proxy-data` when the volume exists; `restore.sh` of this release accepts it. **Restore with the same or a newer
release's `restore.sh`**; the old one refuses the archive and changes nothing. The closing text of `install.sh` now names the encrypted
backup command (`deploy/backup/backup.sh --recipient age1... --out DIR`). The age private key stays off the server.

**3. Helm: license key from Vault (`5f33fc7a`).**

- `MAGNET_LICENSE_KEY` is no longer a plain `env` value of `platform-api`. It is an optional `secretEnv` entry: Vault
  `magnet/platform-api/license`, key `license_key`. The Deployment holds a `secretKeyRef` (`optional: true`), so the key is not in the pod
  spec or the Helm release Secret. It is synced by its own ExternalSecret `<release>-platform-api-env-optional`, so a missing Vault entry
  cannot fail `DATABASE_URL` and the other secrets, and the pod starts without it (30-day trial, then `unregistered`).
- **Action (only if you want a key from the environment on Helm):** write it to Vault, wait up to `secrets.refreshInterval`, and restart
  `platform-api` (a `secretKeyRef` is read at pod start). Check that your ExternalSecrets store can read that path. A key pasted in Settings needs no Vault entry (but
  see the `platform_api_license` grant above).
- A non-empty `services.platform-api.env.MAGNET_LICENSE_KEY` in an overlay is refused by the values schema (its `_KEY$` rule accepts only an
  empty value or a path); that rule is unchanged in this range. Remove the line from the overlay.
- `deploy/ci/seed-vault.sh` does not seed optional entries. Compose is unchanged: `MAGNET_LICENSE_KEY` in `.env`.

**4. Helm: the default Vault address is `https://vault:8210` (#1070).** See [the entry at the top](#helm-defaults-for-vault-point-at-the-tls-port-8210-not-plain-8200-819).
Helm installs that set `secrets.vaultAddr` (the SaaS deploy workflow does) see no change. An install that relied on the default
`http://vault:8200` must set `secrets.vaultAddr` to its own TLS Vault, and the pods must trust that certificate: a public CA, or a private CA that you hand to the chart with `secrets.vaultCaConfigMap` (#1075, section 7).
(The Compose `8200` listener was already dropped in #1058, covered above.)

**5. Migration `0247` (#1068).** Additive; the row is in the [migrations table](#migrations-after-b2466177-four-files-0244-0247). It runs in the
normal `migrate` step. No env variable, no Helm value and no Compose file changed for it; `packages/db/schema-ownership.yaml` lists the new function.

**6. Comments only:** #1070 also corrects the comments in `deploy/compose/production.env`: Vault runs as the non-root `vault` user, its unseal key is on a Docker volume and its tokens last 10 years by default. No behaviour change.

**7. Helm: `http://` Vault refused in production, optional private CA (#1075), and the Temporal UI profile (#1072).** Entry at the top: [Helm refuses an http:// Vault](#helm-refuses-an-http-vault-in-production-and-can-trust-a-private-ca-vault-819).

- **Render-time refusal.** When any enabled service has `NODE_ENV=production` (the SaaS and self-host overlays do, the kind smoke overlay does not), `helm template`
  and `helm upgrade` fail if `secrets.vaultAddr`, or the `VAULT_ADDR` a Vault client (model-gateway, oauth-broker, egress-proxy) really gets, is not `https://`.
  The failure is at render, before anything is applied. Set an `https://` address. The deploy workflow's `--set secrets.vaultAddr=...` passes.
- **Private-CA Vault (replaces "the chart sets no CA" in section 4).** Set `secrets.vaultCaConfigMap` to an existing ConfigMap in the release namespace
  that holds a PEM file of CA certificates under `secrets.vaultCaKey` (default `ca.crt`; certificates only, never a key). The chart mounts it read-only at
  `/var/run/magnet/vault-ca/ca.pem` in those three services only. egress-proxy and oauth-broker get `VAULT_CACERT` (their Vault client then trusts only that file);
  model-gateway gets `NODE_EXTRA_CA_CERTS`, so that CA is **also trusted for every provider API model-gateway calls**, because Node's `fetch` has no per-call CA. An env value
  you set yourself for that variable wins. Empty (the default) means off, and a Vault with a public-CA certificate needs nothing.
- **Action:** only for a Helm install with production services whose Vault address is `http://`, or whose Vault certificate chains to a private CA. Everyone else: none.
- #1072 (Compose): `temporal-ui` is under the `temporal-ui` profile; see the table row above.
- Source: the merged diff of #1075 (`4d682fa8`; the chart templates, schema and `deploy/helm/magnet/README.md`, "Vault address and CA") and the unit test it added (not run by me).
  **Not run by me: `helm template`, a cluster or a Vault.** Whether a missing ConfigMap fails the install or leaves the pod waiting was not checked.

Not run: no tests, no Compose, Helm, Vault, Keycloak or ACME. The cross-version restore (old `restore.sh` against a new archive) is
read from the old member list, not tried.

### After `4d682fa8`: Vault token renewal, migration 0248 and the usage report, update and uninstall scripts, backup and restore (#819, #977, #1020, #1092, #1094, #1108, #1117)

This section covers `4d682fa8..1a746601`: #1104 (with its fixes #1105, #1113), #1112, #1115, #1092, #1094, #1103, #1106, #1107, #1108, #1110, #1111, #1116, #1117. Everything in the list above is
**optional or additive except migration `0248` (a grant on Helm without `dbBootstrap`)**. The range also holds changes that can hold a deploy back; they are in the table at the top of this entry and in the sections above, not here: #1078 and #1084 (`signup-guard` keeps the proxy down, [table row](#what-you-must-do-in-one-table-from-5976c877)), #1079 (policy-guard needs `TEMPORAL_PAYLOAD_KEY` in production), #1081 (Helm `temporalTls` render checks), #1090 (backups carry `files/VERSION`; restore with the same or a newer `restore.sh`). Entries at the top of this file hold the same facts per feature.

**1. Migration `0248_usage_report_log` and the daily usage report (#977 F2b: #1104, #1113).** Entry at the top: [Daily usage report scheduler](#daily-usage-report-scheduler-off-by-default-migration-0248-977-slice-f2b).

- It creates the `NOLOGIN` role `platform_api_usage_report` and the table `runtime.usage_report_log`; additive, no down step. The migration grants the role to the dev login `magnet_platform_api` when it exists, `WITH INHERIT FALSE, SET TRUE`.
- **Action, only on Helm without `dbBootstrap` and for a login with another name:** `GRANT platform_api_usage_report TO <platform-api login> WITH INHERIT FALSE, SET TRUE;` once. Without it the report logs `count_error` or a claim error and sends nothing; nothing else breaks. (With `dbBootstrap.enabled` the login exists before `migrate`, so the grant is automatic, as for `platform_api_license`.)
- **Off unless `MAGNET_LICENSE_HEARTBEAT_URL` is an `https://` URL and `NODE_ENV=production`.** No deploy file sets it and a test fails if one does. Do not set it before the privacy notice is published and the legal basis is confirmed; that is the owner's decision and nothing in the code checks it.
- #1113 takes a Postgres advisory lock before the day is claimed, so two claims around UTC midnight cannot both send. No operator action.

**2. model-gateway, oauth-broker and egress-proxy renew their own Vault token (#819: #1112, #1115).** Entry at the top: [oauth-broker and egress-proxy renew](#oauth-broker-and-egress-proxy-renew-their-own-vault-token-819).

- Each service calls `auth/token/renew-self` at start and at half of the lease; the token value does not change, so there is no restart and no new variable for you to set.
- Renewing does not lift the max TTL. The new `VAULT_SERVICES_TOKEN_MAX_TTL` (default `87600h` on Compose; on Helm `helm-issue-tokens.sh issue` uses the TTL, `2160h`) is the explicit max TTL of a newly created token, and `VAULT_SERVICES_TOKEN_TTL` is only the renewal window. **A token that already exists keeps the max TTL it was created with** (none, so Vault's own `max_lease_ttl`). To get a bounded token on Helm, run `issue` and then `revoke-previous` again; on Compose `vault-init` creates the token only when it is missing, so an existing one stays as it is.
- When a service logs `vault token renewal stopped` (error), the token cannot be renewed (400 or 403, or not renewable). The service keeps running until the token expires; re-issue the token.
- Read from the diff and unit tests with a mocked Vault; **not run against a live Vault.**

**3. `deploy/update.sh` and `--rollback` (#1020: #1092, #1103).** Optional. Entry at the top: [`deploy/update.sh`](#deployupdatesh-updates-and-rolls-back-a-compose-install-1020).

- `deploy/update.sh --ref <tag|commit> --out DIR --recipient age1...` takes an encrypted backup **first and stops if it fails**, then fast-forwards the checkout, recreates `vault` first if its config changed, and runs the installer's `up -d --build`. It reports the exit codes of `migrate`, `vault-init` and `signup-guard`. It never writes `.env`, never touches a volume, never unseals Vault.
- Exit codes: 0 updated; **5** the proxy is held back because live sign-up is open (close it, then run the start command again; since #1103 this is reported only when the other services run); 1 failed, and the rollback command is printed.
- Keep `--out` **outside the checkout**: a lock file, `update.log` or a backup inside the repository makes the git tree dirty and the next update refuses to run.
- It needs a pinned `MAGNET_IMAGE_TAG` (not empty, `dev` or `latest`) or `--build-from-checkout`. There is no image signature check.
- `deploy/update.sh --rollback --out DIR --identity KEY.txt [--sha256 HEX]` stops the stack, checks out the pre-update commit, restores the pre-update backup with `restore.sh --force`, renders the realm and starts the stack. **It loses everything written after the update.** It asks for `ROLLBACK` (`--yes` without a terminal), asks for the age private key every time and never keeps it: take the key off the server afterwards. Use a `--sha256` that you recorded off the server.
- Migrations only go forward, so the backup is the way back; rolling the code back without restoring leaves newer migrations on an older service.

**4. `deploy/uninstall.sh` (#1020: #1094, #1106, #1111).** Optional; nothing runs it for you. Entry at the top: same one as above.

- `--uninstall` runs `docker compose down` without `-v` and keeps every volume, `.env`, the TLS directory and `deploy/rendered`.
- `--purge --out DIR` **deletes the data**: the 12 named volumes of the project (as `docker compose config --volumes` lists them), `.env`, the TLS directory, `deploy/rendered`, `.agent-vm-image`. Three gates run first: you type the `MAGNET_DOMAIN`; a complete backup younger than `--max-backup-hours` (default 24) is in `--out`, or you pass `--no-backup` (the Vault unseal key and every provider key stored in Vault are then gone); `docker compose down` succeeds. It does not delete backups and does not look for the age key (`--identity FILE` removes only that path, after a second confirmation).
- The TLS directory is the `MAGNET_TLS_DIR` of `.env`. `--purge` stops before deleting anything when it is a symlink, does not exist (create it and run again if the install has none), differs from an exported shell value, or is not one plain path (#1106); trailing slashes are stripped first (#1111).
- **Deleting is not scrubbing.** Rotate where issued: provider API keys, OAuth client secrets, the Let's Encrypt account key in `proxy-data`.

**5. `backup.sh --keep N`, the lock on `--out`, and the light stack (#1020, #1108, #1110, #1116, #1107).** Backup section: [Encrypted backup and restore](#encrypted-backup-and-restore-1027-what-to-know-before-you-rely-on-it) (it said "no rotation"; that is now optional).

- **`--keep N` (`N` at least 2, #1108)** deletes older backups in `--out` after the new one is complete. A failed backup deletes nothing. It deletes only files named exactly `magnet-backup-YYYYMMDDTHHMMSSZ.tar.age` and their `.sha256`, and never the new backup, never the pre-update backup that `update.sh --rollback` would use (the last `pre-update` line of `OUT/update.log`), and nothing that would leave fewer than `N`. It also removes `.partial` files and `.magnet-restore.*` directories older than a day.
- **An unreadable `OUT/update.log`** (mode 000, root-owned after `sudo update.sh`, a directory) stops the rotation with exit 1 (#1110): the new backup is kept and nothing is deleted. Make it readable by the backup user and run again. A cron job that expects exit 0 will report this.
- **Lock (#1116).** `backup.sh` takes a non-blocking `flock` on `--out` before it stops the stack. A second `backup.sh` on the same `--out` stops with `another backup.sh is running in DIR` and changes nothing, so a cron job and a manual run cannot overlap. Without `flock(1)` it warns and runs unlocked. Not checked on NFS.
- Each backup still holds every secret. `--keep` does not reach copies that you moved off the server.
- **Light backup (#1107).** Restoring a light backup onto a host that still has `minio-data` or the computer volumes of a full stack stops, like any non-empty volume, until you add `--force`, which then empties them.

**6. `restore.sh` refuses more (#1106, #1117).** Everything is refused **before** anything is changed.

- `restore.sh` reads `MAGNET_TLS_DIR=...` from the restored `.env` also in the form `KEY = value` (#1106).
- A `MAGNET_TLS_DIR` from the `.env` is now also refused when it is `.git` or inside it, or when the directory holds files that git tracks (`--force` empties the directory). A `..` that is left after resolving (as in `/missing/..`) is refused for a shell value too (#1117). **If a restore stops on one of these, fix `MAGNET_TLS_DIR` in the restored `.env` (the default `infra/tls/dev` is fine), or export the same directory yourself when it is outside the checkout.**
- An archive that holds a `files/VERSION/` **directory entry** is treated like the marker and refused as malformed, so it cannot skip the version check (#1117). Backups made by `backup.sh` are not affected.

**7. No deploy impact:** #1101 (types `temporal.server.tls.*` in `values.schema.json`; an existing, valid overlay still passes, a wrong type in those keys is now refused at render, which I did not render), #1105 (a comment in `0246`), #1109, #1114 and the avatar PRs (web only), #1098 and #1099 (format and lint).

Not run: no step here ran on a real Compose host, cluster, Vault or Postgres. The scripts were read from their files and READMEs; their tests (a fake `docker`) were not re-run for this note. `0248` and the grant were not run against a real database; the Vault renewal was not run against a live Vault; the claim that a Helm install with `dbBootstrap.enabled` gets the `0248` grant automatically is taken from the README and from how `0246` works, not checked in the chart.

### Rollback (what is new in this entry)

- Everything in the full runbook's rollback section still applies. Keep `TEMPORAL_PAYLOAD_KEY` and never change it.
- **Migration `0248`:** additive, no down step. An older `platform-api` ignores the role and the table; `runtime.usage_report_log` keeps its rows. Nothing sends a report on code from before #1104.
- **Token renewal (#1112, #1115):** going back to a commit before it stops the renewal, and tokens end at their TTL again. Check the token lease (`vault token lookup`) before you go back on an install that depends on renewal.
- **`update.sh --rollback` is a data rollback**, not a code rollback: it restores the pre-update backup and loses what was written after it. See section 3.
- **`restore.sh`:** going back to an older `restore.sh` does not undo anything, but it refuses a backup that holds `files/VERSION` (see the backup section).
- **Migration `0244`:** additive, no down step. An older `agent-worker` ignores the extra column grant.
- **Migrations `0245`, `0246`:** additive, no down step. An older `platform-api` ignores the `runtime.instance` and `runtime.instance_license` tables (a key saved in Settings is then not used).
- **Proxy overlay (#1042):** going back to a commit before it, the realm directory and `MAGNET_REALM_DIR` are simply
  unused. Nothing changes in the live realm either way.
- **`config.hcl`:** removing the `enable_unauthenticated_access` line and recreating `vault` closes the endpoint again;
  `vault-init` from `1d85e26a` then fails on every run after the first (the root token is made through that endpoint).
  Roll `vault-init` back together with it (and see the root-token rollback trap in the full runbook).
- **#1058 (no `8200`):** going back to a commit before it, recreate `vault` so the plain listener and the `8200` mapping
  return. Nothing is stored differently; the TLS listener on `8210` exists in both.
- **#1055, #1056 (guards):** going back removes `signup-guard` and the Keycloak wait. A realm you closed in the console
  stays closed.
- **Migration `0247`:** additive, no down step. Older code ignores `last_seen_at` and the function; `ensure_user` keeps its signature.
- **#1065:** going back to a commit before it only drops the `\u` check. **#1066:** going back, the old `restore.sh` cannot read a backup
  made after it; keep the newer `restore.sh` for those files.
- **Helm license key and #1070:** going back, a key kept only in Vault is not read by the old chart (it read `env.MAGNET_LICENSE_KEY`),
  and the chart default returns to `http://vault:8200`; an explicit `secrets.vaultAddr` is unaffected either way.
- **#1075:** going back to a commit before it removes the `http://` refusal and the `secrets.vaultCaConfigMap` setting. The ConfigMap you created is left alone.
- **Proxy:** `docker compose up -d` without the overlay file removes it from the command; remove the `proxy` container
  by hand (`docker compose rm -sf proxy`) if it stays. Sign-up stays whatever you set in Keycloak.
- Not tried.

### Smoke checks for this entry

- [ ] `migrate` exited 0 and applied 18 files from `5976c877` (the last is `0248_usage_report_log`; 17 and `0247_user_last_seen_count_accounts` if you stop at `4d682fa8`);
      a second run applies none. `select count(*) from runtime.instance` is 1.
- [ ] License (#1061): the `platform-api` login can `SET ROLE platform_api_license` (`select pg_has_role('<login>', 'platform_api_license', 'SET')` is `t`; mandatory on Helm without `dbBootstrap` and on non-dev logins, unless `MAGNET_LICENSE_KEY` is set). As an administrator, `GET /v1/me` has `license`; with `MAGNET_LICENSE_KEY` unset, saving a valid key in Settings answers 200 and `keySource` becomes `settings`; with it set the save answers 409.
- [ ] Compose: after `up -d --force-recreate vault` and the full `up -d` (same flags as the deploy), `vault-init` exited 0 (no "could not generate a
      root token"), `docker compose run --rm --no-deps --entrypoint ls vault-init /vault/init` shows `unseal-key`
      and no `root-token`.
- [ ] `TEMPORAL_PAYLOAD_KEY` is set and stored off the server; `agent-runtime`, `agent-worker` and `task-scheduler`
      run with 0 restarts and the key is not in any log.
- [ ] An agent that has `ask_user`, started by you in a chat thread, can still ask and the card shows. The same ask
      from a delegated task returns `not_available` and the task does not wait.
- [ ] Proxy, if used: `MAGNET_REALM_DIR` is set, `docker compose ... config` succeeds and `proxy-guard` exited 0. The
      `signup-guard` exited 0 (`docker compose ... logs signup-guard` says "sign-up is closed in realm(s)"). The
      **live** realm has sign-up off and the exact redirect URIs (console check above). The sign-up URL above shows no registration form; `https://auth.<domain>/admin` and
      `/realms/master` answer 404; the response headers carry no `Strict-Transport-Security` (expected).
- [ ] Compose: `docker compose port vault 8210` answers on the loopback address, and `docker compose ps vault` shows no `8200` mapping. `VAULT_CACERT=<MAGNET_TLS_DIR>/ca.crt vault status -address=https://localhost:8210` works.
- [ ] Compose, after a restore: `deploy/install.sh --render-realm` ran before the start command, and the start command
      (not a bare `up -d`) was used.
- [ ] Compose, if you use backup: a backup of a test install produced a `*.tar.age` and a sha256, and a restore on a
      spare host with `--identity` and `--sha256` brought the stack up. If a proxy ran, the archive lists `volumes/proxy-data` and the
      restore used this release's `restore.sh`.
- [ ] Proxy, if used and you edited the realm by hand: `grep -F '\u' deploy/rendered/realm/magnet-realm.json` prints nothing and `proxy-guard` exited 0.
- [ ] Helm: `kubectl get externalsecret <release>-platform-api-env-optional` exists; with the Vault entry, `platform-api` shows `license.keySource`
      `environment`, without it the pod runs and the state is the trial. `helm template` with your overlays shows `VAULT_ADDR` as your `secrets.vaultAddr`.
- [ ] EKS / GKE: the staging checklist passed before prod.

Not verified for this entry: no step was run on a real Compose host, cluster, Vault, Keycloak, Caddy or Temporal.
The recreate of `vault` after the `config.hcl` change (that a plain `restart` is not enough is inferred), the Keycloak console steps for sign-up and the client URLs, the
17-file migration count on a real `5976c877` database, `MAGNET_REALM_DIR` and `proxy-guard` (including the #1062 once-only counts) under a real `docker compose`
(the render and the guard script ran on a scratch copy only, at `14093eeb`, before #1062), the `8210` auto-unseal and the file-based unseal call in a real `vault` container, the removal of `8200` and the recreate
of `vault`, `signup-guard` and the Keycloak wait on `proxy-guard` under a real `docker compose` and against a live Keycloak,
`deploy/install.sh --render-realm` on a restored host, the
license state after `0245`, the `0246` role grant on a Helm or production login and a key save in Settings on a real database, the proxy with real certificates, the backup and restore on
Docker, and the replay of old workflow histories are reasoned from the files and commit messages, not measured.
Since `4adaf460` also not verified: `migrate` with `0247` on a real database (and its effect on `ensure_user` at sign-in), the Helm chart
rendered or deployed with the optional license ExternalSecret and the 8210 default, a restore of a `proxy-data` backup with an old and a new
`restore.sh`, `proxy-guard` and `install.sh --verify` against a realm with a `\u` escape under real Compose, and the tests of #1065, #1066 and #1070.

## Upgrade from 5976c877 (#939) to b2466177 (#1028): full runbook, Temporal authorizer, Keycloak TLS, Vault root token

**Who:** everyone who runs a build from `5976c877` (the deployed commit this note was written for) and moves to
`main` at `b2466177` or newer. This is the one place to read first. It covers `5976c877..b2466177`, 56 commits:
the two entries below it (`5976c877..0a9c2169` and `0a9c2169..87c169fc`, 41 commits, kept as they are for the
detail) plus the 15 commits `87c169fc..b2466177` described here. A host that already runs `87c169fc` only needs the
sections marked **new since 87c169fc**.

**There are 13 database migrations in the whole range and none after `87c169fc`.** Everything new since
`87c169fc` is deploy configuration: Helm values and hooks, Compose services, scripts. The rest is web-app,
platform-api and agent code that needs a normal full deploy (#1010, #1013, #1014, #1016, #1019, #1029).

### What an operator has to do, all in one table

| Change | Affects | Action before you deploy |
| --- | --- | --- |
| Migrations `0233`-`0243`, 13 files, including a duplicate `0239` and `0241` (#957 .. #1008) | every install | None to prepare; they run first in the deploy ([list](#migrations-in-this-range)). Back up first. |
| `TEMPORAL_PAYLOAD_KEY` (#947) | all installs: `agent-runtime`, `agent-worker`, `task-scheduler` | **Create it.** Helm: Vault `magnet/temporal/payload-codec`, key `key`. Compose: host `.env`. Format `k1:$(openssl rand -base64 32)`. Details: [earlier entry](#upgrade-from-5976c877-939-to-0a9c2169-956-temporal-payload-key-keycloak-master-realm-helm-checks). |
| Per-service Vault tokens in `.env` (#970, #976) | Compose | **Set `VAULT_MODEL_GATEWAY_TOKEN`, `VAULT_OAUTH_BROKER_TOKEN`, `VAULT_EGRESS_PROXY_TOKEN`** (three different random values, all different from `VAULT_DEV_ROOT_TOKEN`), or `up` stops with `set in .env`. [Compose entry](#compose-per-service-vault-tokens-970-and-retiring-the-shared-token-819). |
| Script `infra/vault/helm-issue-tokens.sh` (#1022) | Helm, optional but recommended | Run `issue` before the upgrade (or later), restart the three services, then `revoke-previous`. Tokens last 2160h (90 days) and nothing renews them: calendar the next `issue`. A TTL or max TTL of `0` is refused (#1126). [Helm entry](#helm-retiring-a-shared-vault-token-819). |
| Vault root token no longer stored (#1028) | Compose | **Stop using the file `root-token` on the `vault-init-data` volume** (scripts, runbooks). `vault-init` revokes and deletes it on the first `up`. See [below](#vault-root-token-is-no-longer-stored-1028-new-since-87c169fc). |
| Temporal authorizer, enforce mode, internal frontend (#1011, #1024) and the SAN pre-upgrade check (#1026) | Helm with `temporalTls.enabled` (`values-saas.yaml`, `values-selfhost.yaml`, kind) | **Provide the Magnet Temporal server image, check the four client certificates, check the internode CA.** See [below](#temporal-authorizer-in-enforce-mode-1011-1024-1026-new-since-87c169fc). Breaking. |
| Keycloak https listener (#1021) | Compose: automatic. Helm: opt-in `keycloakTls.enabled` | Helm opt-in: write Vault `magnet/keycloak/tls` first. Both: expect one Keycloak restart. See [below](#keycloak-https-listener-1021-new-since-87c169fc). |
| NetworkPolicy enforcement on EKS (#962) and GKE (#1001) | `tofu apply` of `infra/tofu/providers/aws` or `gcp` | Staging first; GKE recreates the nodes once. [Section](#eks-and-gke-network-policy-962-1001-refs-961-staging-first). |
| Encrypted backup and restore (#1027) | Compose | **Not in this range** (merged after `b2466177`, see the [entry above](#encrypted-backup-and-restore-1027-what-to-know-before-you-rely-on-it)). Nothing to deploy or configure. |
| `ask_user` tool, `0241_ask_user_tool` (#996, #1009, #1012) | agents | Nobody has it until you grant it per agent. It is refused in unattended runs, now also inside `agent-worker` (#1012). |
| Step-up for risky settings (#945), routines (#951), Keycloak `master` realm (#940) | all | Behaviour changes, no setup. [Earlier entry](#upgrade-from-5976c877-939-to-0a9c2169-956-temporal-payload-key-keycloak-master-realm-helm-checks). |
| Agent link pill, rail sections, task status "waits for your answer" (#1010, #1013, #1014, #1016, #1019, #1029) | web-app, platform-api, agent-runtime | None. Deploy all services together: web-app reads the new optional `question` field of the task status (#1010), and the roster in the prompt context gets an optional `id` (#1029). Both are additive. |
| `gate:verify` refuses a PR body without an `Agent:` line (#1023) | contributors only | Not an operator action. |

### Migrations in this range

`migrate` applies the 13 files in file-name order, one transaction each, before the new services start (Compose
one-shot, Helm hook Job). All are additive and have no down step:

| File | Subject |
| --- | --- |
| `0233_question_events_indexes` | indexes for question events |
| `0234_thread_event_ids_questions` | `event_log.thread_event_ids` includes questions |
| `0235_question_answered_event` | event type `question.answered` and its policy |
| `0236_question_types_explicit` | explicit question types, rebuilds indexes |
| `0237_question_asked_once_idx` | one `question.asked` per question |
| `0238_agent_worker_question_asked` | policy for `agent_worker_writer` |
| `0239_agent_worker_question_source_owner` | policy pin for `agent_worker_writer` |
| `0239_routine_paused_by` | `scheduling.routine.paused_by`; routines that are off become "paused by the user" |
| `0240_runtime_reads_question_answered` | `runtime_service` may read `question.answered` |
| `0241_ask_user_tool` | seeds the `ask_user` tool |
| `0241_runtime_appends_question_expired` | `runtime_service` may append `question.expired` |
| `0242_question_open_count` | two functions: at most one open question per task |
| `0243_follow_up_ensure_paused_by` | plan follow-up routine stays off when the user paused it |

The **duplicate numbers `0239` and `0241` are not an error**: the migrator sorts by the whole file name and records
it. A run from a `5976c877` database reports 13 applied files; a second run applies none. Lock behaviour (SHARE lock
on `event_log.event` while four files build indexes, `lock_timeout = 5s` and "run it again" on a lock error) is in the
[entry for `0a9c2169..87c169fc`](#upgrade-from-0a9c2169-956-to-87c169fc-1009-migrations-0233-0243-vault-tokens-network-policy);
run the migrations with tasks stopped.

### Vault root token is no longer stored (#1028), new since 87c169fc

**Who:** Compose installs (`vault-init`). Helm has no `vault-init`.

- Before: `vault-init` saved the initial root token as `root-token` on the `vault-init-data` volume.
- Now: a first run keeps the root token in memory and revokes it when the script exits. Every later run makes a
  root token from the unseal key (`vault operator generate-root`) and revokes it on exit. The token has no expiry:
  it lives only until `vault-init` exits, so a hard kill (`docker kill`, host crash) can leave a valid root token
  behind. If that happens, revoke it by hand. An install
  that still has the file uses that token once, revokes it and deletes the file. A stored token that is already
  dead is replaced from the unseal key.
- **Do not confuse the two names.** The Vault root token is gone. `VAULT_DEV_ROOT_TOKEN` in `.env` is the
  deprecated *shared services token* (policy `magnet-services`, see the Compose entry); it stays set and is
  unaffected.
- **Operator action:** anything of yours that read `root-token` from the volume stops working after the first `up`.
  Use the generate-root flow with the unseal key instead.
- **The unseal key stays on the volume.** Whoever is root on the host can still make a root token, so this removes a
  standing credential, not host-root access. Back up `vault-init-data` and `vault-data` together: without the
  unseal key the Vault cannot be opened. **Those two together are the unseal key plus all Vault data: a copy is a
  full compromise.** Encrypt the backup, restrict access to it and do not store it on the same host.
- **If the revoke fails, `vault-init` exits non-zero** ("could not revoke the root token used by this run; revoke it
  by hand") and every service that waits for `vault-init` stays down. Check the `vault-init` log after the first `up`.
- **Rollback trap:** an image from before #1028 refuses to run when `root-token` is missing ("Vault is initialised but
  .../root-token are missing", exit 1). After this upgrade the file is gone, so a Compose rollback of `vault-init`
  needs a root token written back to `root-token` by hand. Reasoned from the old script, not tried. See Rollback.

### Temporal authorizer in enforce mode (#1011, #1024, #1026), new since 87c169fc

**Who:** Helm installs with `temporalTls.enabled=true` (the saas and selfhost overlays, the kind smoke) and the
in-cluster Temporal. Compose runs the stock Temporal image and is unchanged. With `temporal.externalAddress` no
authorizer and no check run, and the frontend NetworkPolicy does not apply: restrict the network yourself.

**What changes.** The Temporal server image is now `ghcr.io/scd-24/magnet-temporal-server`, the stock
`temporalio/server` 1.32.2 (the version of the subchart and Compose, so no Temporal schema change) with Magnet's
claim mapper and authorizer, built from `infra/temporal-server` by `deploy/docker/temporal-server.Dockerfile`. The
frontend runs it with `MAGNET_TEMPORAL_AUTHZ_MODE=enforce`. The caller is the single URI SAN
`spiffe://<trust domain>/<service>` of the client certificate (trust domain `magnet.local` unless
`MAGNET_TEMPORAL_TRUST_DOMAIN` says otherwise). Allowed, in namespace `default` only: `agent-runtime` and
`agent-worker` as workers (never namespace administration), `task-scheduler` `StartWorkflowExecution` and
`DescribeNamespace`, `policy-guard` `SignalWorkflowExecution`. Every other certificate that chains to the frontend CA
gets nothing except health and `GetSystemInfo`. `internal-frontend` is now enabled: Temporal's own system worker, the
admin tools and the namespace job use it.

**The render now fails** with `temporalTls.enabled=true` when a Temporal service runs another image, when
`internal-frontend` is off, or when `temporal.server.frontend.additionalEnv` (or, if that is unset, `temporal.server.additionalEnv`) does not set
`MAGNET_TEMPORAL_AUTHZ_MODE` to `enforce`. `audit` renders only with `temporalAuthz.allowAudit=true` and is meant
for one release. The overlays in the repo set all three; **your own overlay or values must set them too.**

**Operator actions before `helm upgrade`:**

1. **The image must exist in your registry.** `deploy.yml` builds it and writes `temporal.server.image.tag:
   <sha>@<digest>` into `images-values.yaml`; the overlays default to `repository: ghcr.io/scd-24/magnet-temporal-server`,
   `tag: 0.0.0-dev`, which the render refuses until you set the tag you pushed. If you do not deploy through `deploy.yml`, build it
   (`docker build -f deploy/docker/temporal-server.Dockerfile .` from the repository root), push it, and set
   `temporal.server.image.repository` and `tag`. `0.0.0-dev` is only a placeholder: `deploy.yml` pushes `<repository>:<sha>` and no workflow publishes a `0.0.0-dev` tag, so a self-host install must set the tag it pushed. The render now refuses an empty tag, the placeholder `0.0.0-dev` (also as `0.0.0-dev@sha256:...`) and a repository without a registry (the subchart ignores `global.imageTag` and `global.imageRegistry`), but it cannot tell whether the tag exists in your registry (#1025).
2. **Each of the four clients' `tls.crt` needs exactly one URI SAN `spiffe://<trust domain>/<svc>`**: `agent-runtime`,
   `agent-worker`, `task-scheduler`, `policy-guard` in Vault `magnet/<svc>/tls`. A client without it is denied, its
   workflows stall, and no pod crash-loops, so a rollout check does not notice. #1026 checks it for you: a
   `pre-install,pre-upgrade` hook Job `<release>-temporal-san-check` (hook weight -15, before `db-bootstrap` at -10 and
   `migrate` at 0) reads the four certificates from Vault and **fails the release** naming the client and the reason,
   before any new pod rolls out and before the migrations run. It needs the External Secrets operator to sync its hook
   ExternalSecret and `node` in the migrator image. It checks the SAN only, not chain, validity or key usage. Switch it off
   with `temporalAuthz.checkClientSans=false`; it is not rendered in `audit` mode. If you are unsure of your certificates, use
   `MAGNET_TEMPORAL_AUTHZ_MODE=audit` with `temporalAuthz.allowAudit=true` for one release, look for
   `Temporal call would be denied by the authorizer.` lines for the four clients in the frontend logs, then remove both.
3. **The internode CA must not trust the service CA.** `internal-frontend` treats every caller that chains to the
   internode `ca.crt` as a Temporal system administrator. Check `magnet/temporal/internode-tls`.
4. Plan for **a Temporal restart** (new image, new `internal-frontend` pods): workflows are unavailable during it.
   This is one more reason to drain tasks first.

Not verified: the image was never built here, no real Temporal ran in enforce mode, and the hook Job never ran in a
cluster (#946 and #1025 are open for the live checks).

### Keycloak https listener (#1021), new since 87c169fc

**Compose, automatic.** `tls-init` now also issues a Keycloak server certificate from the dev CA (SAN `keycloak`,
`localhost`, `127.0.0.1`) into `${MAGNET_TLS_DIR:-./infra/tls/dev}/keycloak`. Keycloak serves https on 8443 inside
the Compose network (not published to the host) and now waits for `tls-init`. The `keycloak-realm-security` one-shot
uses `https://keycloak:8443` and trusts only that CA (`KC_CA_FILE`; no insecure switch). Port 8080 stays for the
services and the host. No `.env` change. The `keycloak` container is recreated: expect a short login outage. A
missing `keytool` in the Keycloak image makes the one-shot fail (exit 2); it does not block other services. A
Keycloak that rejects the certificate or the new settings is a login outage, not only a failed one-shot.
**If you supply your own `MAGNET_TLS_DIR`** without the CA key (`ca.key`), `tls-init` cannot sign and writes no
`keycloak/` directory, so the `keycloak` container has no certificate and does not start (login outage). Provide
`keycloak/{tls.crt,tls.key,ca.crt}` in that directory before the upgrade (the key readable by uid 1000, SAN `keycloak`).
Reasoned from `scripts/dev-tls-init.mjs`, not run.

**Helm, opt-in.** `keycloakTls.enabled` defaults to `false`; nothing changes for the hook. To turn it on:

1. **First** write Vault `magnet/keycloak/tls` with `tls.crt`, `tls.key` and `ca.crt`. The certificate needs the SAN
   `<keycloak fullname>-http.<namespace>.svc` (for example `keycloak-http.magnet.svc`).
2. Then set `keycloakTls.enabled=true` and upgrade. With the Secret missing, Keycloak refuses to start (a login
   outage); with a wrong SAN or CA the post-upgrade `keycloak-realm-security` Job fails and so does the release.
3. The hook then calls `https://<fullname>-http.<namespace>.svc:8443/auth`; the NetworkPolicy allows it on 8443 only.
   `realmSecurity.keycloakUrl` must be https while `keycloakTls.enabled`.

Regardless of the switch, the `keycloak` subchart values gained an optional `tls` volume and two `envFrom` entries, so
**the Keycloak StatefulSet rolls on this upgrade** (brief login outage). The plain HTTP listener stays on, and the
services' `OIDC_ISSUER` still use it; moving them to https is not done (#905, #919 stay open). Not verified: no Keycloak
26.8.2, `kcadm.sh --truststore` or `keytool` was run.

### Steps in order

1. **Back up** Postgres (including the Temporal and Keycloak databases). Compose: also the `vault-data` and
   `vault-init-data` volumes (Vault and its unseal key). Record the running commit and image tags. The two Vault
   volumes together are a full Vault compromise: encrypt the copy, restrict access, keep it off the host.
   The `vault-init-data` copy alone holds the unseal key and, on an install that still has the file, the old
   `root-token`: treat it as a **root credential** for Vault, not as an ordinary backup.
   The repo has no tested backup tool in this range (#1027 is not merged).
2. **Stop or drain running tasks**: none `running` or waiting. #971 and #973 changed the task workflow and a task that
   is mid-flight while pods roll can meet old and new workflow code (replay not verified); the Temporal restart and
   the payload codec add to that.
3. **Create `TEMPORAL_PAYLOAD_KEY`** and store it in your secret manager or Vault backup, **separately from the
   Postgres/Temporal backup**: the key next to the ciphertext it protects undoes the codec. Keep it for as long as you
   keep any Temporal backup taken after the upgrade (without it those payloads cannot be read).
4. **Compose:** set the three per-service Vault tokens in `.env`. Keep `VAULT_DEV_ROOT_TOKEN`; leave
   `VAULT_REVOKE_SHARED_TOKEN` empty until you have checked that nothing else uses the shared token.
   **Helm:** run `infra/vault/helm-issue-tokens.sh issue` if you want per-service tokens (optional); render your
   overlays with `helm template` and fix what the new checks refuse (`from: [{}]` in `extraIngress`, OIDC URL in
   `secretEnv`, Temporal image/mode/internal-frontend from the section above); make sure the `magnet-keycloak-admin`
   Secret holds the current admin credential (the `master` realm lockout, earlier entry).
5. **Helm:** have the Temporal server image ready and the four client certificates and the internode CA checked
   (section above). Decide whether to switch on `keycloakTls` now (write its Vault path first) or later.
6. **EKS / GKE:** `tofu apply` of the network policy on staging, run its checks, then prod. Add metrics scrapers to
   `extraIngress` / `extraInternalIngress` first.
7. **Deploy `b2466177` (or newer)**: `helm upgrade ...` with your overlays, or
   `docker compose --env-file .env --env-file deploy/compose/production.env up -d --build`. Helm order:
   hook ExternalSecret and ConfigMap (-20), `temporal-san-check` (-15), `db-bootstrap` (-10), `migrate` (0), the
   release, `keycloak-realm-security` (post-upgrade). Compose: `db-bootstrap`, `migrate`, `tls-init` and `vault-init`
   (revokes the old root token) run as one-shots, then the services follow their `depends_on`.
8. Check that `migrate` exited 0 and applied 13 files (a re-run says 0). Check the `vault-init` log (Compose) and the
   `temporal-san-check` Job log (Helm).
9. **Helm, after the services run with the new tokens:** `infra/vault/helm-issue-tokens.sh revoke-previous`.
   **Compose:** once nothing else uses the shared token, set `VAULT_REVOKE_SHARED_TOKEN=1` and `up -d vault-init`.
10. Run the smoke checklist, then start tasks again.

### Rollback

- No procedure in this range was tested. Roll the services back together and keep `TEMPORAL_PAYLOAD_KEY` (history
  written after the upgrade is ciphertext that a pre-#947 service cannot read; restoring the pre-upgrade Temporal
  backup loses what came after).
- **Migrations:** additive, no down step, do not drop anything by hand. Older services against the new schema were not
  tested. `0239_routine_paused_by` is not undone.
- **Temporal authorizer:** the image carries no data change. To roll back, use `helm rollback <release> <revision>`
  or deploy the previous commit's chart. Do not set stock image / `internal-frontend` off on the new chart with
  `temporalTls.enabled=true`: the render is refused (see above). For a faster relief set the mode to `audit` together with
  `temporalAuthz.allowAudit=true`: denials are then logged and allowed. A Temporal restart happens either way.
- **Keycloak TLS:** set `keycloakTls.enabled=false` (the hook goes back to `http://keycloak-http/auth`). The
  StatefulSet rolls on this upgrade even with TLS off (the Keycloak env and volume entries changed), so expect
  a restart either way. Compose: the earlier image simply ignores the extra certificate. The `master` realm lockout and password policy stay in the
  realm either way.
- **Vault, Compose:** a revoked token cannot be restored. After #1028 the file `root-token` is gone and an image from
  before #1028 stops at "root-token are missing". Make a root token with `vault operator generate-root` from the
  unseal key and write it to `root-token` on `vault-init-data` (create it with `install -m 0600`, owner root). The
  old `vault-init` reads that file on every `up` and never replaces it, so **leave the token in the file while you
  run the old image**; revoking it makes the next `up` fail with 403 and the three Vault clients stay down. This
  brings the standing root credential back. On roll-forward the new `vault-init` uses it once, revokes it and
  deletes the file. Not tried. For the shared services token and `VAULT_REVOKE_SHARED_TOKEN`, see the Compose entry.
  To undo a revoke of the shared token: `docker compose run --rm --no-deps --entrypoint rm vault-init -f
  /vault/init/shared-token-revoked`, then `docker compose up -d vault-init` with `VAULT_REVOKE_SHARED_TOKEN` empty
  (full steps in [the Compose entry](#compose-per-service-vault-tokens-970-and-retiring-the-shared-token-819)).
- **Vault, Helm:** a revoked old token is gone; run `helm-issue-tokens.sh issue` again and restart the services.
- **Network policy:** `tofu` alone does not revert enforcement; see the rollback in its section.

### Post-deploy smoke checklist

- [ ] `migrate` exited 0 (13 files applied from `5976c877`); `agent-runtime`, `agent-worker` and `task-scheduler` are up
      with 0 restarts and no `TEMPORAL_PAYLOAD_KEY` error; the key never appears in logs.
- [ ] Start a task; it runs to completion; the new workflow's payloads in Temporal are `binary/encrypted`.
- [ ] Helm: the `temporal-san-check` Job completed (or you set `checkClientSans=false` on purpose);
      `kubectl get pods` shows the Magnet image (`magnet-temporal-server`) on `frontend`, `history`, `matching`, `worker`
      and a running `internal-frontend`; the frontend logs show no `PermissionDenied` for the four clients and the
      workflow above still ran; `temporal` namespace commands from admin-tools still work through the internal frontend.
- [ ] A pod outside the four clients, or a certificate without the SPIFFE SAN, is denied on the frontend (Helm).
- [ ] Compose: `vault-init` exited 0; `docker compose run --rm --no-deps --entrypoint ls vault-init /vault/init`
      shows `unseal-key` and no `root-token` (the `vault-init` log shows the revoke; do not copy an old root token out
      to test it, that creates the credential copy #1028 removes);
      model-gateway, oauth-broker and egress-proxy are up and each uses its own token (save an LLM key; make one
      credentialed egress request).
- [ ] Keycloak is Ready; login still works through the usual URL; `keycloak-realm-security` completed (Compose service
      exit 0, Helm Job); `GET /admin/realms/master` and `/magnet` show `bruteForceProtected: true`. With
      `keycloakTls.enabled`: the Job log shows it talked to `https://...:8443`.
- [ ] Helm with `vaultPolicies.enabled=true`: the ConfigMap `<release>-vault-policies` has three `magnet-*.hcl` keys, and
      each service token carries only its own policy.
- [ ] A question card renders in chat and the task status shows that the task waits for the answer; an agent reply can use
      the agent link pill; a routine the user paused is not resumed by an unattended run.
- [ ] EKS / GKE: the staging checklist passed before prod.

Not verified for this entry: nothing here was run against a real cluster, Compose host, Vault, Keycloak or Temporal.
Statements come from the merged commits, the migrations, the READMEs and the scripts. Lock times, replay of old workflow
histories, the Keycloak and Temporal live behaviour and the EKS probe behaviour are reasoned, not measured.

## Upgrade from 0a9c2169 (#956) to 87c169fc (#1009): migrations 0233-0243, Vault tokens, network policy

**Who:** everyone who runs a build from `0a9c2169` or older and moves to `87c169fc`. Moving to `main` after
`87c169fc`, read the [full runbook](#upgrade-from-5976c877-939-to-b2466177-1028-full-runbook-temporal-authorizer-keycloak-tls-vault-root-token)
first. This covers the commits
`0a9c2169..87c169fc` on `main`. If you upgrade from before `5976c877`, do the
[earlier entry](#upgrade-from-5976c877-939-to-0a9c2169-956-temporal-payload-key-keycloak-master-realm-helm-checks)
first (or in the same step) and read both.

What needs an operator in this range:

| Change | Affects | Action |
| --- | --- | --- |
| 13 new migrations, `0233`-`0243` (#957, #967, #968, #978, #979, #996, #997, #1005, #1008) | every install | Run them before the new services start (below). |
| `TEMPORAL_PAYLOAD_KEY` (#947, in the previous entry) | `agent-runtime`, `agent-worker`, `task-scheduler` | Still required. Not new here, but a host that skipped the previous entry must set it now. |
| Per-service Vault tokens in `.env` (#970, #976) | Compose | **Breaking:** three new required variables. See the [Compose entry](#compose-per-service-vault-tokens-970-and-retiring-the-shared-token-819). |
| Per-service Vault policies (#993) | Helm | Opt-in, default off. Nothing renders until you set `vaultPolicies.enabled=true`. |
| `realmSecurity.keycloakUrl` (#969) | Helm | Optional. The default (empty) keeps `http://keycloak-http/auth`: no change. |
| NetworkPolicy enforcement on EKS (#962) and GKE (#1001) | Helm on EKS or GKE, applied with `infra/tofu/providers/aws` or `gcp` | **Staging first**, see below. |
| `ask_user` tool (#996, #1009) | agents | New first-party tool, seeded by `0241_ask_user_tool`. Nobody gets it until you grant it to an agent. It is refused in unattended runs. |
| Question events, option-question cards, rail sections, Usage page (#957, #975, #971, #973, #992, #994, #1002, #965 and friends) | web-app, agent-runtime, agent-worker | No action beyond the migrations and a full deploy of all services. |

### Before you start

1. **Stop running tasks, then deploy.** Do not roll this out over live work. #971 and #973 change the
   `agent-runtime` task workflow: a step can now end in `awaiting_question`, the workflow has a new
   `questionAnswered` signal and a wait with a deadline, and a new subscriber and a new event writer
   (`question.expired`) run in the service. Let running tasks finish or cancel them and check that none is
   `running` or waiting, deploy, and only then start new tasks. A task that is mid-flight while the pods
   roll can see old and new workflow code. Not verified: replay of a history recorded by the old code against
   the new workflow code (the new code adds no `patched()` marker). Draining is the safe route and costs
   nothing.
2. **Back up Postgres and the Temporal database**, and record the running tags (rollback).
3. **Compose:** add the three Vault tokens to the host `.env` before `docker compose up`, see
   [the Compose entry](#compose-per-service-vault-tokens-970-and-retiring-the-shared-token-819). Without
   `VAULT_MODEL_GATEWAY_TOKEN`, `VAULT_OAUTH_BROKER_TOKEN` and `VAULT_EGRESS_PROXY_TOKEN`, `up` stops with
   `set in .env` and changes nothing. `VAULT_DEV_ROOT_TOKEN` stays set (the deprecated shared token);
   `VAULT_REVOKE_SHARED_TOKEN` stays empty until you have checked that nothing else uses it.
4. **Helm:** each of `model-gateway`, `oauth-broker` and `egress-proxy` already reads its own token from
   `magnet/<svc>/vault`; the chart has never said which policy sits behind it. #993 adds the three policies
   (`deploy/helm/magnet/files/vault-policies/*.hcl`, identical to `infra/vault/policies/*.hcl`).
   Set `vaultPolicies.enabled=true` to render them in the ConfigMap `<release>-vault-policies`; loading them
   into Vault and issuing each token with only its own policy is still your job. The command is in the
   [Helm README](../deploy/helm/magnet/README.md#per-service-vault-tokens-819). The render fails when two
   services read one Vault path and key. If your tokens today carry a wider policy, nothing changes until you
   reissue them and revoke the old ones: `infra/vault/helm-issue-tokens.sh issue`, restart, then
   `revoke-previous` ([entry](#helm-retiring-a-shared-vault-token-819)).
5. **EKS or GKE, tofu:** read "EKS and GKE network policy" below before you `tofu apply`.

### Database migrations 0233-0243

`migrate` (Compose one-shot, Helm pre-install/upgrade hook Job) applies the pending files in lexical order,
one transaction each, so the new services must not start before it ends. Compose and Helm already order it
that way. All are additive and idempotent; none drops a column or table.

- Files: `0233_question_events_indexes`, `0234_thread_event_ids_questions`, `0235_question_answered_event`,
  `0236_question_types_explicit`, `0237_question_asked_once_idx`, `0238_agent_worker_question_asked`,
  `0239_agent_worker_question_source_owner`, `0239_routine_paused_by`, `0240_runtime_reads_question_answered`,
  `0241_ask_user_tool`, `0241_runtime_appends_question_expired`, `0242_question_open_count`,
  `0243_follow_up_ensure_paused_by`.
- **Two files start with `0239` and two with `0241`.** Both are fine: the migrator sorts by file name and
  records the whole name, so a shared number is no error. A migration run that reports 13 applied
  files from a `0a9c2169` database is the expected result (the Helm hook log and `applied N migration(s)` in
  the Compose `migrate` log).
- **Locks on `event_log.event`:** `0233`, `0236`, `0237`, `0241_runtime_appends_question_expired`, `0351` and `0352` build or rebuild partial indexes with
  `CREATE INDEX` (not `CONCURRENTLY`: the migrator runs a file in a transaction). That takes a SHARE lock, so
  appends to the event log wait while an index builds, and the build reads the whole table once. `0236` also
  drops two indexes first (ACCESS EXCLUSIVE), so reads of the table wait too until the rebuild ends. The
  files say the indexes start empty (no `question.*` event exists yet), but a partial index still has to scan
  the table. Appends block for as long as that scan takes: seconds on a small install, longer on a large event
  log. Not measured on a production-size table. Run the migration at a quiet time, with tasks stopped.
  `0235`, `0238`, `0239_agent_worker_question_source_owner`, `0240` and
  `0241_runtime_appends_question_expired` also `DROP POLICY` / `CREATE POLICY` on `event_log.event`
  (ACCESS EXCLUSIVE, short). Each file sets `lock_timeout = 5s` except `0239_routine_paused_by` and
  `0242_question_open_count`. If a file with the setting cannot get its lock it rolls back and the next
  `migrate` run retries it: a `lock timeout` error in the `migrate` log means "run it again", not "broken".
  `0239_routine_paused_by` has no timeout, so its `ALTER TABLE` on `scheduling.routine` waits for its lock as
  long as it takes. `0242` only creates two functions (catalog locks only).
- `0239_routine_paused_by` adds `scheduling.routine.paused_by` and marks every routine that is switched off
  today as **paused by the user**. After the upgrade an unattended (routine-triggered) run can no longer
  resume such a routine; only a person or an attended run can (#979, Refs #544). `0243` (#1005) makes the
  plan follow-up routine stay off when the user paused it.
- `0234` and `0236` replace `event_log.thread_event_ids`. `0238`, `0239_agent_worker_question_source_owner`,
  `0240` and `0241_runtime_appends_question_expired` replace event-log policies for `agent_worker_writer` and
  `runtime_service` (one new event type or one new pin each). `0243` replaces
  `scheduling.plan_follow_up_ensure`. Each keeps owners and grants.
- `0241_ask_user_tool` seeds the `ask_user` tool (#996) and widens the first-party tool lists in a few
  policies and in `registry.purge_agent`. No agent gets the tool: grant it per agent. It is blocked for
  unattended (routine) runs. `0242_question_open_count` (#996) adds two functions so an agent cannot have more
  than one open question per task.
  The new services need the new schema. Not tested: older services against it (see Rollback).

### EKS and GKE network policy (#962, #1001; Refs #961), staging first

`infra/tofu/providers/aws` now manages the `vpc-cni` addon with `enableNetworkPolicy = "true"`. Before this the
EKS VPC CNI ignored every `NetworkPolicy`, so the chart's Keycloak and Temporal policies were inert. After
`tofu apply` **every `NetworkPolicy` in the cluster starts being enforced**, not only the chart's two.

- **Do it on staging first** and run the checks in `infra/tofu/providers/aws/README.md`: `aws-node` pods 2/2
  Running; `kubectl get policyendpoints -A` lists `keycloak`, `temporal-frontend`, `temporal-internal`;
  Keycloak and the Temporal pods stay Ready for more than 10 minutes; a pod outside the allow-list times out on
  `keycloak-http:80` and `temporal-frontend:7233` while login and an agent-worker workflow still work.
- The first apply adopts the self-managed `aws-node` DaemonSet and restarts it. It overwrites hand-set
  settings on it (prefix delegation, custom networking, warm IP targets): put them into the addon
  configuration. Needs VPC CNI addon 1.14+, Kubernetes 1.25+, node kernel 5.10+.
- **Risk:** the network policy agent has dropped kubelet probes before (aws/amazon-vpc-cni-k8s#2571,
  aws/aws-network-policy-agent#139). If it happens here Keycloak crash-loops (login outage) and Temporal
  restarts (workflow outage). Not verified for the addon version EKS picks for 1.35.
- **Metrics scrapers:** Keycloak port 9000 and the Temporal metrics ports are denied to any scraper until you add
  it to `extraIngress` / `extraInternalIngress`. Do this before the apply where a scraper runs.
- **Rollback:** removing the addon block does not turn enforcement off. Set `enableNetworkPolicy = "false"` in the
  addon configuration, or set `networkPolicy.keycloak.enabled` and `networkPolicy.temporalFrontend.enabled` to
  `false` in the chart values.
- **GKE (#1001):** `infra/tofu/providers/gcp` now sets `network_policy { enabled = true, provider = "CALICO" }`
  and the `network_policy_config` addon, so NetworkPolicies are enforced there too. On an existing cluster GKE
  recreates the nodes once (a rolling node restart): plan a window and check staging first. Not verified: no
  `tofu plan` or `apply`, and no live check that a pod outside the allow-list is blocked.
- Compose, kind and k3s: nothing changes in this range (#1001 only pins the setting in the Hetzner README).

### Order of steps

1. Stop or drain running tasks (check 1). Back up Postgres and the Temporal database (check 2).
2. Compose: set the three Vault tokens in `.env` (check 3). Helm: decide on `vaultPolicies.enabled` (check 4).
3. EKS or GKE: `tofu apply` for the network policy on staging, run its checks, then prod (that section).
4. Deploy `87c169fc`: `helm upgrade ...` with your overlays, or
   `docker compose --env-file .env --env-file deploy/compose/production.env up -d --build`. Migrations run first.
5. Check that `migrate` ended with exit 0 and applied the 13 files (or says "applied 0" on a re-run).
6. Run the smoke checklist, then start tasks again.

### Rollback

- Not covered by a tested procedure in the repo.
- Migrations are additive and have no down step. Older services were not tested against the new schema
  here; the changes only add columns, indexes, types and policies, so they should run, but without the
  question features. Do not drop the new columns, indexes or policies by hand to roll back.
- The new policies on `event_log.event` allow the new event types for the new services only, so rolling the services
  back needs no schema change.
- `0239_routine_paused_by` marks routines that were off as paused by the user. A rollback does not undo that.
- Keep `TEMPORAL_PAYLOAD_KEY` and drain tasks before a rollback (previous entry).
- Compose Vault tokens: a rollback to an image from before #970 reads only `VAULT_DEV_ROOT_TOKEN`; this works only
  while `VAULT_REVOKE_SHARED_TOKEN` was never set to `1`. After a revoke, delete the marker and run `vault-init` again
  (commands in [the Compose entry](#compose-per-service-vault-tokens-970-and-retiring-the-shared-token-819)).
- Network policy: see its rollback above. `tofu` alone does not revert enforcement.

### Post-deploy smoke checklist

- [ ] `migrate` exited 0 and `agent-runtime`, `agent-worker`, `task-scheduler` are up with 0 restarts and no
      `TEMPORAL_PAYLOAD_KEY` error.
- [ ] Compose: `model-gateway`, `oauth-broker` and `egress-proxy` are up; save an LLM key; make one
      credentialed egress request (each uses its own token).
- [ ] Helm with `vaultPolicies.enabled=true`: `kubectl get configmap <release>-vault-policies` has three
      `magnet-*.hcl` keys, and each service's token carries only its own policy.
- [ ] A task starts and runs to completion; the UI loads; an existing option question card (if one exists) still
      renders and answering it returns 404 once it has expired.
- [ ] A routine the user paused earlier is not resumed by an unattended run; a user can switch it on.
- [ ] EKS or GKE: the staging checklist above passed before prod.

Not verified for this entry: nothing here was run against a real cluster, Compose host or large database.
Lock times, replay of old workflow histories, and the EKS probe behaviour are reasoned from the files
and the migrations' own comments, not measured.

## Compose: per-service Vault tokens (#970) and retiring the shared token (#819)

**Who:** Compose installs (`docker compose`, `pnpm infra:up`, `pnpm dev:all`). Helm does not need the three
variables: it already reads one Vault token per service from `magnet/<svc>/vault`. Retiring an old shared Vault
token on Helm is a separate, manual step: see [the Helm entry](#helm-retiring-a-shared-vault-token-819).

**Breaking since #970:** `vault-init` and the three Vault clients require `VAULT_MODEL_GATEWAY_TOKEN`,
`VAULT_OAUTH_BROKER_TOKEN` and `VAULT_EGRESS_PROXY_TOKEN`. With an older `.env`, `docker compose up` stops with
`set in .env` before anything changes.

**New, opt-in:** `VAULT_REVOKE_SHARED_TOKEN`. Empty (the default) keeps the deprecated shared
`VAULT_DEV_ROOT_TOKEN` token, exactly as #970 left it. That token has the `magnet-services` policy: read, write and
delete on every user's secrets. No service in this repo uses it, but it stays valid until you retire it.

### Order of steps (Compose)

1. **Set the three per-service tokens first.** In the host `.env`, give `VAULT_MODEL_GATEWAY_TOKEN`,
   `VAULT_OAUTH_BROKER_TOKEN` and `VAULT_EGRESS_PROXY_TOKEN` three new random values (for example
   `openssl rand -hex 32` each), all different from each other and from `VAULT_DEV_ROOT_TOKEN`. Keep
   `VAULT_DEV_ROOT_TOKEN` as it is.
2. Run `docker compose up -d` with current images (or `pnpm infra:up`). `vault-init` creates the three tokens.
   Check that model-gateway, oauth-broker and egress-proxy run and use Vault (save an LLM key; make one credentialed
   egress request).
3. Make sure nothing else still uses `VAULT_DEV_ROOT_TOKEN`: an older service image, a script, a host process started
   by hand with `VAULT_TOKEN` set to it. A top-level `VAULT_TOKEN` in `.env` is only for such hand-started
   processes: set it to that service's own token.
4. **Then retire the shared token:** set `VAULT_REVOKE_SHARED_TOKEN=1` and run `docker compose up -d vault-init`
   (or a full `up`). `vault-init` makes sure the three tokens exist, then revokes the shared one and writes the
   marker `shared-token-revoked` on the `vault-init-data` volume. After that it never creates the shared token
   again, even if you unset the variable. `VAULT_DEV_ROOT_TOKEN` must stay set (any value) until the release that
   removes it.

**If something breaks after step 4:** whatever still used the old token gets 403 from Vault. Point it at its own
token. To bring the shared token back (not recommended), delete the marker from the `vault-init-data` volume and
run `up` with `VAULT_REVOKE_SHARED_TOKEN` empty. `docker compose down -v` also resets it, together with every
stored secret. The concrete steps (use the same `--env-file` and `-f` flags as your deploy; the first command needs
only Docker and the `.env`, and `--no-deps` keeps Vault from being started for it):

```sh
# 1. Delete the marker. vault-init runs as root and mounts the volume at /vault/init.
docker compose run --rm --no-deps --entrypoint rm vault-init -f /vault/init/shared-token-revoked
# 2. Check it is gone (prints nothing when it is).
docker compose run --rm --no-deps --entrypoint ls vault-init /vault/init | grep shared-token-revoked
# 3. VAULT_REVOKE_SHARED_TOKEN must be empty or unset in .env (1 revokes it again), then:
docker compose up -d vault-init
```

   `vault-init` then creates the shared token again with the id `VAULT_DEV_ROOT_TOKEN` and the `magnet-services`
   policy, so `VAULT_DEV_ROOT_TOKEN` must still be set in `.env`. Not tried on a real Docker host: the commands are
   reasoned from `docker-compose.yml` and `infra/vault/init.sh`. Without Compose the same file can be removed with
   `docker run --rm -v <project>_vault-init-data:/vault/init alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf rm -f /vault/init/shared-token-revoked`
   (`<project>` is `COMPOSE_PROJECT_NAME`, by default the lower-cased directory name of the checkout).

**dev:all smoke (CI):** the generated throw-away `.env` sets `VAULT_REVOKE_SHARED_TOKEN=1` and no longer maps
`VAULT_TOKEN` to the shared token.

## Helm: retiring a shared Vault token (#819)

**Who:** Helm installs where `magnet/model-gateway/vault`, `magnet/oauth-broker/vault` and
`magnet/egress-proxy/vault` hold a token you issued before the per-service policies (#993), above all one broad
token pasted into all three entries. The chart creates and revokes no Vault token, so before this change nothing
in the repo ever revoked such a token. If you issued the three tokens with their own policies, only the rotation
case below applies.

**New, opt-in, nothing changes until you run it:** `infra/vault/helm-issue-tokens.sh`, with two modes. It is not
part of `helm install` or `helm upgrade`; the chart renders and behaves as before.

1. `infra/vault/helm-issue-tokens.sh issue` writes the three policies, creates three new tokens (one per service,
   only its own policy) and stores them in the three entries. It revokes nothing.
2. Let External Secrets sync, restart the three services, check that they work.
3. `infra/vault/helm-issue-tokens.sh revoke-previous` revokes the earlier tokens by accessor. It keeps the three
   current tokens and the operator token, takes the other accessors from the older KV versions, the ledger and
   `VAULT_OLD_SHARED_TOKEN`, and revokes one only if it is an orphan with exactly the policies `default` and
   `magnet-<svc>` and the display name `token-magnet-<svc>` (a revoke by accessor also revokes child tokens; such a
   token has none). Any other token is reported with its accessor and left alone. An accessor Vault calls invalid
   is already gone. A lookup or revoke that fails for another reason (a 403, a network error) leaves the token
   where it is and the run exits 1: fix the cause and run it again. Export `VAULT_OLD_SHARED_TOKEN` as well (read it
   with `read -r -s`, never in the command line) when the old shared token was never stored in those entries.

**Operator token capabilities (changed):** `update` **and `sudo`** on `auth/token/create` (`issue` runs
`vault token create -orphan`, and Vault refuses an orphan token without `sudo`; without it `issue` fails with 403,
#1126), `update` on `auth/token/lookup-accessor` and `auth/token/revoke-accessor`
(no `sudo`), and `create`, `read`, `update` on `<mount>/data/magnet-ops/vault-accessors/*` with `read` on its
`metadata`. `revoke-orphan` with `sudo` is now needed only when a new token has no accessor to revoke it by.
**New data:** `issue` writes the key `accessor` next to `token` in `magnet/<svc>/vault` (External Secrets maps
only `token`) and keeps a ledger at `magnet-ops/vault-accessors/<svc>`, outside what External Secrets can read.
Tokens issued before this change have no accessor in the entry; `revoke-previous` looks them up once.
The manual revoke command for an accessor you found yourself is `vault token revoke -accessor <accessor>` (the Vault
CLI rejects `-mode=orphan` with `-accessor`; it revokes the token's whole tree, safe for the orphan tokens `issue`
creates). Not run against a real Vault yet (#819 close-out check 4).

**If something breaks after step 3:** a service still running with the old token gets 403 from Vault. Restart it
so it reads the new token. A revoked token cannot be restored; run `issue` again for a fresh one.

Details, the variables and how to find an old token you cannot name are in the
[Helm README](../deploy/helm/magnet/README.md#per-service-vault-tokens-819).

## Upgrade from 5976c877 (#939) to 0a9c2169 (#956): Temporal payload key, Keycloak master realm, Helm checks

Covers the 11 commits `5976c877..0a9c2169` (PRs #940, #941, #944, #945, #947, #949, #950, #951, #953, #954, #956).
There are no database migrations in this range. #941, #949, #950, #953, #954 and #956 need no operator action
(docs, the question card in the chat UI, tests, CI).

**Breaking:** `agent-runtime`, `agent-worker` and `task-scheduler` need `TEMPORAL_PAYLOAD_KEY` (#947). With
`NODE_ENV=production` (Helm overlays, Compose production mode) they refuse to start without it, and every
environment refuses a malformed one. A pod or container that runs without it fails closed, never plaintext.

### Before you start

1. **Generate the key once**: `k1:$(openssl rand -base64 32)`. Format `<keyId>:<base64 of 32 bytes>`; the id is 1-64
   characters of `A-Z a-z 0-9 . _ -`. One value is shared by the three services. Do not print it into logs or tickets.
2. **Back it up with the Temporal database backup, and keep it permanently.** Without it encrypted history and
   in-flight workflows cannot be read. This version holds one key: do not replace it while workflows are running
   (rotation is a follow-up; it exists in later versions, see the top entry of this file, #946).
3. **Stop running tasks.** A new pod writes ciphertext that a pod without the codec cannot read, so during a rolling
   update workflows and activities fail until all three services run the new version. Drain first: no running tasks.
4. **Helm only, before `helm upgrade`:**
   - Write the key to Vault path `magnet/temporal/payload-codec`, key `key` (mount `secret`, as `deploy/ci/seed-vault.sh`
     does). The ExternalSecret does not sync without it and the pods do not start.
   - Render first: `helm template` with your overlays now fails on (a) a `from` list item with none of `podSelector`,
     `namespaceSelector`, `ipBlock` (for example `from: [{}]`) in `extraIngress` / `extraInternalIngress` (#944);
     (b) `OIDC_ISSUER`, `OIDC_DISCOVERY_URL` or `OIDC_JWKS_URL` under `secretEnv` with `NODE_ENV=production`, unless
     `OIDC_ALLOW_INSECURE_HTTP: "1"` is set (#944 / #918; move the URL to `env`). `podSelector: {}` and
     `namespaceSelector: {}` stay valid.
   - Keycloak: make sure the `magnet-keycloak-admin` Secret holds the **current** admin credential (see lockout below).
5. **Compose only:** set `TEMPORAL_PAYLOAD_KEY=<key>` in the host `.env`. Production mode passes
   `${TEMPORAL_PAYLOAD_KEY:-}`, so an empty value stops the three services.

### Order of steps

1. Back up Postgres and the Temporal database. Record the running commit/image tags (rollback).
2. Stop or drain running tasks (check 3 above).
3. Create the key (Vault, or host `.env` for Compose). Fix any Helm values from check 4.
4. Deploy 0a9c2169: `helm upgrade ... ` with your usual overlays, or
   `docker compose --env-file .env --env-file deploy/compose/production.env up -d --build`.
5. Helm: the `keycloak-realm-security` post-upgrade Job now hardens the `master` realm too (#940), see below.
   Compose: the `keycloak-realm-security` service does the same.
6. Run the smoke checklist.

### Keycloak master realm (#940)

The realm-security hook now applies lockout (5 failures, temporary, up to 15 minutes, never permanent) and the password
policy (`length(12) and notUsername and notEmail`) to `master` as well as `magnet`. It reads both realms before changing
either: a stricter or unreadable realm (exit 3 / 4) changes neither and fails the Job (and so the upgrade).

- The password policy only applies to passwords set later; an existing short admin password stays valid until changed.
- **Lockout caveat:** the Job retries exit 1 (not ready, wrong credential) for about 10 minutes (Compose: 5). With a
  stale `magnet-keycloak-admin` Secret the retries are failed master logins, which lock the admin out for up to 15
  minutes, and a later upgrade keeps it locked. Fix the Secret first. A lock can outlast the retry window, so with a
  correct Secret the Job can still fail: wait for the lock to end (or clear it in the admin console: Users, the admin
  user) and re-run `helm upgrade` (Compose: `up` again). The Job cannot yet tell a lockout from "not ready" (open on #933).
- Exit 3: re-run by hand with `--force` or `KC_ALLOW_WEAKER=1` only if weakening is intended. Failed Job logs:
  `kubectl logs job/<release>-keycloak-realm-security -n <namespace>`.

### Behaviour changes users will notice

- **Step-up (#945):** turning on the agent override, an all-agent allowlist entry, an allowed bundle (or adding a host to
  an allowed bundle), and the computer root needs a fresh WebAuthn step-up (`acr=stepup`, `auth_time` at most 300 s old).
  Turning off, one-agent allowlist entries and size/placement edits stay free. Existing overrides, allowlist rows, bundles
  and `root_enabled=true` are not revoked. Deploy web-app together with platform-api and policy-guard: the web-app handles
  the 403 `step_up_required`.
- **Routines (#951):** an unattended (routine-triggered) run may now `resume` a routine. An unattended `create` is
  not refused any more but asks a human (approval card, 24 h approval TTL; the task waits and fails if nobody answers;
  a proactive task is blocked, never asked); the approval cannot become a standing rule. Routine `delete` is still refused
  unattended. Attended create is unchanged.

### Rollback

- Not covered by a tested procedure in the repo; the points below follow from the codec docs.
- Keep `TEMPORAL_PAYLOAD_KEY` (Vault path / host `.env`; stored apart from the Temporal backup) even when rolling back: history written after the upgrade is
  ciphertext. Services from before #947 cannot read it, so a rollback to 5976c877 is only clean if nothing ran, or
  nothing that must still be read ran, after the upgrade (or if you restore the pre-upgrade Temporal database backup,
  losing what came after). Plaintext written before the upgrade stays readable by the new version.
- Drain tasks before rolling back too. `helm rollback` / redeploying the old tag does not undo the master-realm lockout and
  password policy (they are realm settings): they stay on unless you change them in Keycloak.
- The step-up and routine changes need no data rollback (no migration, nothing revoked).

### Post-deploy smoke checklist

- [ ] `agent-runtime`, `agent-worker`, `task-scheduler` are up with 0 restarts; logs show no `TEMPORAL_PAYLOAD_KEY` error
      (and the log/env never shows the value).
- [ ] `platform-api`, `event-ingestion`, `policy-guard` are up (no https-required OIDC error).
- [ ] Start a task: it runs to completion. In the Temporal UI or database the new workflow's payloads show
      `binary/encrypted`, not task text.
- [ ] `GET /admin/realms/master` and `GET /admin/realms/magnet` show `bruteForceProtected: true`; the
      `keycloak-realm-security` Job/service completed; the admin login still works.
- [ ] Turning on the agent override / computer root asks for WebAuthn; turning them off does not.
- [ ] A routine-triggered run can resume a routine; an unattended create shows an approval card.
- [ ] The web UI loads and a question card (#949/#956) renders in chat.

## OIDC discovery and keys must be https in production (#905, PR #915, commit 5750e30c)

**Breaking for Compose production installs and for Helm installs with `NODE_ENV=production`.**

With `NODE_ENV=production`, `platform-api`, `event-ingestion` and `policy-guard` now refuse to start when
`OIDC_ISSUER`, `OIDC_DISCOVERY_URL` or `OIDC_JWKS_URL` is not `https://`. They fetch discovery and signing
keys from these URLs, and a plain-HTTP response can be spoofed from inside the network.

### Compose (`--env-file deploy/compose/production.env`)

The Compose defaults are plain HTTP (`http://localhost:8080/realms/magnet`, `http://keycloak:8080/...`), so an
existing production-mode install **fails to start those three services after upgrading** until you do one of:

1. Recommended: put a TLS proxy in front of Keycloak and set https URLs in the host `.env`:

   ```
   KC_HOSTNAME=https://sso.example.com
   OIDC_ISSUER=https://sso.example.com/realms/magnet
   OIDC_DISCOVERY_URL=https://sso.example.com/realms/magnet
   OIDC_JWKS_URL=https://sso.example.com/realms/magnet/protocol/openid-connect/certs
   ```

2. Accept plaintext on this host on purpose: set `OIDC_ALLOW_INSECURE_HTTP=1` in the host `.env`. Only the exact
   value `1` counts. Do not use this for internet-facing hosts.

Check after `docker compose ... up -d`: `docker compose logs platform-api event-ingestion policy-guard` shows no
https-required startup error and the services stay up.

### Helm

- Overlays that set `NODE_ENV=production` (`values-saas.yaml`, `values-selfhost.yaml`) now fail `helm template` /
  `helm upgrade` with a message naming the service and the rendered URL when the issuer is not https.
- The issuer is `keycloak.externalUrl` + `/realms/magnet`, else `<scheme>://<ingress.host>/auth/realms/magnet`
  (https needs `ingress.tls.enabled=true`), else the in-cluster `http://keycloak-http/...`, which is refused.
  A self-host install without an ingress host must set `keycloak.externalUrl` to an https URL, for example
  `--set keycloak.externalUrl=https://sso.example.com/auth`.
- To accept plaintext on purpose, set `services.<name>.env.OIDC_ALLOW_INSECURE_HTTP: "1"` on each of the three
  services.
- Default values and the kind CI values do not set `NODE_ENV=production` and are unchanged.

### Not covered by this change

- Keycloak itself still serves plain HTTP inside the cluster/Compose network, the realm-security hook Job still
  uses `http://keycloak-http/auth`, and the chart ships no default-deny NetworkPolicy in front of Keycloak.
- The Helm render-time check does not see an `OIDC_ISSUER` supplied through `secretEnv`; the service still
  refuses it at startup.

Details: [Helm README](../deploy/helm/magnet/README.md#oidc-issuer-must-be-https-in-production-905),
`deploy/compose/production.env`, `.env.example`.
