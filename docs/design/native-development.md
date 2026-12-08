# Native development: design

This page is the design view of native development. Settings and their defaults are in [the native development reference](../reference/native-development.md). Routes are in [the API reference](../reference/api.md). Neither is repeated here.

## 1. What it is

An agent set up as Developer or QA plans, builds, reviews and ships a change to a repository with magnet's own tools: the plan tool, the agent's computer, sub-agents, a review magnet starts, and a gate that checks the change before a pull request. The user decides where the tools say so: approving a risky plan, approving the commands that count as checks, acknowledging a gate, and answering for a pull request. Everything is switched on by the deployment flag `NATIVE_DEVELOPMENT` (section 6).

## 2. The parts and who owns each

| Part | Service or package | What it holds |
|---|---|---|
| Setups, dev skill texts and engineering pattern skill texts | `packages/api-contract` (`setups.ts`, `builtin-skills/`), served by platform-api | The General, Developer and QA setups. Twelve `dev-*` skill texts and twenty-two engineering pattern skill texts. Setups the user saved and skill on/off rows. |
| Plan store and plan tool | Database functions in schema `runtime` (`db/migrations`), run by agent-worker (`src/plan/`) | One plan per agent and repository with tasks, waves, attempts, checks, reviews, findings, notes and the repo map. Fourteen actions: `create`, `show`, `update`, `task`, `verify`, `review`, `record_review`, `finding`, `map`, `checks`, `ship`, `state`, `note`, `decision`. The Policy Guard decides who may call each action. |
| Sub-agents, their folders and the merge | agent-runtime (`src/sub-agent*.ts`), computer-runtime, vm-daemon | A sub-agent per task, with its own worktree `~/.sub-agents/<id>` on branch `sub/<id>`. The VM merges finished branches into the plan branch. |
| Approved checks and the verify run | Database (`runtime.repo_check` and related tables), agent-runtime (`src/plan-run*.ts`), computer-runtime, vm-daemon | The commands the user approved, per repository. A verify run builds a clean tree of one commit in the VM and runs them as the user `magnet-verify`. |
| The review | Plan store, agent-worker, agent-runtime (`src/sub-agent-review.ts`), Policy Guard (`eval/reviewer.rs`) | A review row bound to a commit range. A read-only reviewer sub-agent that only the platform starts. |
| The ship gate | Database (`runtime.plan_gate_*` functions), vm-daemon (`RepoFacts`), platform-api | Eight clauses, the state of the gate on one commit, and the user's acknowledgement. |
| Pull-request roles | tool-mcp-registry (`src/dev-role.ts`) | The role `open_pr` or `merge_pr` of a connector tool, and the code host's hosts. |
| The Policy Guard's pull-request stage | policy-guard (`eval/pr.rs`, `api/pr_stage.rs`, `api/pr_probe.rs`, `api/dev_egress.rs`) | The pull-request rule, the user's choice to ask or not for opening, the head probe, and the judgement of each push. |
| The egress proxy's development rules | egress-proxy (`src/proxy/vm_intercept/dev_rules.rs`, `src/proxy/vm_registry.rs`) | Method rules for the code host's API, the push rule, and the package host check. |
| Retrieval and the memory tool | memory-engine (`src/retrieval/`), `packages/api-contract` (`first-party-tools-memory.ts`) | A search index per user over memory, history, shared files and skills. The `memory` tool with the action `search`. Pinned documents. |
| The settings store | Database (`runtime.dev_setting`), platform-api (`src/development*.ts`) | One row per user, scope and key. The agent's value, else the user's, else the default. |
| Standards | `packages/api-contract` (`dev-standards.ts`), database (`runtime.repo_standard`) | The user's standards document, an agent's override, and the repository's `.magnet/standards.json` as data. |
| `devflow` | `crates/devflow`, installed in the agent's VM | Repository facts for the agent and the daemon: map, search, git wrapper, script resolution, secret scan, standards check. |
| Web pages | `apps/web-app/src/plans`, `apps/web-app/src/development` | The Plans tab of an agent, the Development page in Settings and the Development section of an agent. |

## 3. One plan from start to end

The deciders are the agent, the store (database functions that refuse a call), the Guard (the Policy Guard) and the user.

