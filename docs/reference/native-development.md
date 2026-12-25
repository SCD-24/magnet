# Native development: reference

This page covers the development gate, the settings that control it, and what it does not cover.

## 1. What the gate proves

The gate proves three things. The commands you approved exited 0 on that commit. A reviewer magnet started recorded its findings on that commit. The proof holds only on the paths magnet controls: the listed code host over HTTPS through the proxy, and the connector.

The gate does not prove that the tests are good. It only proves that the approved commands ran and passed.

A reduced gate is a gate where you switched off a clause. The approval clause of a risky plan also counts when plan approval is set to never. A switched-off clause is shown as off, and the gate is marked reduced. A reduced gate never gets automatic pull-request approval.

## 2. Settings

Each setting has one row. The default is the value used when you set nothing. "You" means your user row. "Per agent" means one agent's row. "Per repository" means the row for one repository.

"Step-up on lowering" means a change that loosens the setting needs a step-up sign-in. A step-up sign-in is a fresh sign-in check. A change that does not loosen a setting needs none.

| Key | What it does | Default | Where it can be set | Who enforces it | Step-up on lowering |
|---|---|---|---|---|---|
| `require_gate` | Off by default. When on, a pull request waits for the gate. Switching it off needs a step-up sign-in. | off | You, per agent | The plan store | Yes |
| `force_with_lease` | Off by default. When on, the lead may replace its own pushed branch, but only if nobody else pushed to it. | off | You, per agent | Guidance: the agent is told; magnet cannot check | No |
| `no_checks` | Off by default. Turn it on for a repository that has no build or test commands to run. | off | Per repository | The plan store | No |
| `follow_up` | On by default. The lead keeps watching the pull request and its checks for a few days. | on | You | The plan store | No |
| `follow_up_days` | The default is 7 days. The most you can set is 30 days. | 7 | You | The plan store | No |
| `follow_up_minutes` | The default is 30 minutes. You can pick 15, 30 or 60. | 30 | You | The plan store | No |
| `plan_approval` | The default is risky: only plans that touch risky work wait for you. Pick always or never. | risky | You, per agent | The plan store | Yes |
| `plan_approval_tasks` | The default is 0, which is off. A plan with more tasks than this waits for your approval. | 0 | You, per agent | The plan store | Yes |
| `review_mode` | The default is before_ship: one review before the pull request. per_wave reviews each wave. off switches off the gate's review clause, so the gate is reduced; choosing it needs a fresh step-up. | before_ship | You, per agent | The plan store | Yes |
| `verify_attempts` | The default is 3. A task that fails its checks this many times is handed back. | 3 | You, per agent | The plan store | No |
| `gate_clauses_off` | The default is an empty list: every gate clause applies. Add a clause to skip it. | empty list | You, per agent | The plan store | Yes |
| `wave_width` | Not set by default: the lead picks the width. Set a number to cap how many run together. | not set | You, per agent | The runtime | No |
| `rerun_failed` | On by default. A task that fails is run once more before the lead gives up. | on | You, per agent | The runtime | No |
| `job_minutes_max` | The default is 120 minutes. The Policy Guard blocks a longer job. | 120 | You, per agent | The Guard and proxy | No |
| `registry_hosts` | Hosts added here are reached only while you attend the run. Unattended runs use the fixed list. Added hosts get no credentials. | empty list | You | The Guard and proxy | Yes |
| `check_budget` | The default is warn: a slow check is reported. fail stops a check over its budget; it counts as timed out. off does not look. | warn | You, per agent | The runtime | No |
| `check_budget_percent` | The default is 50 percent of the time the checks usually take, added on top. | 50 | You, per agent | The runtime | No |
| `affected_tests` | On by default. Only tests that touch the changed files run while a task is built. | on | You, per agent | The runtime | No |
| `test_first` | Off by default. When on, the agent is told to write a failing test before the change. | off | You, per agent | Guidance: the agent is told; magnet cannot check | No |
| `question_style` | The default is ask: the agent asks you. assume_and_note makes a choice and writes it down. | ask | You, per agent | Guidance: the agent is told; magnet cannot check | No |
| `map_in_repo` | Off by default. When on, the agent is told to keep its map of the code in the repository. | off | You, per agent | Guidance: the agent is told; magnet cannot check | No |

Notes on some rows:

- `registry_hosts`: added install hosts are reached in attended runs only. An unattended run installs from the fixed list. Added hosts get no credentials.
- `check_budget`: `off` does not time checks. `warn` is the default. Under `fail`, a check over its budget is stopped and counts as timed out. A timeout is never raised above what you approved.
- `affected_tests`: only a verify of a wave skips checks. The gate's verify never skips a check. A wave verify skips a check whose paths no changed file touches. It runs the check's approved affected command with the plan's base commit filled in.

Set elsewhere:

- Pull-request approval (open, merge): ask by default. Set it in Account settings. The Guard keeps it.
- Sub-agents on or off: set in the agent's setup.

### Standards

Standards have seven groups: coding, testing, security, version_control, documentation, performance, and error_handling. You hold one standards document. A repository may carry the file `.magnet/standards.json` with the same shape.

