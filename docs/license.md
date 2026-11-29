# License key: set it and keep it out of logs

For the person who runs a Magnet server. It covers how to give the server its license key (#977), what is in a key, which source wins, and how a pasted key can end up in Postgres server logs and which settings stop that.

The server asks the license server for a signed lease, and the lease sets how many accounts the server may have. With no valid lease the server allows 1 account. Accounts over the cap are suspended. A listed administrator is kept first, so the license page stays reachable, as long as one listed administrator has an approved or suspended account (see "Suspension").

## Set the key

There are two ways. Use one.

| Way | How | Who can do it |
| :-- | :-- | :-- |
| Environment | Set `MAGNET_LICENSE_KEY` for platform-api (the `.env` file under Compose, Vault `magnet/platform-api/license`, key `license_key`, under Helm; do not put the key in Helm values) and restart platform-api. | Whoever controls the deploy config. |
| Settings | Open **Settings**, then **License**, paste the key under **License key**, and choose **Save key**. | An administrator (an address in `MAGNET_ADMIN_EMAILS`, verified). |

**The environment wins.** If `MAGNET_LICENSE_KEY` is set and not empty (spaces only count as empty), that key is the only one used:

- The License page shows no paste field and says the key is set in the deploy settings.
- `PUT /v1/admin/license` answers `409 key_from_environment` and writes nothing.
- A key saved in Settings earlier stays in the database but is not used. There is no remove button in this version. Empty `MAGNET_LICENSE_KEY` and restart to use the saved key again.

To change an environment key, change the setting and restart. The browser cannot override it.

## Key format

A license key is an opaque string: `mlk_` followed by base64url of 32 random bytes. Whitespace is removed first, since emails wrap lines and env files add a trailing newline. After that the key must start with `mlk_` and be at most 4096 characters, or it is `malformed_key`.

`key_id` is the first 16 characters of base64url(SHA-256(key)). The server and Magnet compute it the same way. Magnet sends the key to the license server, and the lease carries only the `key_id`.

## Leases

**Read [What the license server sees](#what-the-license-server-sees-and-what-to-do-before-you-set-the-url) before you set `MAGNET_LICENSE_SERVER_URL`.** Setting it makes this server contact the license server every day.

With `MAGNET_LICENSE_SERVER_URL` set, Magnet sends `POST {MAGNET_LICENSE_SERVER_URL}/v1/leases` with the JSON body `{key, instance_id}`. The `instance_id` is the random id of this server, stored in `runtime.instance`. In production the URL must be `https`; another value is logged at startup and treated as unset. The request follows no redirects, times out after 10 seconds, and reads at most 16 KiB of the answer. One replica sends at a time (a Postgres advisory lock); an answer for a key that was replaced while the request ran is dropped, and the request is made again with the new key. With the URL unset, Magnet sends no request, the state is `unregistered` and the cap is 1.

The license server signs every answer, and its private key stays in its own environment. Magnet holds only the matching public keys. Magnet accepts an answer only when:

- `alg` is `EdDSA` and `typ` is `magnet-lease+jwt`;
- `kid` names a key in `LICENSE_PUBLIC_KEYS` (`packages/service-kit/src/license.ts`), the public keys compiled into Magnet. Nothing else can add a key: not an env var, a request, a setting or the token itself. The list holds the license server's public key, so an answer with any other `kid` is refused;
- the header names no key and embeds none (`jku`, `jwk`, `x5u`, `x5c`, `x5t`, `x5t#S256`, `crit`, `b64` are refused);
- the payload has the shape the license server defines, and its `key_id` and `instance_id` match this server. A mismatch means the answer is ignored.

An active answer carries a lease with `max_accounts`, `issued_at` and `expires_at`. The lease lasts 7 days by default. Magnet renews it every 24 hours, and at `expires_at` it requests a new one. If a request fails, it retries after 5 minutes, then doubles the wait up to 1 hour, until it succeeds or the lease expires.

A revoked answer has one of three reasons:

- `revoked`: the key was revoked, or the user is disabled. Magnet deletes the lease at once.
- `unknown_key` or `bound_elsewhere`: the key is not valid for this server. A stored lease whose signature, `kid` and `instance_id` verify stays until it expires, and the reason is recorded. This holds during a clock rollback too: the lease then does not count (see Clock), but it is not deleted. With no such lease stored, the state is `invalid` with that reason.

A network error, a timeout, a 4xx or 5xx answer, a bad signature, an unknown `kid` or a mismatched id never counts as a revocation. Magnet keeps the current lease until it expires.

**Changing the key.** The lease held keeps counting after the key changes (a new key, a mistyped one, or none), until it expires. It is replaced when the new key gets an active answer, and deleted on a `revoked` answer. `unknown_key`, `bound_elsewhere` and every failure above leave it in place and suspend nobody early; the reason and `lastRenewalOk: false` are shown for the new key. With a mistyped key or none, no request is made, the state is `active` (with reason `malformed_key` for a mistyped key) and `lastRenewalOk` is `null`. An answer still has to match the key it was requested with. While the lease of an earlier key counts, the License page and the administrator's notice say the key in use was rejected (with the reason), is malformed, is missing or is not accepted yet, say that the previous lease counts only until its expiry date, and offer the register link and the key field. The page warns that the license server can't be reached only when a request failed without an answer.

The signed lease is stored in `runtime.instance_lease`. It holds no key, only `key_id`; `last_error_key_id` says which key the recorded error was for. The cap comes only from the verified signed lease, never from the columns that display it.

**Clock.** If the local clock is more than 5 minutes behind the last server time stored from an earlier answer, the state is `invalid` with reason `clock_rollback` until the next successful renewal. A new answer is never judged against its own `server_time`, and the stored last server time is never later than the local time at which the answer arrived, so a license server whose clock runs ahead does not cause a rollback.

## What the license server sees, and what to do before you set the URL

The lease request is a call from your deployment to a server outside it. It is made only when both `MAGNET_LICENSE_SERVER_URL` and a license key are set. With either one missing, Magnet sends nothing.

| What the license server gets | How |
| :-- | :-- |
| The license key (`mlk_...`) | In the body. The key ties the request to a registration, so to a person. |
| The `instance_id` | In the body. A random id of this deployment; it stays the same until the database is replaced. |
| The source IP address | Not in the body. It is the address the request comes from, which is the outbound (NAT or egress) address of your deployment. |
| The timing | A request at start, when a key is saved, about every 24 hours after an answer, and after a failure at 5 minutes, doubling up to 1 hour, until it succeeds. |

Nothing else is in the body: no emails, account counts, host names or user data.

This is not the daily usage report. The report is a separate call, switched on by `MAGNET_LICENSE_HEARTBEAT_URL`, and sends `instance_id`, `key_id`, the version, the first start time and three account counts (see the release notes, "Daily usage report scheduler"). The privacy notice must name both calls.

**Before you set `MAGNET_LICENSE_SERVER_URL`:**

1. The privacy notice must be published, and it must name the lease call: the key, the instance ID, the source IP address, and that the call repeats about daily. The legal basis must be confirmed. This is the same gate as for `MAGNET_LICENSE_HEARTBEAT_URL`.
2. Do not publish a license server URL, or tell operators to set it, before step 1 is done.
3. Set the URL only in your own environment. No file in this repository sets it, and `infra/usage-report-url.test.ts` fails if one does. An empty value, or a pass-through such as `${MAGNET_LICENSE_SERVER_URL:-}`, is fine.

No code checks step 1: it is an owner decision. This repository does not hold the privacy notice itself, and this page is not legal advice. The License page in the web app lists the same data next to the key field.

## States

| State | Meaning | Accounts allowed |
| :-- | :-- | :-- |
| `unregistered` | No key is set, or the URL is unset. | 1 |
| `active` | A verified lease is in date. | `max_accounts` of the lease |
| `expired` | The lease is past `expires_at`. | 1 |
| `revoked` | The license server revoked the key. | 1 |
| `invalid` | The key or lease is refused, with a reason: `malformed_key`, `unknown_key`, `bound_elsewhere` or `clock_rollback`. | 1 |

With no verified lease the cap is 1. Approving a user when the cap is reached answers HTTP 409 `account_cap_reached` with `max_accounts`.

**Suspension.** Magnet passes the verified cap and the current `MAGNET_ADMIN_EMAILS` list to the database (`registry.apply_account_cap`) at startup, after each lease change and at expiry. The accounts kept are the approved and suspended ones whose verified email is in the list first, then the rest, each oldest first; every approved account beyond the cap becomes `suspended`, and every suspended one within it becomes `approved` again. Pending and rejected accounts are never touched, and nothing is deleted. A cap that could not be read (a database error) is never applied, so an outage suspends nobody. Other replicas see a new cap within 60 seconds. A suspended account is refused with `account_suspended` for everyone, administrators included. When a valid lease is held again, accounts are restored automatically.

**Which administrator is kept.** The database knows an administrator only by a verified email it has stored. It stores the verified email of an approved or suspended account each time its owner signs in (an unverified email never counts). Accounts created before account approval existed have no stored email until their owner signs in, so right after an upgrade the cap can suspend every listed administrator and keep the oldest approved account instead. When a listed administrator then signs in with a verified email and is suspended, Magnet applies the cap again at once, so they are restored on that sign-in, and the account they displace is suspended. Only as many listed administrators as the cap allows are kept, oldest first. If no listed administrator has an approved or suspended account (none has signed up, or theirs is pending or rejected), no administrator is kept and nobody can reach the license page. To recover, put the email of an account that is kept (the oldest approved one) in `MAGNET_ADMIN_EMAILS`, restart platform-api, and sign in with that account.

**Admin access.** There is no admin bypass: a pending, rejected or suspended account is refused for administrators too.

## API

`GET /v1/me` carries `license`. Everyone but an administrator gets `{state}` only. An administrator gets:

| Field | Meaning |
| :-- | :-- |
| `state` | `unregistered`, `active`, `expired`, `revoked` or `invalid`. |
| `reason` | For `invalid`: `malformed_key`, `unknown_key`, `bound_elsewhere` or `clock_rollback`. Also for `active` when an earlier lease still counts and the key in use is `malformed_key`, or was answered `unknown_key` or `bound_elsewhere`. |
| `tier` | Tier of the verified lease; only for `active` and `expired`. |
| `maxAccounts` | The effective verified cap: `max_accounts` of the lease while `active`, else 1. |
| `keyId` | `key_id` of the key in use, when a well-formed key is set. |
| `leaseKeyId` | `key_id` the shown lease was issued for; after a key change it differs from `keyId`. |
| `expiresAt` | `expires_at` of the verified lease (ISO 8601 UTC); only for `active` and `expired`. |
| `lastRenewalOk` | Whether the last lease request succeeded; `null` before the first one, and while the key in use is missing or malformed (no request can be made with it). |
| `lastAttemptAt`, `lastSuccessAt` | Times of the last request and the last active answer (ISO 8601 UTC), or `null`. |
| `licenseServerUrl` | The license server base URL in use, or `null` when none is set or it is unusable. |
| `instanceId` | The random id of this server. |
| `keySource` | `environment` (`MAGNET_LICENSE_KEY` is set), `settings` (a key saved in Settings) or `none`. |

`PUT /v1/admin/license` (administrators only) takes `{key}`, saves it, makes a lease request at once and answers `200 {license}` with the object above after that request. If the license server cannot be reached, the key stays saved, the state is what the stored lease gives (usually `unregistered`) and `lastRenewalOk` is `false`. Errors, all `{code, message}`:

| Status | `code` | When |
| :-- | :-- | :-- |
| 409 | `key_from_environment` | `MAGNET_LICENSE_KEY` is set. Nothing is written. |
| 400 | `invalid_body` | The body is not JSON, or `key` is not a string. |
| 400 | `key_empty` | The key is empty after whitespace is removed. |
| 400 | `key_too_large` | The key is over 4096 characters after whitespace is removed. |
| 400 | `key_malformed` | The key does not start with `mlk_`. |
| 413 | `payload_too_large` | The body is over 8 KiB. |
| 500 | `internal_error` | The key could not be saved. |

Whether a well-formed key is valid is the license server's answer, so it shows in `state`, not as an error.

## Where a pasted key is stored

A key saved in Settings is stored as text in `runtime.instance_license`. Only the `platform_api_license` role can read or write that table. The API never returns the key, and its own logs carry only the user, the key ID and the state.

Two consequences:

- Database backups and dumps contain the key.
- The Postgres server log can contain it. The rest of this page is about that.

The key is not a credential for anything else. It proves a registration with the license server, so treat a leaked key as private, not as a password. A leaked key can be revoked on the license server, and a new one generated.

## How the key can reach the Postgres server log

Platform-api saves the key as a bound parameter (`$1`), so the key is not part of the SQL text. It appears in the log in these cases:

| Setting | Default | What it does with the key |
| :-- | :-- | :-- |
| `log_statement` = `all` or `mod` | `none` | The save is logged as an `execute` line with a `DETAIL: parameters: $1 = '...'` line. The key is in it, up to `log_parameter_max_length` bytes. |
| `log_min_duration_statement` = `0`, or a value the save exceeds | `-1` (off) | The same line and detail, when the statement is logged for its duration. |
| `log_parameter_max_length_on_error` greater than `0` (or `-1`) | `0` (off) | When the save fails, the error message gets a `CONTEXT: unnamed portal with parameters: $1 = '...'` line with the key. |
| `auto_explain.log_parameter_max_length` other than `0` | `-1` (full) | Parameters of a logged plan. Only if you load the `auto_explain` module. |
| Any error with `log_error_verbosity` = `default` or `verbose` | `default` | A failed insert or update can add `DETAIL: Failing row contains (...)`, which includes the key column. The API checks the length first, so this is rare, but it is not impossible. |

## Settings that avoid it

Set these on the Postgres server (`postgresql.conf`, `ALTER SYSTEM`, or the parameter group of a managed service). Then reload, with no restart needed (`SELECT pg_reload_conf();`).

```conf
# Never write bind parameter values to the log.
log_parameter_max_length = 0
log_parameter_max_length_on_error = 0
# Only if you load auto_explain:
# auto_explain.log_parameter_max_length = 0

# Leave statement logging off in production. If you need it, keep the parameter lines off with the two
# settings above.
log_statement = 'none'

# Omit DETAIL, HINT, QUERY and CONTEXT lines from error messages (the failing row, the parameters).
log_error_verbosity = 'terse'
```

Notes:

- `log_parameter_max_length = 0` is the one that matters most. With it, `log_statement = all` logs the statement text with `$1` and no value. It is the setting to keep if you need statement logs for debugging.
- `log_error_verbosity = 'terse'` also removes useful detail from every other error. If you do not want that, leave it at `default` and rely on the two parameter settings; the failing-row case stays possible.
- Check what is set now: `SHOW log_statement;`, `SHOW log_parameter_max_length;`, `SHOW log_parameter_max_length_on_error;`, `SHOW log_error_verbosity;`. A role or database can have its own value (`ALTER ROLE ... SET`), so check as the role platform-api uses.
- If a key was logged already: rotate or delete the log files according to your own policy, and ask for a new key if the logs left your control. The old key can be withdrawn.
- The environment way keeps the key out of the database altogether. It does not keep it out of your deploy tooling, shell history or CI logs. That is yours to handle.

## Not covered

This page was written from the code at `main` (4adaf46) and from the PostgreSQL documentation for the parameters above. Nobody ran a server with these settings to see the log lines, so the exact wording of the lines in the table is from the documentation, not from a log. Settings of managed Postgres services (RDS, Cloud SQL and others) can differ in name and in what they allow.
