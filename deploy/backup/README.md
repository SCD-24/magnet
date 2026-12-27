# Encrypted backup and restore (Compose install)

`backup.sh` writes one age-encrypted file with everything in the state table of #1020: the seven named volumes
(`postgres18-data`, `minio-data`, `vault-data`, `vault-init-data`, `spire-server-data`, `spire-agent-data`,
`computer-runtime-state`; the last two are optional with `--light`, see below; `computer-runtime-cold-tier` is left out on purpose, see "What the backup does not hold"), the proxy's `proxy-data` volume when it exists (the ACME account
and issued certificates; without it a restore asks Let's Encrypt for new ones, which is rate-limited), `.env`, the TLS directory (`MAGNET_TLS_DIR`) and, unless
`--skip-vm-image` is given, `.agent-vm-image`.

## Why it is always encrypted

(What the unseal key is and where it lives: `deploy/proxy/README.md`, "The Vault unseal key".)

One backup holds the Vault unseal key next to `vault-data`, every password in `.env`, the only copy of
`TEMPORAL_PAYLOAD_KEY`, and the CA and policy-guard signing keys. Whoever reads one plaintext backup can decrypt
every user's provider API keys, forge mTLS certificates and policy-guard signatures, and read Temporal history.
File mode 600 does not help once the backup leaves the server, and leaving the server is its purpose.

So:

- The script needs an age **public** key and refuses to run without one. There is no option to skip encryption.
- The tar stream goes from the container straight into `age`. No plaintext tarball or temporary file is written.
  The output is created as `*.partial` (mode 600, inside a mode 700 directory) and renamed when `age` has finished.
- A private key given as the recipient is rejected, so the backup is never encrypted to a key stored on this server.
- The recipient must be a **post-quantum** age key (`age1pq1...` or `age1tagpq1...`). A classical `age1...` key, an
  `ssh-ed25519` key and an `ssh-rsa` key are refused unless you pass `--allow-legacy-recipient` (see below). A backup
  is kept for years and holds every secret of the install, so a copy taken today could be read later by a quantum
  computer if it was encrypted to a classical key.

## Back up

You need **age 1.3.0 or newer** on the server (to encrypt) and on the machine that makes the key. Debian trixie ships 1.2.1,
which cannot make or use a post-quantum key (check the version your distribution ships), so `apt install age` may not be
enough: download a release from https://github.com/FiloSottile/age/releases (or use your distribution's
newer package if it has one) and check `age --version`. `backup.sh` stops before it touches anything if `age` is older than 1.3.0.

Create a key pair **on your own machine, not on the server**, and keep the private key somewhere else
(password manager, offline medium):

```sh
age-keygen -pq -o magnet-backup-key.txt  # prints the public key (age1pq1...); keep the file off the server
```

`-pq` makes a post-quantum key (ML-KEM-768 plus X25519) in age 1.3.x; age 1.4.0 and newer make one without the flag. The
public key is long (about 2 KB). A backup can have more than one recipient, but age does not allow a post-quantum and
a classical recipient in the same file, so every recipient must be post-quantum. Restore needs the private key and an
age 1.3.0 or newer (`restore.sh --identity magnet-backup-key.txt ...`).

On the server:

```sh
deploy/backup/backup.sh --recipient age1pq1... --out /var/backups/magnet
```

**An old key.** `--allow-legacy-recipient` makes `backup.sh` accept a classical `age1...`, `ssh-ed25519` or `ssh-rsa`
recipient again, and an `age` older than 1.3.0. It prints a warning and the backup is **not** protected against a future
quantum computer. It is a flag and not an environment variable on purpose, so it cannot stay on unseen. Use it
only until you have a post-quantum key. `deploy/update.sh` takes the same flag and hands it to `backup.sh`.

The script stops the stack for a consistent copy, starts it again (also when the copy fails), and prints the path of
the file. Record the printed sha256 somewhere that is not this server (restore needs it). Copy the file off the server. The directory is not rotated unless you pass `--keep N` or `--max-age-days D` (see "Rotation" and "Retention: 30 days" below); without them, delete old backups yourself. Each one is a copy
of everything above, so treat each as sensitive even though it is encrypted. `--recipient-file` takes a file of
public keys, so more than one person or key can open a backup; every line must be a post-quantum key (one classical
line stops the backup, unless `--allow-legacy-recipient` is given). `--keep-running` skips the stop and may produce an
inconsistent copy; use it only on a stack that is already stopped.

