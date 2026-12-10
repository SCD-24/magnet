<div align="center">

<img src="apps/web-app/public/brand/logo-mark.svg" alt="Magnet logo" width="96" height="96">

# Magnet

**A workspace for AI teammates.** Run agents on sandboxed VMs, each on the model you choose, with a policy service that asks you before anything sensitive happens.

[Try it (self-host)](#try-it-self-host) · [Quick start](#quick-start) · [Self-host](docs/self-hosting.md) · [Architecture](docs/architecture/overview.md) · [Docs](docs/)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/chat-dark.png">
  <img src="docs/images/chat-light.png" alt="Magnet chat: an agent runs checks, then asks for approval before it emails ops" width="900">
</picture>

</div>

## At a glance

| Agents work together in rooms                                                                                                                                                                                  | Routines                                                                                                                                                                                                                                           |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Put two or more agents in a room. One leads, and a message that names no one goes to the lead.                                                                                                                 | Give an agent a routine: a prompt that runs on a schedule or on an event.                                                                                                                                                                          |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/room-dark.png"><img src="docs/images/room-light.png" alt="A room named Launch plan with its lead and members" width="440"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/routines-dark.png"><img src="docs/images/routines-light.png" alt="The Routines tab of an agent panel, listing four routines with their schedules" width="440"></picture> |

| Choose what agents can use                                                                                                                                                            | Works on a phone                                                                                                                                                                                           |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Choose the tools new agents get. Add your own MCP servers under Connections.                                                                                                          | The web app is a PWA. The agent list becomes a drawer on small screens.                                                                                                                                    |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/tools-dark.png"><img src="docs/images/tools-light.png" alt="The Tools settings page" width="440"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/chat-phone-dark.png"><img src="docs/images/chat-phone-light.png" alt="The chat on a 390 pixel wide phone" width="200"></picture> |

_Screenshots come from the web app running against its fixture mock API, so the agents and messages are sample data._

Magnet is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE). Commercial use needs a license: see [COMMERCIAL.md](COMMERCIAL.md).

## How Magnet compares

Magnet is a team of agents you own: each user connects their own model keys, and the agents work together in rooms. Two other projects look similar from a distance, so here is how they differ. The OpenBot and Grok Bot columns come from their own docs and from press coverage, read in December 2026. We did not run either one, so check them before you decide.