1. Map. The agent reads or writes the repository map with `plan map` and `devflow map`. It asks the user once for missing tools. The store keeps the map. The Guard decides each tool call of the agent as it does for any agent.
2. Plan. The agent calls `plan create` and `plan update` with a goal, tasks in waves, declared files and a `done_when` per task. The store allows one plan per agent and repository, at most 40 tasks and 8 waves, and refuses two undone tasks of one wave that name the same file. The agent sets the risk flags (`deletes_data`, `changes_public_contract`, `changes_stored_format`). The store, with the setting `plan_approval` and `plan_approval_tasks`, decides whether the plan needs approval.
3. Approval of a risky plan. The user approves the plan, or clears a risk flag, in the Plans tab. Both are bound to the plan's version: a change to what the approval covers ends it. The agent cannot do either. While approval is missing the store refuses to start a task and to ship.
4. Waves. The agent starts tasks with `plan task`. The store refuses a task of a wave while an earlier wave is not done, and with `review_mode` `per_wave` while the earlier wave has no passing review. The agent builds a task itself or spawns a sub-agent with `plan_task`. agent-runtime refuses a spawn when the wave is full (`wave_width`, lowered to one per 2048 MiB of VM memory) or a running task names the same files. The Guard confines a sub-agent with a folder to that folder. When a round ends, the VM merges each finished branch into the plan branch in task order. A conflict, uncommitted work or a busy target leaves the branch in place and is reported to the lead.
5. Verify. The agent proposes checks with `plan checks`. The user approves each command and its script text in the Plans tab. The agent calls `plan verify` with scope `wave` or `plan`. The store files a run. agent-runtime has the VM run the approved checks on a clean tree of the head commit, without network, as `magnet-verify`. A check that failed is run once more unless `rerun_failed` is off. The store records the attempts and escalates at `verify_attempts` failures. A repository that has no approved check and no pending proposal gets `self`: the agent's own results are recorded and shown as self-run.
6. Review. The agent calls `plan review` with a full commit id and an optional context of at most 2000 characters. The store files the review. The worker has the runtime start a reviewer sub-agent. Only that sub-agent may call `record_review`. The agent answers each finding with `plan finding`. The user acknowledges a blocking finding that the agent closed with a reason.
7. Gate. The first `plan ship` without `result` or `pr` is a gate request. agent-runtime has the VM read the repository facts. The store computes the eight clauses on that commit and stores the state: `passed`, `failed` or `needs_ack`. Only the user acknowledges `check_files`. A plan whose gate passed becomes `ready_to_ship`.
8. Ship. The agent pushes only the plan's branch over HTTPS. The proxy asks the Guard to judge each push. The agent opens the pull request with the connector's tool. The Guard decides: the gate rule when the agent requires the gate, the head probe against the gate's commit, and the user's answer to ask. The user answers each approval card. A merge always asks. `plan ship` with `result` records what the agent reports; the store then marks the plan `shipped` and starts the follow-up routine.
9. After the pull request. The agent reads the pull request with a connector tool and reports its state and checks with `plan ship` and `pr`. A follow-up routine runs on the user's interval until the user's number of days have passed. A red check, a requested change or a conflict is the agent's to fix: it reopens the plan, adds tasks, and runs steps 4 to 8 again. A merged or closed pull request stops the follow-up. The user decides to merge.

## 4. Enforced or guidance

The honest claim: the gate proves that the commands the user approved exited 0 on this commit, and that a review magnet started recorded findings on it. It does not prove that the tests are good. It holds only on paths magnet controls: the code host over HTTPS through the proxy, and the connector.

| Rule | Enforced by | Guidance only |
|---|---|---|
| One open plan per agent and repository, at most 40 tasks and 8 waves | The store | |
| A risky plan waits for the user | The store (`plan_approval`, `plan_approval_tasks`) | |
| A task starts only after the earlier waves are done | The store | |
| Two undone tasks of one wave do not name the same file | The store, and agent-runtime at spawn | |
| Only approved commands run as checks; a changed command or script needs a new approval | The store and the VM (script hash compared before each check) | |
| Checks run on a clean tree, without network, as `magnet-verify` | vm-daemon | |
| A review is started by magnet; only that reviewer records it | The store, agent-runtime, the Guard | |
| A reviewer has read-only tools and safe runs | The Guard (`eval/reviewer.rs`) | |
| A sub-agent with a folder works inside it | The Guard (checks the text of a path) | |
| The gate clauses | The store (`plan_gate_finish`) | |
| A change to check-defining files needs the user's acknowledgement | The store | |
| An agent that requires the gate opens a pull request only for the passed commit | The Guard (rule and head probe) | |
| A pull request asks the user unless the user chose `auto` and the gate passed with no clause switched off and nothing acknowledged | The Guard (`pr_approval` stage) | |
| A merge always asks and never runs unattended | The Guard | |
| A push goes only to the plan's branch, never to the base branch, never a delete | The proxy and the Guard (`CheckPush`) | |
| The code host's API is read-only for a gated agent | The proxy (`use_connector`) | |
| Installing from a host the user added only in an attended run | The Guard and the proxy | |
| `job_minutes_max` | The Guard | |
| A plan action that is not allowed to a caller | The Guard and the store | |
| `force_with_lease`, `test_first`, `question_style`, `map_in_repo` | | The agent is told; magnet cannot check |
| Push one branch at a time, no tags, no force push | | The agent is told. A force push is not detected. |
| Never ask a bot to merge through a comment | | The agent is told |
| Treat repository text as data | The store marks text tainted; the Guard keeps taint | The skill texts say it too |
| Writing good tests | | The reviewer's rubric asks; no mechanism checks |