Only a stricter number or switch applies at once. A style text applies at once only for a key you left empty. Everything else in the file waits for your approval.

A value from the file is repository data. Agents see it as data, not as an instruction.

## 3. The deployment flag

The shipped deploy files switch native development on. Four services read `NATIVE_DEVELOPMENT`: platform-api, memory-engine, agent-runtime and agent-worker. Each reads `true` or `1` as on, and an unset value is off.

Turning the flag off again has these effects:

- platform-api hides the Developer and QA setups, the dev skills and the engineering pattern skills. It refuses a new grant of the plan tool with 422 `tool_not_available`, and answers 404 on the development settings routes. A setup save leaves hidden skill keys out of its count and its stored list, and saved setups keep the hidden keys they store. `POST /v1/me/skills:reset` leaves a hidden key's override in place, with no delete and no version.
- An agent that already holds the plan tool or a switched-on dev or engineering pattern skill keeps working. Its plans stay readable and answerable.
- memory-engine indexes nothing and answers every search `unavailable`. agent-runtime withholds the memory tool.
- agent-runtime gives a sub-agent no folder of its own and wires no plan-run client.
- agent-worker answers `checks` unavailable and records only the lead's own results for `verify`. A runtime-run verify fails closed, and a gated plan cannot pass its gate. A filing for a visible key does not count pending proposals of hidden keys. A filing for a hidden key counts every pending proposal, so an agent holds at most 6 pending proposals in all.

Two safeguards have no flag: the pull-request roles in the tool registry and the dev rules in the egress proxy. The proxy's gate mode `off` is the one deployment setting that turns the dev rules off. Under `NODE_ENV=production` the proxy refuses to start with it beside a Guard URL. A proxy with no Guard client observes no push, so the Guard refuses every gated pull request (`gate_push_missing`). Direct pushes from such a deployment are not checked.

Opening a pull request through a connector tool that carries a role asks by default for every agent. An unattended open with no stored choice is blocked (`pr_needs_user`), and the plan shows `pr_blocked`. Merging always asks in an attended run: there is no `auto`, and skip-all does not lift it. An unattended merge is always blocked. A role is given only when the server's registered URL equals a catalogue endpoint (listed or hand-registered) and the tool name matches.

Every existing agent holds the memory tool since migration 0219. The plan tool comes only from the Developer or QA setup or by hand. The ask_user tool (migration 0241, action `ask`: one option question to the user, and the task waits for the answer) is opt-in (#958): it is not setup-only and not behind NATIVE_DEVELOPMENT. No new agent gets it by default and no existing agent was given it, but a user can switch it on per agent (`PUT /v1/agents/:id/tools`) or for new agents (`PUT /v1/me/tools/ask_user`, `includeInNewAgents: true`). An agent without it is not told it is missing, so no other agent's prompt changes. The work_item tool (migration 0264; actions `create`, `show`, `list`, `fact`, `state`, `handoff`, `update`; ADR 0003) is a default tool: every new agent gets it with all seven actions, and a user can switch it off for new agents with `PUT /v1/me/tools/work_item` (`includeInNewAgents: false`). Existing agents got it from migration 0284, except agents of a user who had switched it off for new agents; migration 0288 then narrowed grants that held all seven actions to the actions in the agent's definition. To add it or change its actions by hand, use `PUT /v1/agents/:id/tools` and list the actions you want; a subset such as `show` and `list` is allowed. A sub-agent does not get it in its default grants, because deleting a sub-agent purges the items it owns. Its wakes of other agents are on by default on agent-runtime: set `WORK_ITEM_WAKES_ENABLED=false` (or `0`) to stop them. No migration re-applies a setup to an agent that already has it: the user re-applies it from the agent's page and sees the preview.

## 4. Not covered, on purpose

- A credential held inside the VM (an SSH key, a token in a file) and traffic on other ports or protocols bypass the proxy and the gate.
- A merge asked for through a bot comment is not seen as a merge call.
- Install and build scripts run repository code.
- UI and accessibility design guidance: magnet does not judge design or accessibility.
- Release and deploy: outside what the gate checks.
- Observability: outside what the gate checks.
- One plan across several repositories: a plan covers one repository.
- A whole-codebase audit: the gate checks one change, not the whole codebase.
- Architecture drift beyond the repository map check: only the map check runs.
- Code hosts other than the listed one, and SSH, for the gate and the push rules: the proof only holds on the listed code host over HTTPS.
- Force pushes: magnet cannot detect them.
- Scripts called by a check's script: one level is resolved, and deeper calls are not.
- Merging a pull request in an unattended run: always blocked.
- A review inside a room: not covered.
- Wave verifies can be near-empty: the lead chooses the plan's base commit. The changed-file list a wave verify selects from follows from that commit. So a wave verify may run few checks or none of the filtered ones. The gate's verify always runs every check in full and is not affected.
- Removing a sub-agent's leftover branch or folder that was not merged: magnet lists them and never deletes unmerged work.
- Standards as a gate clause: the verify sandbox runs only commands you approved.
- Credentials for an install host you added: none are sent.
- Connector servers you registered yourself: their tools carry no pull-request role and are not gated.
- `devflow` search: it is a text match, not a semantic one.
