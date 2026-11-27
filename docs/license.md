# License key: set it and keep it out of logs

For the person who runs a Magnet server. It covers how to give the server its license key (#977), what is in a key, which source wins, and how a pasted key can end up in Postgres server logs and which settings stop that.

A missing, expired or invalid key never stops the server and never blocks access to data. With no key the server runs a 30-day trial from its first start, then reports itself as unregistered. The key is checked on your server and nothing is sent.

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

A license key is one line of text: a compact JWS, three parts joined by dots (`header.payload.signature`, each Base64url). Emails and env files may wrap it or add a trailing newline: all whitespace is removed before the check. A key longer than 4096 characters after that is refused.

The server checks it offline, with `jose`, against the public keys built into the release (`LICENSE_PUBLIC_KEYS` in `packages/service-kit/src/license.ts`). Nothing is sent and no key can be added by a header, a setting or the key itself.

**Header.** `alg` is `EdDSA` (Ed25519) and `typ` is `magnet-license+jwt`. `kid` names the public key that signed it. A key whose header names or embeds another key (`jku`, `jwk`, `x5u`, `x5c`, `x5t`, `x5t#S256`, `crit`, `b64`) is refused.

**Payload** (JSON, all seven claims required, no others are read):

| Claim | Type | Meaning |
| :-- | :-- | :-- |
| `key_id` | string, 1 to 128 characters | Identifies this key. Withdrawn keys are listed by `key_id` in the release (`LICENSE_REVOKED_KEY_IDS`). |
| `holder` | string, 1 to 200 characters | The organisation name the License page shows. |
| `tier` | `free`, `evaluation` or `paid` | Which registration the key records. Every tier has every feature. |
| `max_accounts` | positive integer or `null` | The account band. Recorded; the server does not enforce it. |
| `issued_at` | integer, epoch seconds (UTC) | When the key was signed. |
| `expires_at` | integer, epoch seconds (UTC), after `issued_at` | End of the term. |
| `offline` | `true` or `false` | `true` is for a key that turns the usage report off. |

**States.** Before `expires_at` the key is `valid`. For 30 days after it is `grace`, then `expired`. A key that is present but refused (bad signature, unknown `kid`, wrong header, missing or wrong claims, withdrawn `key_id`, too long, not a compact JWS) is `invalid`. With no key at all the server is in `trial` for 30 days from its first start, then `unregistered`. No state stops the server or blocks access to data.

**Rotation.** A new release can carry a second public key under a new `kid`; keys signed with the old `kid` keep working until it is dropped from the release.

Keys are signed by hand by the owner with a tool that is not in this repository. The signing private key is never in this repository, and the tests use a key pair made for each run.

## Where a pasted key is stored

A key saved in Settings is stored as text in `runtime.instance_license`. Only the `platform_api_license` role can read or write that table. The API never returns the key, and its own logs carry only the user, the key ID and the state.

Two consequences:

- Database backups and dumps contain the key.
- The Postgres server log can contain it. The rest of this page is about that.

The key is not a credential for anything else. It proves a registration and names the holder, so treat a leaked key as private, not as a password. A key that has leaked can be withdrawn: ask for a new one.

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