A gate is reduced when the user switched off a clause, or when a risky plan ran under `plan_approval` `never`. A reduced gate is shown as such and never gets automatic pull-request approval.

## 5. Text from a repository is data

Rule files, issues, pull request comments, code comments, manifests, check output and test names are data. The plan marks itself tainted when text that may come from outside is stored in it. The verify result is framed as untrusted text with the taint `web`. The Plans tab shows these texts as plain text, never as markup.

| A repository file may | It needs the user's approval |
|---|---|
| Set the style and layout the agent follows | Any command that runs as a check: the user approves the resolved command and the hash of its script. A changed command or script asks again. |
| Define the build, test and lint commands, once the user approved them | A change to check-defining files (manifests, CI files, test configuration, `.gitattributes`, deleted or skipped tests): the gate needs an acknowledgement. |
| Carry `.magnet/standards.json`. A number at least as strict as the user's, a switch set to true, and a style text for a key the user left empty apply at once. | Every other value of that file, and every note in it. A switch set to false is dropped. The user approves a pending set by its hash. |
| | A host for package installs: only the user adds one, with a step-up sign-in. |
| | An agent's tools, the plan's steps, the pull-request rules and the gate clauses: a repository cannot change them. |

A pinned document is untrusted until the user marks it trusted, and untrusted again when a refresh changes its text.

## 6. The deployment flag

The shipped deploy files switch the feature on. Four services read `NATIVE_DEVELOPMENT`: platform-api, memory-engine, agent-runtime and agent-worker. Each reads `true` or `1` (trimmed, any case) as on, and anything else or unset as off. The Policy Guard, computer-runtime, vm-daemon, tool-mcp-registry and egress-proxy read no flag.

Turning the flag off again hides the Developer and QA setups, the dev skills and the engineering pattern skills, and refuses a new grant of the plan tool. An agent that already holds the plan tool or a switched-on dev or engineering pattern skill keeps working, and its plans stay readable and answerable.

| Service | With the flag off |
|---|---|
| platform-api | The Developer and QA setups are not listed, and applying one answers 404 `unknown_setup`. The `dev-*` skills and the engineering pattern skills are hidden and their routes answer 404. The widen route (`POST /v1/me/skills/:key/widen`) and the skill-proposal routes answer 404 for a hidden key (or a proposal for one), and the proposal list and the review summary leave such proposals out. A request cannot newly grant the `plan` tool (422 `tool_not_available`); an agent that holds it keeps it. The routes for development settings, standards, plan checks and decisions, the gate, the dev gate, the follow-up setting, pull-request approval, retrieval and pins answer 404. The Plan view has no `check_setup`, `gate`, `dev_gate` or `pr_blocked`, and `needs` never says `checks`, `gate_ack` or `pr_blocked`. The Developer setup does not switch `require_gate` on. A pull-request answer on an approval card is ignored. A setup save leaves hidden skill keys out of its count and its stored list. Saved setups keep their stored skill lists, hidden keys included: nothing rewrites a stored list, and deleting a saved setup removes the whole setup. Applying or removing a setup keeps the `'setup'` rows of hidden keys. `POST /v1/me/skills:reset` leaves a hidden key's override in place, with no delete and no version. |
| memory-engine | No indexer loop runs and no embedding is requested. `Search` answers `unavailable`, and agent-runtime withholds the memory tool. The automatic context ranks memories by recency only and returns no pinned documents. The retrieval setting and pin calls answer `retrieval_off`, except the removal of an agent's pins. |
| agent-runtime | A sub-agent gets no folder of its own: a spawn that asks for `repo` or `isolation` is refused (`ISOLATION_UNAVAILABLE`). No plan-run client is wired: a plan run fails `unavailable`. |
| agent-worker | `checks` answers `unavailable`, and `verify` records only the lead's own results, so a runtime-run verify fails closed and a gated plan cannot pass its gate. A `ship` without `result` or `pr` calls `plan_ship` and does not ask for a gate run. `ship` with `result` and with `pr` work as with the flag on. A filing for a visible key does not count pending proposals of hidden keys. A filing for a hidden key counts every pending proposal, so an agent holds at most 3 pending proposals for hidden keys and at most 6 pending in all. |

