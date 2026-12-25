<div align="center">

<img src="apps/web-app/public/brand/logo-mark.svg" alt="Magnet logo" width="96" height="96">

# Magnet

**A workspace for AI teammates.** Run agents on sandboxed VMs, each on the model you choose, with a separate policy service that checks every tool call and, by default, asks you before risky ones.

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

### Also in the app

- **Decision records.** An agent with the Decisions tool can record what you agree in a thread. The text is kept word for word when earlier messages are summarised, and you can read the list in the thread. The tool is off by default. You can include it for new agents on the Tools page in Settings; it has no per-agent switch ([design](docs/architecture/adr/0004-decision-records-and-compaction.md)).
- **Lessons.** Agents can learn from how their own tool calls went. Lessons are off until you turn them on, and you can browse, pin and edit them in Settings ([what a lesson is](docs/domain/glossary.md#lesson)).
- **Retrieval.** Agents can search their memory, older conversation, shared files and skills. Search is by keyword until you turn on search by meaning under Search and memory in Settings. You can also pin documents to an agent.
- **Plans.** An agent with the plan tool, for example one with the Developer setup, keeps a plan with tasks and checks, shown in its Plans tab ([plans and checks](docs/reference/native-development.md)).
- **Shared files.** A Shared files page holds the folder your agents share. You can upload, open, edit, move and delete files there ([the shared folder](docs/architecture/agent-computer.md#6-shared-layout-permissions-and-audit)).
- **Secrets in routines.** You can let routines use a stored secret in their commands, one secret at a time. Turning that on needs you to confirm it is you, and Settings shows when routines used it ([limits on unattended runs](docs/architecture/routines.md#limits-on-unattended-runs)).
- **Questions.** An agent can pause a task and ask you a question with options, in a chat or room where you started the task. It is off until you switch it on in the agent's Overview tab ([details](docs/release-notes.md#agents-can-ask-you-a-question-with-options-opt-in-958)).
- **Sub-agents.** An agent can start sub-agents for parts of a task, and you can follow them in the thread. The agent's setup decides whether it may.
- **Usage.** The Usage page in Settings shows model calls, tokens and cost across your agents.

Magnet is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE). Commercial use needs a license: see [COMMERCIAL.md](COMMERCIAL.md).

## How Magnet compares

Magnet is a team of agents on a server you own. Each user connects their own model keys. An agent's shell, files and browser run in a microVM with no network card, where the host has KVM. A policy service outside the agents decides what they may do and what they must ask you first. Three other products are close enough that people weigh them against Magnet: [OpenClaw](https://github.com/openclaw/openclaw) and [OpenBot](https://github.com/CopilotKit/openbot), which you also host yourself, and [Grok Bot](https://docs.grok.com/grok-bot/faq), which is hosted for you.

The other three columns come from each project's own README, docs and website, read on 11 December 2026. We did not run any of them, and they change often, so check them before you decide.

|                         | Magnet                                                                                                                                                                        | OpenClaw                                                                                                          | OpenBot                                                                                                                                                    | Grok Bot                                                                                                          |
| :---------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| Made for                | One person with a team of agents. A small group needs a licence lease, because a server allows one account without one                                                        | One person, or a group of people who trust each other and share one gateway                                       | Teams and companies that want one governed workspace for bots, including agents they already run. There is a personal edition too                          | Individuals and teams who want hosted always-on agents                                                            |
| Who pays for the models | You. Each user connects their own keys at each provider. There is no operator key                                                                                             | You, with your own keys or your own Claude or ChatGPT subscription login                                          | On your own install you pay the providers directly, with keys set for the deployment. The personal edition uses your own keys                              | Included in an X or Grok subscription, with a weekly usage pool                                                   |
| Model choice            | Anthropic, OpenAI, OpenRouter and Gemini, chosen per agent. No supported local models                                                                                         | Many hosted providers, and local runtimes such as Ollama                                                          | OpenAI, Claude and Gemini, and open models through an OpenAI-compatible endpoint. Admins choose which models Bots use                                      | Grok Bot picks the model for each task. There is no model picker                                                  |
| Agents working together | Rooms of up to 8 agents with a lead. Delegation, routines, skills and work items                                                                                              | Several separate agents in one gateway, with message routing, sub-agents, scheduled jobs and skills               | A Bot has a list of agents it hands work to. Routines. Any AG-UI endpoint can be a Bot                                                                     | Group chats of Bots and people. The Bots decide who answers and hand work to each other. Routines                 |
| Agent computer          | A Firecracker microVM per user, with a separate Linux user per agent. An agent can have its own VM. Needs KVM on x86-64                                                       | Your own machine by default. Sandboxes such as Docker are off until you turn them on                              | A container, shared or one per person depending on how you deploy it. Daytona, E2B and Modal can be plugged in                                             | One cloud computer per user, shared by that user's Bots                                                           |
| Network access          | The VM has no network card. Its traffic leaves through a proxy, and a host you have not allowed asks you first. The main package registries are allowed without asking        | Tools on your own machine use its network. A Docker sandbox, once on, has no network by default                   | A filter proxy per computer, with allowlist modes                                                                                                          | Any site by default. Allowlists are an Enterprise feature, and its docs call them best effort                     |
| Approvals               | On by default, decided by a separate policy service. Approving an irreversible or spending action needs a fresh security-key or passkey check                                 | Approval exists for shell commands. Asking is off by default                                                      | Sending, sharing, posting, deleting and paying ask by default, and you can allow each for good. Rules are enforced at a server gateway, with an audit log  | A second model reviews risky actions, on by default. Approvals from unattended work expire after about 30 minutes |
| Secrets                 | Agents use secrets by name. Model keys never leave the model gateway, and a separate proxy adds other keys to outgoing requests                                               | Keys sit in local files or config that the agent may be able to read. Secret references are opt-in                | Model credentials are encrypted. Saved logins sit in a vault that Bots cannot read                                                                         | Logins are filled from a vault, a password manager or a secure form without the Bot seeing the values             |
| Spend limits            | A daily and a monthly cap per agent, on by default                                                                                                                            | We found no per-agent cap in its docs                                                                             | Its website lists spend controls per Bot and per person. Its repo docs describe none. Unattended runs stop after 100 steps                                 | Its docs say there is no separate cap for Bots. Usage controls are per account                                    |
| Where it runs           | Your own Linux server, installed with `deploy/install.sh` (preview). No hosted version                                                                                        | Your own Mac, Linux or Windows machine                                                                            | Docker or Kubernetes on your own machines, or desktop apps for Mac and Windows. Hosted deployments are in early access                                     | The vendor's cloud                                                                                                |
| Where you chat          | A web app that works on a phone. Slack, Teams, email and SMS adapters exist in code, but the installer sets none of them up, and no run against the live services is recorded | WhatsApp, Telegram, Slack, Discord, Teams, iMessage and more than 20 others. Companion apps for desktop and phone | Web, desktop, iPhone and Android apps. Slack and Teams are in early access                                                                                 | Desktop, iOS and Android apps, X, Slack and Teams. Bots can join meetings on some plans                           |
| Code and licence        | Source-available, [PolyForm Noncommercial](LICENSE). Commercial use needs a [licence](COMMERCIAL.md)                                                                          | MIT, run by the OpenClaw Foundation                                                                               | The app is MIT. Its memory and governance layer needs a separate licence: free for local personal use and for evaluation, a production licence beyond that | Hosted service. We found no public source code                                                                    |

**Why choose Magnet**

Magnet leans cautious. It is not the easiest to set up and not the best connected, and its defaults ask often.

- **The agent's computer has no network card.** On a host with KVM, an agent's shell, files and browser run in a Firecracker microVM. Its traffic leaves through a proxy, and a host you have not allowed asks you first, on each run. The main package registries are allowed without asking. OpenClaw runs tools on your own machine until you turn a sandbox on, and a Grok Bot computer can reach any site by default.
- **The rules sit outside the agent.** A separate policy service decides every tool call, so an agent that a web page has tricked cannot skip it. By default it asks before the delete tools, system package installs, hosts you have not allowed and every non-read action of a tool you add. After an agent has read outside content, more of its later writes ask. OpenBot also enforces rules at a server gateway. OpenClaw's command approval is off by default. Grok Bot reviews risky actions with a second model, and its docs advise pairing that with network and connector rules. Magnet also uses a model as one check, but that check can only make a decision stricter. You can turn asking off in Magnet, behind a passkey check.
- **Careful when nobody is watching.** A routine cannot spend money, take an action classed as irreversible or reach a host you have not allowed. In a routine, an approval nobody answers expires after 24 hours and the task fails. The riskiest approvals need a security key or passkey, and they cannot be approved from a chat app.
- **Spend caps from the first run.** Each agent has a daily and a monthly cap on model spend, 10 and 100 US dollars unless you change them. Once a cap is reached, the task stops at its next step. Limits on how often agents may wake and message each other are built in. We found no per-agent cap in OpenClaw's or Grok Bot's docs. OpenBot's website lists per-Bot spend controls, which we could not check.
- **Agents do not hold your keys.** An agent names a secret and never gets its value. Model keys stay inside the model gateway. For calls to outside tools, a separate proxy adds the key, and only with a single-use token the policy service signed for that request. Inside the agent's computer the rule is looser: a key is added to the requests that agent sends to the key's host, and website logins live in the agent's browser profile.
- **A team with structure.** A room has a lead, and a plain message that names no one goes to the lead. Agents hand work to each other, keep work items and run routines.
- **Your server, your keys, your models.** Messages, files, memory and secrets are stored in the database, file store and vault of your own install, at home or on a rented server with KVM. What an agent sends to a model goes to the provider you chose. By default Magnet sends no telemetry. A licence lease and a usage report are off until you set them up ([docs/license.md](docs/license.md)). You pay your providers directly and pick the provider per agent. OpenClaw also lets you choose per agent, and Grok Bot picks the model for you.

**Where the others are ahead**

- **Maturity.** Both Magnet installs are previews, and each has run end to end on one real host. OpenClaw is far more widely used, and OpenBot and Grok Bot have companies behind them.
- **Setup.** Grok Bot is hosted, so there is no server to run. OpenClaw installs on a Mac, Windows or Linux machine, and OpenBot has desktop apps. Magnet needs a Linux server, and agent computers need KVM on x86-64. Without KVM agents get no computer tools. On a cloud server KVM means nested virtualisation or bare metal, and we have no record of an install on one.
- **Fewer questions.** Magnet's defaults ask often. An agent's visit to a website you have not allowed asks, for example. OpenClaw asks about shell commands only if you turn that on.
- **Apps and chat.** All three have desktop and phone apps. OpenClaw talks to you in the chat apps you already use, and Grok Bot can join meetings. Magnet's own app is the web app. The installer sets up none of its Slack, Teams, email and SMS adapters, and no run against the live services is recorded.
- **Local models.** OpenClaw runs local runtimes such as Ollama, and OpenBot takes any OpenAI-compatible endpoint. Magnet has no supported way to use a model you run yourself. Open-weight models are reachable through hosted providers such as OpenRouter.
- **Company features.** OpenBot and Grok Bot have company sign-in, roles and admin controls. Magnet has an admin role that approves new accounts and manages the licence. It has no organizations, team roles or company sign-in.
- **Sharing a server.** Each Magnet user has their own VM, their own secrets path and row-level rules in the database. But the Compose install is a preview with known weak spots ([What is supported](#what-is-supported)), so do not share it with people you do not trust. OpenClaw's docs say the same of one gateway and advise a separate gateway per trust group. Grok Bot gives each user a separate computer.
- **Seeing what happened.** Magnet records the policy decisions on tool calls, but the web app has no audit page for them yet: its admin Activity section lists only account approvals and rejections. OpenBot has an audit page.
- **Bringing your own agent.** OpenBot connects agents built with other frameworks, and OpenClaw can drive tools such as Claude Code. Magnet lets you add remote MCP servers, but it cannot bring in outside agents.
- **Licence.** OpenClaw is MIT, so a company can use it for free. Magnet is free for noncommercial use, with a 30-day evaluation for companies ([COMMERCIAL.md](COMMERCIAL.md)), and a server without a licence lease allows one account ([docs/license.md](docs/license.md)).

Hermes Agent, Multica and AgentTeams are also in this space. We have not compared them.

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
- KVM (`/dev/kvm`) and the agent VM image for agent computers. This install does not build the image: build it with `pnpm vm:image:dev` ([computer-runtime](docs/self-hosting.md#computer-runtime)), which needs Node 24.5 or newer, pnpm, `fakeroot`, e2fsprogs and the `.env` the installer writes. Without them pass `--no-kvm`: the rest runs, agents get no computer tools.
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

- Node 24.5 or newer and pnpm 12 (`packageManager` pins 12.18.0)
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
| `services/`     | Backend services: 11 TypeScript, 5 Rust                              |
| `apps/`         | Frontend apps (`web-app` PWA)                                        |
| `packages/`     | Shared TypeScript packages                                           |
| `crates/`       | Shared Rust crates and the devflow repo helper CLI                   |
| `proto/`        | Protobuf contracts                                                   |
| `db/migrations` | Postgres migrations                                                  |
| `deploy/`       | Service manifest, Dockerfiles, Helm chart                            |
| `infra/`        | Dev stack configs, infrastructure tests and `infra/tofu/` (OpenTofu) |
| `scripts/`      | Repo scripts: `dev:all`, deploy generation, the merge gate           |
| `docs/`         | Documentation                                                        |
| `agent-vm/`     | Files for the agent VM (desktop session, `open-browser`, vm-daemon)  |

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