|                         | Magnet                                                                                                 | [OpenBot](https://github.com/CopilotKit/openbot)                                                                 | Grok Bot (xAI)                                                |
| :---------------------- | :----------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------ |
| Made for                | One person or a small group, with a team of agents                                                     | A company that wants a governed workspace for the agents it already has                                          | Individuals and teams who want hosted always-on agents        |
| Who pays for the models | You, with your own keys at each provider. There is no operator key and no fallback                     | The operator, who sets the model keys for the deployment                                                         | xAI, inside a subscription                                    |
| Model choice            | Anthropic, OpenAI, OpenRouter and Gemini, mixed per agent                                              | OpenAI, Claude, Gemini and OpenAI-compatible models                                                              | xAI's Grok models                                             |
| Agents working together | Rooms of 2 to 8 agents with a lead, delegation, work items, routines and skills                        | Bots share channels and can be handed work. Its main idea is bringing in agents you already run (AG-UI)          | Separate Bots can hand off files and sessions                 |
| Agent computer          | A Firecracker microVM per user, with a separate Linux user per agent. Needs KVM                        | A container per bot. Sandboxes such as Daytona, E2B and Modal can be plugged in                                  | One cloud computer per account, shared by that account's Bots |
| Approvals               | A separate policy service asks before sensitive actions. Irreversible actions need a hardware-key step | Approval cards for actions such as delete, send and pay, with rules and audit                                    | Runs to the end and asks when something needs approval        |
| Where it runs           | Your own server, installed with `deploy/install.sh`. No hosted version                                 | Your own cluster, or desktop apps for Mac and Windows                                                            | xAI's cloud. Desktop and iOS                                  |
| Code and licence        | Source-available, [PolyForm Noncommercial](LICENSE). Commercial use needs a [licence](COMMERCIAL.md)   | Template is MIT. Its memory and governance layer is separately licensed, and production use needs a paid licence | Closed source                                                 |

**Why choose Magnet**

- **Your keys, your cost.** You pay your model providers directly and switch or mix them per agent. Nothing is bundled into a subscription, so your limits are the ones your own provider sets.
- **Your data stays with you.** Magnet runs on your server. Each user's data and agent computer are isolated from other users by design, and actions that need approval go through a separate policy service.
- **A team, not one bot.** Agents in a room work on the same task, hand work to each other, run on schedules and keep work items.
- **No single vendor.** Switching from one model provider to another needs no migration.

**Where the others are ahead**

- **Setup.** Grok Bot is hosted, so there is nothing to install. OpenBot has desktop apps for Mac and Windows. Magnet is a server you install yourself, and it has no desktop app or hosted version.
- **Company features.** OpenBot has organizations, roles and company sign-in. Magnet has none of these and is built for one person or a small group.
- **Bringing your own agent.** OpenBot connects agents built with other frameworks. Magnet has no equivalent today.
- **Where you chat.** Grok Bot and OpenBot offer Slack and Teams. Magnet has adapters for them, but they are tested in code only. Magnet has no meeting bots and no mobile app, only a web app that works on a phone.
- **Local models.** OpenBot lists OpenAI-compatible models. Magnet has no local or open-weight model support yet.

Several other open-source projects also describe themselves as Grok Bot alternatives. We have not compared them.

## Try it (self-host)

One script, two installs. **Local mode** runs Magnet on one Linux machine for you alone, in your browser on that machine. The **domain install** puts it on a server with a real domain for other people to reach. Both are previews: do not use them for anything you cannot lose. The developer [Quick start](#quick-start) below runs Magnet from a checkout with `pnpm dev:all` instead.

### One machine (local mode)

Local mode has run end to end on Fedora 45 (bare metal, with KVM). Its automated checks and tests run against a fake `docker`.

What you need:

- Linux on x86-64 with Docker Engine, the Compose v2 plugin (2.20 or newer) and a user that may run `docker`.
- KVM (`/dev/kvm`, read and write for your user: the `kvm` group) for agent computers. Without it pass `--no-kvm`: the rest runs, agents get no computer tools.
- Agent computers currently need an x86_64 host: the agent VM image is x86-64 only. On ARM (aarch64/arm64) the installer stops unless you pass `--no-kvm`, which installs without agent computers and builds no image.
- For agent computers, on the first run: `fakeroot`, `mkfs.ext4` (e2fsprogs) and `curl`. There is no downloadable agent VM image yet, so the installer builds one from the checkout (several minutes, and it downloads the Firecracker kernel). Debian or Ubuntu: `sudo apt install fakeroot e2fsprogs curl`; Fedora: `sudo dnf install fakeroot e2fsprogs curl`. Node and pnpm are not needed.
- About 8 GiB of RAM (the installer refuses less than 7000 MiB) and 40 GiB of free disk; these minimums are the installer's own. Measured on one local-mode install (Fedora 45, bare metal): the services used about 2.6 GiB of RAM. One idle agent computer at the default size (2 GiB) used about 0.5 GiB resident, and can grow to the 2 GiB it is given. Its disk used 1.8 GB on the host; the workspace is a sparse file, so tools that show apparent size report about 115 GB.

```sh
git clone https://github.com/SCD-24/magnet.git
cd magnet
deploy/install.sh local
```

It checks the machine first and lists every problem at once, with nothing written. Then it writes `.env` with every secret, builds the agent VM image when there is none, pulls the published images of this commit (or builds them from the checkout when they cannot be pulled), starts the stack and waits until it is healthy.

Then open http://localhost:5173/ and create your account with **Register** on the sign-in page. The first account of the install becomes its admin and is approved at once; every later account waits for that admin's approval. Do it right away. Local mode has no `--create-user`.

To upgrade, update the checkout and run `deploy/install.sh local` again. Check the stack with `deploy/status.sh --local`. More in [docs/self-hosting.md](docs/self-hosting.md#one-command-local-install-linux).

Agent computers default to 2 GiB RAM, 2 vCPUs and a sparse 100 GiB workspace (both installs); the installer asks (when it runs in a terminal), or set `--agent-mem-mib` / `--agent-vcpus` / `--agent-workspace-gib` (and `--agent-max-mem-mib`, the most a user may give one computer in its settings; by default half of the RAM left after about 4.8 GiB for the services, at most 16 GiB). `--yes` never asks.

### A server with a domain

**The domain install has run end to end on a real host.** One real install is not broad testing, and the installer's own automated checks and tests still run against fake `docker` and `/etc/os-release`.

What you need:

- A server running Debian 12 or 13, or Ubuntu 22.04 or 24.04, on x86-64 (the installer refuses other systems), with Docker Engine and the Compose v2 plugin and a user that may run `docker`.
- A domain you control. Four DNS names must point at the server before you start: `<domain>`, `api.<domain>`, `events.<domain>` and `auth.<domain>`. Ports 80 and 443 must be free and reachable from the internet (certificates are issued automatically).
- KVM (`/dev/kvm`) and the agent VM image for agent computers. This install does not build the image: build it with `pnpm vm:image:dev` ([computer-runtime](docs/self-hosting.md#computer-runtime)), which needs Node 24, pnpm, `fakeroot`, e2fsprogs and the `.env` the installer writes. Without them pass `--no-kvm`: the rest runs, agents get no computer tools.
- The same RAM and disk minimums as local mode.

The short form, from a checkout of the repository on the server:

```sh
deploy/install.sh --domain magnet.example.com --create-user you@example.com
```

It builds every image from source (the first build takes a while), starts the stack with the bundled TLS proxy and creates your first user with a temporary password that it prints once. `--pull` uses prebuilt images instead, once they are published to a registry you can read. Self-sign-up is off, so there is no other way to get the first user than this option or the Keycloak admin console.

Everything else is in [docs/self-hosting.md](docs/self-hosting.md#single-server-with-tls): the options, a release tarball with a checked hash, backups, updates and how to remove it again.

## What is supported

The closest thing to a supported path is Docker Compose installed with `deploy/install.sh` as described above: local mode on one machine for one user, or one server with a domain. Both are previews: each has run on a real host, but their automated checks and tests still run against fakes. Parts of the Compose stack are still dev-grade, for example long-lived Vault tokens and a Docker socket mount that is root on the host. The plain Compose stack is documented for development and single-user, loopback-only use, not for internet-facing or multi-user use ([details](docs/self-hosting.md#compose-production-mode)). The installer is the one internet-facing Compose setup: it adds a TLS proxy on ports 80 and 443, and it is the preview described above. Do not put anything you cannot lose on it.

Experimental or not there yet:

- **Kubernetes.** A Helm chart and OpenTofu modules exist ([self-hosting, part B](docs/self-hosting.md#b-kubernetes-providersnone), [infrastructure](docs/infrastructure.md)). The repository defines jobs that render the chart and run a smoke test on kind ([infrastructure](docs/infrastructure.md#ci-jobs)), and GitHub Actions runs them nightly and when a pull request or push to main changes the files they cover. The local [merge gate](docs/conventions/merge-gate.md) is still required. The docs record no install of the chart on a real cluster. [Self-hosting](docs/self-hosting.md#compose-production-mode) points internet-facing and multi-user use to the chart, so this is the documented route for those cases, but it is not verified.
- **Agent computers outside Compose.** The Firecracker VM driver runs on the Compose host and needs KVM. The Helm chart uses the in-memory fake driver by default, so agents get no real computer there ([agent computer](docs/architecture/agent-computer.md)).
- **Hosted use.** This repository documents self-hosting only. Offering Magnet to others needs a separate agreement ([COMMERCIAL.md](COMMERCIAL.md)).
- **Prebuilt images.** `--pull` uses images from a GitHub container registry that is private for now. Without access, leave out `--pull` and the installer builds from source ([`--pull`](docs/self-hosting.md#--pull-prebuilt-images)).
- **Quantum-safe claims.** Magnet makes none. Some connections, such as the bundled Postgres link on Compose, offer a hybrid key exchange. Certificates and signatures stay classical everywhere. See [PQC status](docs/security/pqc-status.md).
- **License.** [PolyForm Noncommercial License 1.0.0](LICENSE). Commercial use by or for a for-profit company needs a commercial license, after a free 30-day evaluation. Small companies can ask for a free license, granted at the licensor's discretion ([COMMERCIAL.md](COMMERCIAL.md)).

## Prerequisites

- Node 24 and pnpm 12 (`packageManager` pins 12.18.0)
- Rust through rustup (`rust-toolchain.toml` pins 1.100.0, and rustup installs it on first use)
- Docker with Compose (`pnpm infra:up` needs it)
- `openssl` on PATH (`pnpm dev:all` needs it)

## Quick start

1. `cp .env.example .env`
2. Fill in `.env`. `COMPUTER_TICKET_SECRET` needs at least 32 characters: `openssl rand -hex 32`. Use the example values in [Environment file](docs/development.md#environment-file). `pnpm dev:all` lists any required key that is missing or empty.
3. `pnpm install`
4. `pnpm infra:up`
5. `pnpm dev:all`
6. Open http://localhost:5173 and register.
7. Get the account approved: [Sign-in and approval](docs/development.md#sign-in-and-approval).
8. Connect a model provider. There are no operator keys, so each user connects their own: [Model credentials](docs/development.md#model-credentials).
9. The first sign-in creates your first agent ([First agent](docs/development.md#first-agent)). Send it a message.

Service ports are listed in [docs/development.md](docs/development.md#ports).

## Commands

```sh
pnpm lint
pnpm test
pnpm typecheck
pnpm --filter @magnet/platform-api dev
```

## Repo layout

| Path            | Contents                                                             |
| --------------- | -------------------------------------------------------------------- |
| `services/`     | TypeScript backend services                                          |
| `apps/`         | Frontend apps (`web-app` PWA)                                        |
| `packages/`     | Shared TypeScript packages                                           |
| `crates/`       | Shared Rust crates and the devflow repo helper CLI                   |
| `proto/`        | Protobuf contracts                                                   |
| `db/migrations` | Postgres migrations                                                  |
| `deploy/`       | Service manifest, Dockerfiles, Helm chart                            |
| `infra/`        | Dev stack configs, infrastructure tests and `infra/tofu/` (OpenTofu) |
| `scripts/`      | Repo scripts: `dev:all`, deploy generation, the merge gate           |
| `docs/`         | Documentation                                                        |
| `agent-vm/`     | Files for the agent VM (desktop session, vm-daemon unit)             |

## Integration tests

Tests that need Postgres, MinIO or the Temporal test server run apart from `pnpm test`:

1. Copy `.env.example` to `.env` and fill it in.
2. `pnpm infra:up`
3. `set -a; . ./.env; set +a`
4. `export DATABASE_URL=postgres://magnet:$MAGNET_DB_PASSWORD@localhost:5432/magnet`
5. `pnpm test:integration`

Before merging, run `pnpm gate --pr <n>`. See [merge gate](docs/conventions/merge-gate.md) and
[docs/testing.md](docs/testing.md).

## Self-hosting

Docker Compose is for development and single-user, loopback-only use. It is not supported for
internet-facing or multi-user use. The `spire-agent` service mounts the Docker socket, which is root on
the host. The single-server installer under [Try it](#try-it-self-host) is a preview. It has run on a
real host, but is not yet broadly tested. The Helm chart has no recorded install on a real cluster either. See [What is supported](#what-is-supported).

When upgrading, run `infra/policy-upgrade/check-null-grant-actions.sql` after the migrations and
before policy-guard serves traffic. See [docs/self-hosting.md](docs/self-hosting.md).

## Documentation

- [Development](docs/development.md): run the stack, connectors, migrations, Rust and protobuf
- [Self-hosting](docs/self-hosting.md): Docker Compose, Kubernetes and upgrades
- [Testing](docs/testing.md): integration tests and CI
- [Infrastructure](docs/infrastructure.md): deploy manifest, OpenTofu and Helm
- [Architecture](docs/architecture/overview.md)
- [Glossary](docs/domain/glossary.md)
- [API reference](docs/reference/api.md)
- [Merge gate](docs/conventions/merge-gate.md)
- [Outside contributions](docs/conventions/outside-contributions.md): how a pull request from outside is checked
- [Connect a vendor's MCP server](docs/connectors.md)
- [License key](docs/license.md)
- [Release notes](docs/release-notes.md)

## Contributing

Issues and discussions are open to everyone: bug reports, feature requests, questions and ideas. We
take pull requests only from collaborators, and a collaborator's pull request is reviewed only after
its author has agreed to the contributor agreement. Read [CONTRIBUTING.md](CONTRIBUTING.md) before
you start. Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

Magnet is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE). It is free
for noncommercial use. Commercial use needs a paid license: see [COMMERCIAL.md](COMMERCIAL.md) for
who needs one, the free evaluation and the free license for small companies.

The [NOTICE](NOTICE) file carries the required copyright line. Third-party components keep their own
licenses. To report a vulnerability, see [SECURITY.md](SECURITY.md).