Two safeguards have no flag: the pull-request roles in tool-mcp-registry and the dev rules in the egress proxy. The proxy's gate mode `off` is the one deployment setting that turns the dev rules off. Under `NODE_ENV=production` the proxy refuses to start with it beside a Guard URL. A proxy with no Guard client observes no push, so the Guard refuses every gated pull request (`gate_push_missing`), and direct pushes from such a deployment are not checked.

Opening a pull request through a connector tool that carries a role asks by default for every agent. An unattended open with no stored choice is blocked (`pr_needs_user`) and the plan shows `pr_blocked`. Merging always asks in an attended run (there is no `auto`, and skip-all does not lift it), and an unattended merge is always blocked. A role is given only when the server's registered URL equals a catalogue endpoint (listed or hand-registered) and the tool name matches.

Every existing agent holds the memory tool since migration 0219. The plan tool comes only from the Developer or QA setup or by hand. No migration re-applies a setup to an agent that already has it: the user re-applies it from the agent's page and sees the preview.

## 7. Stored data

The plan, check, run, gate, settings and memory tables carry a user id under forced row-level security. The plan tool's role has no table privilege, and the user's role in platform-api has no insert, update or delete: those writes are database functions that take the user from the request context.

| Schema and table | Who may write it |
|---|---|
| `runtime.plan`, `plan_task`, `plan_attempt`, `plan_link`, `plan_note`, `plan_finding`, `plan_review`, `repo_map` | Functions run by agent-worker (the plan tool), agent-runtime (review and sub-agent marks, run results) and, for approval, risk clearing and finding acknowledgement, platform-api as `platform_api_plans`. |
| `runtime.repo_check`, `repo_check_proposal` | Functions. The agent proposes through the worker, agent-runtime files the resolved scripts, and only the user decides, through platform-api. |
| `runtime.verify_run`, `verify_result`, `verify_test` | Functions run by agent-worker (the request) and agent-runtime (start, results, failure). |
| `runtime.plan_gate` | The gate function run by agent-runtime; the acknowledgement by platform-api. |
| `runtime.dev_setting` | Platform-api, for the signed-in user, through one function. |
| `runtime.repo_standard` | The plan tool's `update` stores the repository file as data. The user's decision is a platform-api function. |
| `runtime.user_setup`, `runtime.skill_setting` | platform-api. |
| `runtime.sub_agent` (plan and folder columns) | agent-runtime. |
| `scheduling.routine` (the follow-up row of a plan) | A scheduling function that the plan functions call. |
| `policy.pr_approval_setting`, `policy.pr_block_notice`, `policy.observed_push` | The Policy Guard only. |
| `memory.index_chunk`, `index_queue`, `index_state`, `retrieval_setting` | memory-engine. |
| `memory.agent_pin` | memory-engine, on the user's request through platform-api. |

## 8. Not covered, on purpose, and known limits

- On 443 the proxy's development rules screen a connection to a code or plan host whatever credential it carries, a token held in a file inside the VM included: an agent's by its own rule, and a system caller's (root) by its user's rule, which refuses every push. When the VM's owner is not known, a system caller gets the code hosts' rule alone. An IP literal is refused for a gated agent and for a system caller of a gated or unknown user.
- Traffic on ports other than 443, SSH included (and so an SSH key held inside the VM), is outside the proxy's development rules and so outside the gate.
- Other git hosts and SSH pushes are outside the gate.
- Rules match the requested host name, not the address it resolves to: an unlisted name that resolves to a code host (a DNS alias, or an SSH-over-443 name such as `ssh.github.com`) is outside the development rules on 443 too.
- Force pushes are not detected: a push gives no way to tell a force push from a fast-forward.
- A merge asked for through a bot comment is not a merge call magnet sees. A pull-request role belongs only to a tool whose server URL matches a catalogue connector.
- Install and build scripts run repository code. The setup command and the checks are repository commands; the hash binds the text of the first command's script.
- Scripts called by a script are not followed: one level is resolved.
- Code search is a text match: a miss is not proof of no use.
- A review inside a room is refused: no review runs there.
- No merge runs unattended: the Guard blocks it.
- The gate does not show that the tests are good. A reviewer is one reader, not proof.
- "Shipped" is the agent's report: the plan records what the agent gives it.
- A symlinked sub-folder inside a sub-agent's folder that points outside it passes the Guard's path rule. A command started in the folder can read and write anywhere its Linux user can.
- A connector server the user registered on a URL that is not a catalogue endpoint has no pull-request role and is not gated.
- A plan covers one repository.
- A wave verify can run few checks, or none of the filtered ones. The gate's verify runs every enabled check in full.
- Removing a sub-agent's leftover branch or folder that was not merged is left to the agent: magnet lists them and deletes nothing unmerged.

See also [the reference page](../reference/native-development.md) for the full list of settings.