**The light stack (#1017).** The override `deploy/compose/light.yml` has no `minio`, `computer-runtime` or
`computer-cold-tier-init`, so their volumes (`minio-data`, `computer-runtime-state`, `computer-runtime-cold-tier`) do
not exist (the cold-tier volume is never backed up in any case). Add `--light` and `export COMPOSE_FILE=docker-compose.yml:deploy/compose/light.yml` (the stop and start then use
the same files as your `up`):

```sh
export COMPOSE_FILE=docker-compose.yml:deploy/compose/light.yml
deploy/backup/backup.sh --light --recipient age1pq1... --out /var/backups/magnet
```

With `--light`, each of the two volumes (`minio-data`, `computer-runtime-state`) is saved if it exists and skipped with a printed line if not. The five core
volumes are never optional. Without `--light` a missing volume still stops the backup before anything is stopped, and
the message names the option. `restore.sh` needs no option: it creates a volume only when the archive holds it, so a
light backup restores into a light stack. Restoring a full backup into a light stack leaves `minio-data` and the
computer volumes as unused volumes; delete them yourself if you do not want the data. Restoring a light backup onto a
host that still has those three volumes from a full stack stops, like any non-empty volume, until you add `--force`,
which then empties them, so the restored database is not paired with an old object store.

**Rotation (`--keep N`, #1020).** `backup.sh --keep 7 ...` deletes older backups in `--out` after the new one is complete
(moved into place, non-empty, `.sha256` written); a failed backup deletes nothing. `N` is at least 2. Only files named
exactly `magnet-backup-YYYYMMDDTHHMMSSZ.tar.age` (regular files, no links followed, no subdirectories) and their
`.sha256` are deleted, oldest by the time in the name first. Never deleted: the backup just made, the pre-update backup
that `update.sh --rollback` would restore (the last `pre-update` line of `OUT/update.log`), and anything that would leave
fewer than `N` (`--max-age-days` deletes by age, see below). A `pre-update` line that names no backup file, or an `update.log` that exists but cannot be read
(for example root-owned after `sudo update.sh`), stops the rotation (exit 1, the new backup is kept, nothing is deleted).
`.partial` files of earlier runs and `.magnet-restore.*` directories older than a day are removed too. **Deleting is not
scrubbing** (see Uninstall), and every backup holds every secret: expiring the copies you moved off this server is your
job, `--keep` does not reach them.

**One backup per `--out` at a time (#1108).** `backup.sh` takes a non-blocking `flock` on the `--out` directory before it stops the stack and holds it to the end, rotation included. A second `backup.sh` on the same `--out` (for example a cron job that overlaps a manual run) stops with `another backup.sh is running in DIR` and changes nothing, so rotation cannot delete the `.partial` of the run still writing. The kernel drops the lock when the process dies; no lock file is left in `--out`. Without `flock(1)` (util-linux) the script warns and runs unlocked. `update.sh` keeps its own `.update.lock` and is not affected. Not checked on NFS or other network file systems, where `flock` may not lock across hosts.

**Retention: 30 days (`--max-age-days D`, #178).** The retention rule for backups is **30 days**: run `backup.sh --max-age-days 30 ...`
(or `update.sh --max-age-days 30 ...`). After the new backup is complete, every backup in `--out` whose file-name timestamp
(UTC, not the file's mtime) is more than `D` days old is deleted with its `.sha256`. `D` is a whole number of at least 1;
without the option nothing expires by age. Differences from `--keep N`:

- The age rule is the limit. A backup older than `D` days is deleted even if `--keep` would leave fewer than `N`, and even
  if it is the pre-update backup that `update.sh --rollback` would restore. That rollback target is exempt only while it
  is younger than `D` days; after that a rollback needs a newer pre-update backup (the next `update.sh` makes one).
- Never deleted by age: the backup just made and the one before it (the newest 2), whatever their age, so a host clock that
  runs fast cannot leave you a single backup. A file named with a time more than a day ahead of this host's clock is not
  expired either: the run prints a warning and exits 1 so your cron alert fires; check the clock, then delete such a file
  yourself if it is stale. A `magnet-backup-*` file that does not match the exact name (a `.bak`, a `(1)` copy) is never
  deleted; the run warns about it, and it holds every secret like a real backup. Only the real files older than `D` days
  are deleted, and the run prints how many.
- Everything else about file names, links, `update.log` errors (nothing is
  deleted, exit 1) and leftover `.partial` files is as for `--keep`. With both options a backup goes when either says so.
- Expiry runs only when `backup.sh` succeeds. If the nightly job stops (server down, stack broken, disk full) nothing
  expires either, and the newest backup can be older than 30 days; watch the exit code or the newest file's date.
- It covers `--out` on this server only. Copies you moved off the server are yours to expire on the same schedule, and
  **deleting is not scrubbing** (see Uninstall). A backup made earlier keeps every account erased since; after a
  restore, re-apply the erasures completed after that backup's date (`docs/architecture/account-erasure.md`).

### Scheduled backup (Compose installs, #181)

Nothing schedules a backup for you: `install.sh` and `update.sh` never create a cron entry or a systemd timer, and `install.sh` only
prints the one-off first backup. A server with no scheduled job has no backups after that first one, and a backup that is not
scheduled is not a retention policy. Set one up once, after the first manual backup works. Decision (#181): **a daily backup with
`--max-age-days 30`**, run by the host's cron or a systemd timer (Compose only; Helm below).

**Cron.** A daily job (30 days of backups, one a day; run it as the user that owns the checkout and `--out`, outside the checkout, with `age`,
`docker` and `flock` on the cron `PATH`; the stack is stopped for the length of the copy, so pick a quiet hour):

Create the log file once, as root, before the first run. `/var/log` is usually writable only by root, and when the shell cannot open the
redirect target it skips `backup.sh` altogether: no backup, no expiry, and the error goes nowhere useful. Or log to a path that `magnet` owns.

```
install -o magnet -m 640 /dev/null /var/log/magnet-backup.log
```

```
# /etc/cron.d/magnet-backup  (minute hour day month weekday user command)
17 3 * * * magnet umask 077 && cd /opt/magnet && deploy/backup/backup.sh --out /var/backups/magnet --recipient-file /etc/magnet/backup-recipients.txt --max-age-days 30 >> /var/log/magnet-backup.log 2>&1
```

Retention does not shorten the exposure of the Vault unseal key: every backup holds it, and a 29-day-old leaked backup is as bad as a new one. Rotate the unseal key and root token separately.

**systemd timer** (the same job; `Persistent=true` runs a missed night at the next boot). Put both files in `/etc/systemd/system/`,
replace the user, paths and recipient file with yours, then `systemctl daemon-reload && systemctl enable --now magnet-backup.timer`:

```
# magnet-backup.service
[Unit]
Description=Magnet encrypted backup (30-day retention)
[Service]
Type=oneshot
User=magnet
WorkingDirectory=/opt/magnet
ExecStart=/opt/magnet/deploy/backup/backup.sh --out /var/backups/magnet --recipient-file /etc/magnet/backup-recipients.txt --max-age-days 30

# magnet-backup.timer
[Unit]
Description=Daily Magnet backup
[Timer]
OnCalendar=*-*-* 03:17:00
Persistent=true
[Install]
WantedBy=timers.target
```

The recipient file holds **public** post-quantum keys only (`backup.sh` refuses anything else); the private key stays off the server.
Check it: `systemctl list-timers magnet-backup.timer`, `journalctl -u magnet-backup.service`, or (cron) the log file. Run it once by
hand first (`systemctl start magnet-backup.service` or the cron command) and confirm that a file and its `.sha256` appear in `--out`.

What a schedule does not do: copy the file off the server (do that in a second step, for example `rsync` or `rclone` of new
files, record its sha256 off the server too, and expire those copies on the same 30 days yourself); tell you that it failed (read the exit status, the log, or
alert on "newest `magnet-backup-*.tar.age` older than 36 hours"); or test a restore (try one on a spare host from time to
time, see "Restore"). `backup.sh` stops the stack for the length of the copy, so every night has a short outage. A manual backup or an `update.sh` still
running in the same `--out` when the job starts makes the job stop with `another backup.sh is running` and change nothing.
`update.sh` takes the same option (`--max-age-days 30`), so the pre-update backup also expires old ones; use the same `--out`.

**Helm / Kubernetes installs.** The chart has no backup mechanism, and `backup.sh`/`restore.sh` do not work there (they read Docker
volumes). The state is outside what the chart deploys or in volumes the chart does not back up: the Postgres database (with
CloudNativePG or an external server), Vault (data and unseal keys), the object store for shared files (`SHARED_FILES_S3_*`) and the
agent computers' state. Back those up with the tools of your cluster (the database operator's or provider's backups, Vault
snapshots, bucket versioning or replication) and apply the same 30 days to them. Nothing in this repository does it, none of it is
tested here, and the "30 days" statement in `docs/architecture/account-erasure.md` holds only if you do.

## What the backup does not hold

**The cold tier (`computer-runtime-cold-tier`) is not backed up, on purpose (#11).** It holds the archives of
sleeping VMs. An archive made from a snapshot contains the guest's memory unencrypted: browser sessions and the
VM's 30-day key. A backup copy of it would outlive the erasure of that VM and sit in every older backup. `backup.sh`
prints a line when the volume exists and leaves it out. The cost is that a restore from backup brings back no
archived VM data. The database still lists those VMs, but an archived VM's data is gone with the volume. If you keep your own
copy of the cold-tier volume, it must be encrypted at rest and erasable per account. `restore.sh` still restores `computer-runtime-cold-tier` from a backup made before this change.
A restore of a newer backup onto a host that still has the volume stops, like any non-empty volume, until you add
`--force`, which empties it so old archives are not paired with the restored database.

**Before you use `--force` or `update.sh --rollback` on a host that has this volume**, look for archives:
`docker run --rm --network none -v VOLUME:/v:ro alpine:3.24 ls -A /v`, with VOLUME, the name of this install's
`computer-runtime-cold-tier` volume, copied from `docker volume ls`. The list must show the file `.magnet-cold-tier`. If
it does not, stop and check the name: Docker creates a new empty volume for a mistyped name, and that looks like a cold
tier without archives. The right volume is empty only if the stack has not started since the volume was created or since
a restore emptied it.

If `docker volume ls` shows more than one name that ends in `computer-runtime-cold-tier`, run the command for each of
them. The volume of every install has that file, so the file does not tell you which volume belongs to this install. The
restore empties the one named after the project (see "Limits").

Each directory is the archive of one computer, named by its VM id (`computer.vm` in the database has its `user_id`). If
every list shows the file and no directory, there is nothing to lose. A restore with `--force` and a rollback delete all
archives, also those older than the backup, and no backup holds them.
To save one, start the stack and have its user choose **Wake and watch** on the agent's Computer tab, which shows the
computer as asleep (older versions: **Watch live** and offline), or ask the agent to use its computer. That moves the
disk back to `computer-runtime-state`. Go on only when the disk is there. This command must print the path:
`docker run --rm --network none -v STATE:/s:ro alpine:3.24 ls /s/firecracker/VM_ID/root/workspace.ext4`, with VM_ID the
name of the directory and STATE the `computer-runtime-state` volume from `docker volume ls` with the same prefix as the
cold-tier volume that lists the directory. Another install's volume can hold an old disk with the same VM id. Do not go
by the directory: it can stay in the list after the disk is back, with or without its `manifest.json`.

- **The command prints the path, but the computer does not wake, now or after a later restore:** its user chooses
  **Restart computer** (**Restart to apply** for an agent's own computer), which keeps the disk.
- **The file is missing and `manifest.json` is there (`ls /v/VM_ID` in the first command):** the archive is the only copy
  of the disk. Wake the computer.
- **Both are missing:** a wake cannot bring the disk back. This is what is left when the deletion of a computer was
  interrupted. If nobody deleted that computer or its account, stop here and do not run the restore.

Then keep the stack stopped from the last look at the list until the restore, because a running stack can archive
another computer at any time:

1. Stop the stack: `docker compose stop`, with the `--env-file` and `-f` flags you start it with. With the same flags,
   `docker compose ps --status running -q` must print nothing; otherwise `backup.sh` starts the stack again after the copy.
2. List the archives again, in every cold-tier volume, and run the command for the disk for each one that you want to
   keep. If a disk is not in the `computer-runtime-state` volume with the same prefix, start the stack, wake that
   computer and go back to step 1. Ignore a name with `.tmp-` after the VM id: with the stack stopped, that is an
   unfinished copy from an interrupted archive. The disk is still in `computer-runtime-state`, and a wake does not
   remove the copy.
3. Make a new backup, which holds the disks. Leave out `--keep` and `--max-age-days`: they can delete the older backup
   you want to restore.
4. Copy the new backup and its `.sha256` file to a directory outside `--out` and outside the checkout, on a disk that is
   encrypted at rest. In `--out`, a later backup with `--keep` or `--max-age-days` can delete it.
5. Run the restore or the rollback.

The older backup does not hold those disks, so after step 5 the new backup is their only copy. Only a restore of the new
backup brings them back, and it replaces everything written since step 5. The 30-day limit (see "Retention") also applies
to the copy outside `--out`, and nothing deletes it for you: delete it at the latest 30 days after the date in its name.
A disk you have not brought back by then is lost. After a rollback, `restore.sh` refuses the new backup if the older
checkout lacks its newest migration: update again first, then restore it.

Before an update, wake the computers first, so that the pre-update backup holds their disks. A wake needs a running
stack: if the updated stack does not start, you cannot save the archived disks this way, and a rollback deletes them. To
keep them, get the updated stack running before you decide on a rollback.

**`computer-runtime-state` is backed up, and it can hold guest memory.** It holds the VMs' home disks, which is why
it stays in. It also holds the local snapshots of hibernated VMs (`mem` is the guest's RAM, unencrypted). So:

- Every backup is encrypted (that is the rule of this script), and the recipient key must stay off the server.
- The host disk that holds `computer-runtime-state` and the backup directory must be encrypted at rest.
- An erased account stays in older backups. Expire the copies you moved off this server (`--keep` and `--max-age-days`
  do not reach them), and treat each backup as holding every user's data until it is deleted.
- Account erasure does not delete a user's VM files yet. The computer-runtime RPC that does it
  (`EraseUserComputers`, #173) exists, but the erasure worker that must call it is not built (#171), so
  erasure does not reach the state volume either. Delete those files by hand (see
  `services/computer-runtime/README.md`, "Deployment limits").

This deployment is accepted for a single server only. No hosted, multi-tenant or cloud deployment may run until #11
ships with C11-2 and C11-3. Whether the host disk is really encrypted is something only you can check; nothing here
verifies it. See `services/computer-runtime/README.md`, "Deployment limits".

## Restore

On a clean host with the repository checked out, `age` and Docker installed, and the private key copied there for
the restore only. Pass the sha256 you recorded when the backup was made (see below):

```sh
deploy/backup/restore.sh --identity magnet-backup-key.txt --sha256 <hash> /path/to/magnet-backup-<stamp>.tar.age
deploy/install.sh --render-realm
docker compose --env-file .env --env-file deploy/compose/production.env \
  -f docker-compose.yml -f deploy/compose/proxy.yml up -d --build
```

Start the stack with the command above (the one `deploy/install.sh` uses), not with a bare `docker compose up -d`.
A bare `up` starts without `production.env` and without the proxy overlay: no TLS proxy, development settings, and none
of the guards below. `deploy/install.sh --render-realm` is needed because a backup does not hold `deploy/rendered/`
(the realm file the overlay mounts); it re-renders it from the `MAGNET_DOMAIN` of the restored `.env` and changes
nothing else. A Compose install that never used the bundled proxy starts with its own command instead.

**A backup made before the install script (#1042).** Its `.env` has no `MAGNET_REALM_DIR` line, and
`deploy/install.sh --render-realm` (which runs the same checks as `--verify`) stops with
`verify: .env MAGNET_REALM_DIR is '', expected './deploy/rendered/realm'`. That is safe: nothing was changed. Add the
line to the restored `.env` (it holds no secret and keeps mode 600), then run the step again:

```sh
echo 'MAGNET_REALM_DIR=./deploy/rendered/realm' >> .env
deploy/install.sh --render-realm
```

If other values are refused too (`KC_HOSTNAME`, `OIDC_ISSUER`, `WEB_ORIGIN` and so on), the install predates the
script: it is not an install the script can verify, and the message names each value it expects.

**`MAGNET_TLS_DIR`.** Compose reads it from `.env`, and so does `restore.sh`: the TLS files are restored into the
directory the restored `.env` names (default `infra/tls/dev`). Do not rely on an exported `MAGNET_TLS_DIR` for a
restore: if your shell exports a different directory than the restored `.env` names, `restore.sh` stops before it
changes anything. Unset the variable, or export the same value. The backup is not trusted to aim `--force` at
another directory: a `.env` value that is `/`, has a `..` component, or is not inside the checkout (symlinks resolved)
is refused, and so is a `.env` value that is `.git` or inside it, or that holds files git tracks (`--force` empties the directory). A `..` left after resolving (as in `/missing/..`) is refused for a shell value too. A directory outside the checkout is used only when you export the same value yourself. `restore.sh` prints
the resolved directory before it restores, and says when `--force` will empty it. `backup.sh` still takes it from the shell (or the
default), because the `.env` is not read there: export the value your `.env` has when you make a backup, or the wrong
directory is saved (or the script stops with "TLS directory not found").

**A `files/VERSION/` directory entry** in the archive (a hand-made backup) counts as a `files/VERSION`: it is read as the marker and refused as malformed, so it cannot be used to skip the version check.

**Sign-up after a restore.** Keycloak imports the realm file only once, so a restored Postgres volume keeps whatever
the backup had. A backup from before sign-up was closed (or from an install where someone opened it) would reopen
sign-up behind the proxy. The overlay's one-shot `signup-guard` asks the running Keycloak (the live `magnet` and `master`
realms, not the file) and the proxy does not start while `registrationAllowed` is true or cannot be read. If that
happens: `ssh -L 8080:127.0.0.1:8080 <server>`, open `http://localhost:8080`, realm `magnet`, Realm settings, Login, turn
User registration off, then run the start command again. `docker compose logs signup-guard` says which realm was open.
The same guard also compares the `magnet-web` client (Clients, `magnet-web`: Valid redirect URIs, Web origins, and the
"Valid post logout redirect URIs" setting) with `https://<MAGNET_DOMAIN>/callback`, `https://<MAGNET_DOMAIN>` and
`https://<MAGNET_DOMAIN>`; a backup from before the proxy install keeps the localhost values and holds the proxy back until
you fix them. Exit 1 after the retry window means Keycloak could not be reached or the admin credentials in `.env` are wrong.

Restore decrypts into pipes, so no plaintext copy of the archive is written. It copies the (still encrypted)
backup to a private temporary directory next to it first, so the file cannot change between the checks and the
restore; that needs room for one more copy of the file (`MAGNET_RESTORE_TMPDIR` moves it). It checks the sha256,
checks that the key opens the file, and checks every member of the archive before it changes anything. It refuses
to run while containers of the project are up, and refuses to write into volumes, `.env`, `.agent-vm-image` or the
TLS directory that already hold data unless `--force` is given (`--force` empties them first). Delete the private
key from the host after the restore.

If a `--force` restore fails half way (a truncated or corrupt file that passed the checks), the targets may be
partly restored or empty: run the restore again with a good copy of the backup.

### age gives confidentiality, not authenticity

Anyone who knows the public key can make a valid `*.tar.age`, and the public key is not secret (it sits on the
server). Someone who can write to the place where backups are stored, but cannot read them, could swap in a crafted
backup. So:

- **Record the sha256 of each backup somewhere that is not this server** (`backup.sh` prints it and writes
  `<file>.sha256` next to the backup), and pass it to `restore.sh` with `--sha256`. A `.sha256` file stored next to
  the backup only catches corruption, not a swap, because whoever swaps the backup can swap that file too
  (`--sha256-file` reads one). Restore refuses to run without a checksum; `--skip-checksum` is for a file you made
  and kept yourself. Signing the backup (for example `ssh-keygen -Y sign`) with a key kept off the server is stronger
  than a hash if you can do it.
- Restore accepts only the members `backup.sh` writes: regular files and directories under `volumes/<the eight
volumes or proxy-data>`, `files/tls`, `files/VERSION`, `files/repo/.env` and `files/repo/.agent-vm-image`. It refuses the whole archive, before
  anything is changed, if it holds anything else: another path (for example `docker-compose.yml` or a script in the
  checkout), a `..` or absolute path, a symbolic or hard link, a device. The container never gets the repository
  checkout: `.env` is streamed out of the archive and written by the script, and only the volumes, the TLS directory
  and `.agent-vm-image` are mounted. If one of these checks cannot run, restore stops with "failed to run" and no data is
  restored; it does not go on as if nothing was found.
- The helper image (`alpine:3.24`) is pinned by digest in both scripts, so a moved tag cannot change what runs as root
  on the volumes. Update the tag and digest together (`MAGNET_BACKUP_IMAGE` overrides it).

Restoring a backup you did not make is still dangerous: the volumes (Vault data, Postgres) and `.env` come from the
backup, so a crafted one can plant its own secrets and data. The checksum is what stops that.

### Erasures and restore (#179, D4)

A backup cannot be edited per account, so restoring an older backup brings back an account that was erased after it was
made. `restore.sh` does not let that reach users silently:

- The **erasure ledger** is a host file that is not in any backup: `/var/lib/magnet/erasure-ledger`
  (`MAGNET_ERASURE_LEDGER` overrides the path; mode 600, owned by root or the operator; `restore.sh` refuses a ledger that
  is group- or world-writable or owned by anyone else). One line per completed erasure:
  `YYYYMMDDTHHMMSSZ <sha256 of the erased subject, 64 lower-case hex> [request id]`. Blank lines and `#` comments are
  allowed. It holds hashes only (the `erased_identity` hash of the worker design), never a user id or an e-mail.
- `restore.sh` reads it **before it changes anything** and stops on a malformed line, a symlink, a directory or an
  unreadable file (a ledger it cannot read in full is not taken for an empty one). A restore with entries in the ledger
  writes `deploy/rendered/erasure-pending` (the same lines, mode 600) **before it changes any volume**, so a restore that
  fails half-way still holds the proxy back, and prints how many erasures are pending. The marker is removed only when a
  ledger was read and has no entries. With no ledger file, or an empty `MAGNET_ERASURE_LEDGER` (for example after
  `sudo` dropped the variable), an existing marker is **kept** with a warning: delete it yourself once the erasures are
  re-applied.
- The one-shot `erasure-guard` (`deploy/compose/proxy.yml`, `deploy/proxy/erasure-guard.sh`) exits 6 while that marker
  exists, so **the proxy does not start**. `deploy/update.sh` reports it like a closed-sign-up hold-back (exit 5,
  "PROXY HELD BACK"); `deploy/status.sh` lists it as a one-shot.
- **The guard holds back inbound traffic only.** No other service waits for it: every service except the proxy starts
  with the stack whether or not the marker exists, for example `task-scheduler`, `agent-runtime`, `agent-worker`,
  `channel-gateway`, `connector-runner`, `computer-runtime` and `oauth-broker`. The scheduler starts its cron, event and
  sweep loops on startup, so a restored routine of an erased user can fire; an agent can use that user's restored
  connector or channel credentials toward third parties; `computer-runtime` wakes hibernated VMs that have recorded
  programs; and `oauth-broker` refreshes restored OAuth tokens at the providers, until the accounts are erased again.
  So **re-erase before you start the stack**, in this order:
  1. `deploy/install.sh --render-realm` (a backup does not hold `deploy/rendered/`, and with the installer's flags
     `keycloak` waits for `proxy-guard`, which needs the rendered realm; without it `keycloak` does not come up).
  2. Start only the data stores (`postgres`, `vault`, `minio`, `keycloak`; for example
     `docker compose ... up -d postgres vault minio keycloak` with the installer's flags). Their start-up helpers
     (bind-guard, tls-init, vault-volume-init, proxy-guard) start with them and run no user workloads.
  3. Erase the listed accounts again with `deploy/backup/reapply-erasures.sh`, one store at a time, with the other
     services still stopped. The erasure worker lives in `agent-runtime` and `agent-worker`, which must stay stopped,
     so it cannot do this for you. Run each store as a dry run first, then with `--apply`, in this order: `--store uids`
     (needs only `postgres`; resolves the Magnet user ids every later store waits for), `--store postgres` (re-opens
     the erasure request, deletes no row), `--store vault`, `--store minio`, `--store computer`
     (`computer-runtime-state`, with `computer-runtime` stopped), `--store keycloak`. Every store notes
     `<hash> <store> <time>` in `deploy/rendered/erasure-reapplied` only after it read the store back and found nothing
     left (`postgres-reopened`, `vault`, `minio`, `computer-state`, `keycloak`; `--store uids` writes no note). No
     script removes the marker. The marker may be removed once `erasure-reapplied` holds, for every hash in
     `erasure-pending`, one line for each of those five stores, and no run ended with an error. A run that failed or
     stopped on "no readable owner" leaves its note out: fix that first. The Postgres line means "re-opened", not
     "rows deleted" (see "What this does not do yet").
     **Keycloak** has a script (first store of #179): `deploy/backup/reapply-erasures.sh --store keycloak` is a dry run
     (counts only); add `--apply` to delete. For each pending entry the subject is the Keycloak user id, so it lists
     the realm's user ids (inside the `keycloak` container, with that container's admin login, like
     `install.sh --create-user`), hashes each one (sha256 of the id text, lower-case hex, no newline) and deletes the
     users whose hash is in `deploy/rendered/erasure-pending`. It reads the realm back and fails unless none is left,
     then notes `<hash> keycloak <time>` in `deploy/rendered/erasure-reapplied`. It never deletes the marker and never
     takes an id from the marker or an argument. `restore.sh` removes the note (and `erasure-uids`) on every restore that reaches the marker step, whether or not the ledger has entries. Keycloak's own
     login and admin events (if an operator turned them on) are not touched.
     **The Magnet user id** (second store of #179, resolves only): Postgres rows, Vault keys, MinIO prefixes and VM
     directories are all keyed by the Magnet user id (`registry."user".id`), which a hash cannot give back. With only
     `postgres` running, `deploy/backup/reapply-erasures.sh --store uids` is a dry run (counts only); `--apply` writes
     `deploy/rendered/erasure-uids` (mode 600, not in any backup, replaced as a whole, removed by every later `restore.sh` that reaches the marker step):
     one `<hash> <user id>` line per restored user whose `oidc_subject` hashes (sha256 of the text, the same bytes as for
     Keycloak) to an entry of the marker. It reads in a read-only session with a constant query, **deletes nothing**,
     writes no progress note and prints counts only. An entry that matches no user is reported ("matched no user"): the
     account was created after the backup, or its row is gone, so there is nothing left to erase by id. An entry has no
     issuer, so a subject that exists under two issuers resolves to both users. `--apply` refuses (exit 1, nothing written) when
     the registry has no user with an OIDC subject at all (a wrong or half-done restore), and prints a warning when fewer
     entries resolve than the marker has (an erased user who never signed in to Magnet has no row). Delete `erasure-uids` together with the
     marker. The computer state volume has a script (`--store computer`, below).
     **Postgres** (third store of #179, **re-opens, deletes no row**): with only `postgres` running and `erasure-uids` written,
     `deploy/backup/reapply-erasures.sh --store postgres` is a dry run (counts only, read-only session); `--apply` makes
     every listed user's erasure request `running` with its grace period over, in one transaction as the container's
     Postgres superuser, then reads it back in a second read-only session and notes `<hash> postgres-reopened <time>` in
     `erasure-reapplied`. A user with no open request gets a new `running` request; a `pending` one is moved to `running`
     (if one is still inside its grace period the whole transaction fails and nothing is committed: a clock or ledger
     problem for a person to look at); a `running` one is left alone, so a second run changes nothing; a user with no
     `registry."user"` row is counted and skipped. The ids reach psql as data on stdin; the SQL is constant. The account is
     then `erasure_pending` (no sign-in or API call; the scheduler skips its routines; policy-guard refuses every tool
     action; `computer.erasure_running` is true, so computer-runtime creates no VM for it). **Not stopped:** a wake or
     task seed in agent-runtime still creates a task and starts a model run for that account, and whether the model's
     final text reply is still delivered to chat or a room is not verified. Only the tool actions are refused. **It deletes no row from any table**: the erasure worker removes the rows once
     its row stages exist (#1430, slice 3), so until then those rows remain in the restored database, blocked.
     Before any database call it re-checks `erasure-uids` like the marker (regular file, not a link, owned by root or you, no
     group/other write), requires every line to be `<hash> <user id>` with the hash in the marker, and refuses (exit 1) a hash
     that maps to more than one user id (one of them may be another person's account: resolve it by hand, then remove the
     extra lines; there is no override flag) and a user id on more than one line. It prints counts only and never removes the
     marker. Decided (plan-mag, on the owner's delegation): "re-opened and blocked, rows deleted later by the worker"
     is accepted for this step, on three conditions, each covered by a test: the block and the re-queued erasure are
     written in the same transaction, before traffic is released; no login, API token or routine works for a blocked
     account, and every tool action of a wake or agent run is refused by policy-guard (the wake and the model run
     themselves are not stopped yet: #179 N-b); a failed worker run retries, and the block is lifted only when the deletion is done, never
     by a timeout. The rows are deleted later by the worker (#1430, slice 3).
     **Vault** (fourth store of #179, **deletes**): with only `vault` running (it must be unsealed; `vault-init-data` is
     restored with the backup) and `erasure-uids` written, `deploy/backup/reapply-erasures.sh --store vault` is a dry run
     (counts only); `--apply` deletes every key under `secret/users/<id>/` (all versions, metadata delete) for each listed
     user and reads the listing back: it fails unless nothing is left, and only then notes `<hash> vault <time>` in
     `erasure-reapplied`. It runs inside the `vault` container: a short-lived root token is made from the unseal key
     the way `infra/vault/init.sh` does, used only to create a 5-minute, non-renewable child token with the
     `magnet-services` policy, and revoked on every exit path; the child token does the listing and deleting. The user
     ids reach the container on stdin and are checked there (26 characters of the ULID alphabet); the whole subtree is
     walked, so a key family that is not in `docs/architecture/account-erasure.md` is deleted too. A key name that is
     not plain (`A-Za-z0-9._:-`) or a listing of more than 100,000 keys stops the run before any delete. It prints counts
     only, never an id, a hash, a key path or a token. A listing counts as empty only when Vault answers exit 2 with `{}` and nothing on stderr; any other failure (403, sealed, TLS, expired token) stops the run with nothing recorded, and the child token must hold `list` and `delete` on the user's subtree (`vault token capabilities -accessor`, read with the root token because the child has no default policy) before the first listing. If the run is killed with SIGKILL its root token is not revoked: list the token accessors and revoke any stray root token by hand. Not a substitute for the worker's `vault_verify` stage; it uses
     the Compose policy `magnet-services`, not `magnet-erasure-worker` (which nothing ships yet). Helm installs are not covered.
     **MinIO** (fourth store of #179, **deletes objects**): with only `minio` running and `erasure-uids` written,
     `deploy/backup/reapply-erasures.sh --store minio` is a dry run (counts only); `--apply` deletes every object under
     `<user id>/` and `shared/<user id>/` in the shared-files bucket for each user id in `erasure-uids`. The bucket is
     `SHARED_FILES_S3_BUCKET` from the environment, then from `.env`, then `magnet-shared`. `mc` runs inside the `minio`
     container with that container's root login (as `minio-init` does); the user ids reach it on stdin, are checked there
     as ULIDs, and no id, hash or password is on a command line or printed. It lists the prefixes again after the delete,
     fails unless they are empty, and only then notes `<hash> minio <time>` in `erasure-reapplied`. Before it lists anything it reads the bucket's versioning state and stops, with nothing deleted or recorded, unless the bucket was never
     versioned (a versioned bucket would keep every version behind a delete marker; delete those by hand with `--versions`). It touches no other
     prefix (`step-checkpoints/` belongs to no user) and no other bucket, never deletes the marker or `erasure-uids`, and a
     user id with no objects is clean. "MinIO is clean" covers only the two prefixes above: it does not cover legacy keys outside the user's
     own folder, or `step-checkpoints/` (tool results of running steps, which expire after 7 days). It re-checks `erasure-uids` exactly like `--store postgres`. Run `--store uids
--apply` first; it does not need `--store postgres`.
     **Computer state** (`computer-runtime-state`, **deletes VM directories**): with `computer-runtime` stopped (it is not a data store:
     it would wake VMs with recorded programs, so this step does not use it), `deploy/backup/reapply-erasures.sh --store computer`
     is a dry run (counts only); `--apply` deletes, for each user id in `erasure-uids`, every VM directory under
     `<state>/firecracker/<vm id>/` whose `root/owner` file holds that id (nothing outside `firecracker/` is looked at). It runs one throwaway container from the same pinned
     image as `restore.sh` (`MAGNET_BACKUP_IMAGE`) with no network, a read-only root and only the volume
     `<project>_computer-runtime-state` mounted; the ids reach it on stdin. It refuses to start while `computer-runtime` runs. It counts again
     after the delete and fails unless none of the listed users' directories is left. A directory whose owner file is missing,
     empty, not an id or a link is never deleted: it is counted as "no readable owner" and stops the run before anything is
     noted (the listed users' directories are already gone by then), so you check `computer.vm` and delete it by hand. Only then it
     notes `<hash> computer-state <time>` in `erasure-reapplied`. It deletes no database row (the VM rows stay, blocked, until the erasure
     worker removes them) and never touches `computer-runtime-cold-tier`, which is not in any backup (a host that kept an old cold-tier
     volume must empty it by hand or restore with `--force`). It never removes the marker or `erasure-uids`.
  4. Delete `deploy/rendered/erasure-pending` and `deploy/rendered/erasure-uids` once **every** store has its note
     (condition in step 3). The scripts never do it.
  5. Run the installer's start command.

  Do not use the start command first and erase afterwards. Making every other service wait for `erasure-guard` is
  open (follow-up on #179).

**What this does not do yet.** It holds the proxy back (and only the proxy). The ledger is written by the erasure
worker's last stage, which is not built (#1430, E2 slice 3). The scripts delete Keycloak users, Vault keys, MinIO
objects and VM directories (`--store keycloak`, `--store vault`, `--store minio`, `--store computer`, above), and
only work if the ledger holds `sha256(Keycloak user id)`. `--store uids` only resolves the Magnet user ids the other
stores need; the Postgres step only re-opens the erasure request (`--store postgres`, above) and deletes no row; the
Postgres row deletes are not built (they need the erasure worker's stage functions), so until then a restored erased
account keeps its rows, blocked as `erasure_pending`. None of the scripts has run against a real Vault, MinIO,
Keycloak, Docker volume or Postgres; their tests use fakes. Removing the marker is a manual step.
Until the worker writes the ledger, the operator appends the line by hand after each erasure. A Compose install that
does not use the bundled proxy has no guard: it must check for the marker itself. Helm installs are not covered.

### A backup is not restored into an older checkout

Migrations only go forward (there are no down steps), so code that is older than the database it runs on is unsafe.
`backup.sh` therefore writes `files/VERSION` into the archive: the backup format number (`1`), the git commit of the
checkout and the name of the newest file in `db/migrations`. It is inside the encrypted archive, so the sha256 covers it;
it says which checkout made the backup and is not a signature.

`restore.sh` reads it (it is never written to disk or to the repository) and, before anything is changed:

- refuses when the newest migration named in it is not a file in this checkout's `db/migrations`. The comparison is by
  file name, not by number. The message names the migration. Check out the release the backup was made on, or a newer
  one, and restore again. **`--force` does not override this**: it only replaces data that exists.
- refuses when the backup format is higher than the one the script knows (use the `restore.sh` of a newer release);
- restores a backup made before the marker existed (no `files/VERSION`) with a warning: it cannot be checked, so make
  sure the checkout is the release that made it or a newer one.

An older `restore.sh` refuses a new archive as a whole ("unexpected member 'files/VERSION'", nothing is changed), the
same way it refuses `proxy-data`: restore with the `restore.sh` of the release that made the backup or a newer one.

## Backups made before this change

Backups made before `backup.sh` required a post-quantum recipient, and backups made with `--allow-legacy-recipient`, are
encrypted to a classical key. They still restore: `restore.sh` and `update.sh --rollback` accept any age identity. What
changes is the risk. Whoever kept a copy of one of them (an off-site store, a cloud bucket, a laptop, a stolen or
retired disk) may be able to decrypt it later with a quantum computer, and it holds every secret of the install. So:

- **Re-encrypt or destroy the copies you control.** To re-encrypt one, decrypt it on a trusted machine with the old
  private key and encrypt it again to a post-quantum key (`age -d -i old-key.txt FILE | age -r age1pq1... -o NEW`),
  then delete the old file. Neither script does this for you, and `backup.sh --keep` deletes only the backups in `--out`.
- **Decide whether to rotate the secrets they contain** (Vault data and unseal key, `.env` passwords, the Temporal payload key,
  the CA and signing keys, provider API keys). That is your call. A copy you cannot find or delete stays readable to whoever holds it.
- When `restore.sh` finds `age-inspect` (shipped with newer age releases) and the archive is classical, it prints one
  note saying so. Without `age-inspect` it prints nothing.

This is about the key exchange of the file encryption only. It does not make the install quantum-safe: see
`docs/security/pqc-status.md`.

## Update and roll back

`deploy/update.sh` updates a Compose install made with `deploy/install.sh` (#1020):

```sh
deploy/update.sh --ref v1.2.3 --out /srv/magnet-backups --recipient age1pq1...
```

The backup is taken with `backup.sh`, so it follows the same recipient rule: a classical or SSH recipient, or an `age`
older than 1.3.0, stops the update at the backup step, **before anything on the install is changed**. Either use a
post-quantum key and age 1.3.0 or newer, or add `--allow-legacy-recipient` to the `update.sh` command (it is passed to
`backup.sh` unchanged). `--rollback` decrypts, so it accepts any identity, post-quantum or not.

Put `--out` **outside the repository** (as above, not under the checkout): the lock file, `update.log` or a backup
inside it makes the git tree dirty, and the next update refuses to run.

Add `--max-age-days D` to expire backups older than `D` days after the pre-update backup is complete (retention: 30 days, see
"Retention" above): `update.sh` passes it to `backup.sh`. The rollback target is exempt only while younger than `D`; an older
one is deleted. The option is refused with `--rollback`.

Add `--keep N` (at least 2) to rotate old backups in `--out` after the pre-update backup is complete: `update.sh` passes
it to `backup.sh`, so the rules of "Rotation" above apply (the backup just made and the previous rollback target are
never deleted). If the rotation cannot finish, `backup.sh` exits 1, the update stops before it changes anything and the
new backup is kept. `--keep` and `--allow-legacy-recipient` are refused with `--rollback`.

It checks that the git tree is clean, that `install.sh --verify` passes, that `MAGNET_IMAGE_TAG` is a pinned tag (or
`--build-from-checkout` is given) and that `--ref` is a tag or commit that fast-forwards `HEAD`. Then it **takes an
encrypted backup first and stops if that fails** (there is no way to skip it), prints the backup path and sha256 and
records both, and the commit before the update, in `OUT/update.log` (mode 600; it holds no secret). Only then does it
`git merge --ff-only`, recreate `vault` first when `infra/vault/config.hcl` or `entrypoint.sh` changed, pull and build,
and `up -d --build` with the installer's flags. It reports the exit codes of `migrate`, `vault-init` and `signup-guard`:
exit 0 is an update, exit 5 means the proxy is held back because live sign-up is open (close it as described above;
not retried; it is reported as 5 only when `up`'s own failure is just that held-back proxy, that is, the other
services are running), exit 1 is a failure with the rollback command printed.

It never writes `.env`, never re-renders the realm, never touches a volume, never unseals Vault and never runs
migrations itself (the `migrate` service does; migrations only go forward, so the backup is the way back).

```sh
deploy/update.sh --rollback --out /srv/magnet-backups --identity magnet-backup-key.txt [--sha256 <hash>]
```

Rollback stops the stack, checks out the commit recorded before the update, restores that backup with `restore.sh
--force`, renders the realm and starts the stack. **Everything written after the update is lost**; it asks you to type
`ROLLBACK` (`--yes` without a terminal). It also deletes the archived disks of agent computers that were idle, or in
a failed state, for 30 days, even those archived before the update (see "What the backup does not hold").
The age private key is asked for every time and never stored or deleted by the
script: take it off the server afterwards. Prefer a `--sha256` you recorded off the server; the one in `update.log`
only protects against corruption, which is enough for a backup made minutes earlier on the same host.

Tests: `node --test scripts/update.test.mjs` (real git, `age`, `tar` and `install.sh`; Docker replaced by the fake).
Not verified on a real Docker host: Compose `ps`/`inspect` exit codes, `pull --ignore-buildable`, Vault recreate,
a real migration.

## Uninstall and purge

`deploy/uninstall.sh --uninstall` runs `docker compose down` with the installer's flags and **without `-v`**. It keeps
every volume, `.env`, the TLS directory, `deploy/rendered` and `.agent-vm-image`, and prints that list.

`deploy/uninstall.sh --purge --out DIR` deletes the data, behind three gates (nothing is deleted before all pass):
you type the `MAGNET_DOMAIN` from `.env` (with no terminal, `--confirm-domain NAME` must match); `DIR` holds a complete
backup younger than `--max-backup-hours` (default 24; judged by the timestamp in the file name, with a non-empty file and
a matching `.sha256`) or you give `--no-backup`, which prints that `vault-init-data` holds the Vault unseal key and that
every provider key stored in Vault is then gone; and `docker compose down` succeeds. It then removes exactly the volumes
that `docker compose config --volumes` lists for this project (`<project>_<name>`, 12 on a proxy install), matched by
exact name against `docker volume ls -q` (no pattern, no prune), then `.env`, the TLS directory, `deploy/rendered`,
`.agent-vm-image`, and leftover `.env.restore.*` and `.magnet-restore.*`. The TLS directory is the `MAGNET_TLS_DIR` of
`.env`, as Compose reads it (default `infra/tls/dev`); a different `MAGNET_TLS_DIR` in the shell, or a `.env` value that
is not one plain path, stops `--purge` before anything is deleted. It does not touch the backups in `DIR`
(each holds every secret) and does not look for the age private key; `--identity FILE` removes only that path after a
second confirmation (`DELETE KEY`, or `--confirm-delete-identity`). The checkout and Docker images stay.

**Deleting is not scrubbing.** `rm` and `docker volume rm` leave the data on ext4, SSD and overlay storage; a host that is
returned or was compromised needs disk-level wiping or encryption. Rotate where issued: provider API keys that were in
Vault, OAuth client secrets, the Let's Encrypt account key (in `proxy-data`). Delete old backups on every off-server copy
yourself.

Tests: `node --test scripts/uninstall.test.mjs`. Not verified on a real Docker host: `docker compose config --volumes`
output, `docker volume rm` of volumes in use, root-owned files in the TLS directory (the helper image empties them).

## Limits

- The project name is taken from `COMPOSE_PROJECT_NAME` in the environment, then in `.env`, then the repository directory name, like `install.sh` does (`backup.sh`, `restore.sh`, `reapply-erasures.sh --store computer` and `uninstall.sh` share one rule, and each passes the project to `docker compose` with `-p`; `restore.sh` reads the `.env` inside the archive, the one it installs, never the one already in the checkout, and checks that no stack is running in the project of the `.env` already in the checkout and again in the project of the archive; when `COMPOSE_PROJECT_NAME` is set in the environment and the `.env` names a different project, each script stops before it touches anything, because Compose would use the environment value and the volumes of another install could be addressed: run `unset COMPOSE_PROJECT_NAME` or make both the same; when the environment sets it and the `.env` sets none, the script uses the environment value and prints a warning on stderr unless that value equals the lower-cased directory name, because a value left over from another install would address that install's volumes; `uninstall.sh --purge` refuses in that case instead, before it changes anything, because it deletes volumes and cannot be undone: run `unset COMPOSE_PROJECT_NAME` to purge the directory-name project, or write `COMPOSE_PROJECT_NAME=<name>` to `.env` if this install is that project; `uninstall.sh --uninstall` deletes nothing and keeps the warning); set `COMPOSE_PROJECT_NAME` if you use
  another one. A missing volume stops the backup before anything is stopped.
- A restore into a different `MAGNET_TLS_DIR` path works; the paths inside the volumes do not depend on it. Set the path in the restored `.env`; an exported value that differs from it is refused (see Restore).
- `signup-guard` checks the live `magnet` and `master` realms for open sign-up, and the `magnet-web` client of the `magnet`
  realm for exactly the redirect URI, web origin and post-logout URI of `https://<MAGNET_DOMAIN>` (`--check-redirects`).
  The same check (`--check-redirects`) fails on a client of the `magnet` realm other than Keycloak's built-ins and `magnet-web`
  (list the ids of clients you added in `MAGNET_ALLOW_CLIENTS` in `.env`, space-separated) and on an identity provider with
  `trustEmail` on. It does not check users added by someone else, or other self-registration paths.
  `deploy/install.sh --verify` and `proxy-guard` check the rendered file, not the restored database.
- Not covered here (later slices of #1020): install-time key
  setup, and a restore test on a real Docker host. `scripts/backup.test.mjs` has a clean-host restore test (no volumes,
  no `.env`, no rendered realm; restore, `install.sh --render-realm`, `install.sh --verify`) with Docker replaced by the
  fake; it does not start a stack, so Keycloak, `signup-guard` and the proxy are not exercised by it.

Tests: `node --test scripts/backup.test.mjs` (real `age` and `tar`, Docker replaced by
`deploy/backup/test/fake-docker.mjs`). The post-quantum cases need age 1.3.0 or newer and skip with a warning on an older
`age` (they cannot run on Debian trixie's 1.2.1); a real backup and restore with a post-quantum key on a Docker host is not
verified by them.
