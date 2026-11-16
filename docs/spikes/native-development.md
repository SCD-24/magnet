# Native software development for agents - program

Status: Set A1 is built (A1: this set). A real-VM test on the deployed image proved that PrivateNetwork,
its combination with the existing unit lock-downs, overlayfs and a separate network namespace all work;
a safe run must set PrivateTmp itself. Target repo: /mnt/projects/code/magnet (HEAD b8fb799a when
reviewed; latest migration 0171).

## Requirements (the owner's; all in scope)

R1 agents plan, build, review and ship code with no outside app. R2 the concepts of an outside
planning/build tool (skills, process, tools, prompts, playbooks, roles) rewritten for magnet,
efficient and correct. R3 nothing depends on one agent. R4 nothing shipped names or needs an
outside app. R5 the agent understands a project's architecture, also a brand-new one, and knows
what to change. R6 methodology, standards, style. R7 create, update, clean tests; dead code.
R8 CI and unit/integration/e2e efficiency: reuse, caching, resources; no rot. R9 an agent is set
up for its purpose; no unused load. R10 not prescriptive: settings with safe defaults; stated
case: a pull request needs approval by default; with skip-all-approvals on, magnet asks ONCE and
then follows the answer. R11 the whole thing is planned now; nothing is "later".

## Design rules that came out of the reviews

D-1 Honest claim: the gate proves "these user-approved commands exited 0 on this commit, and a
    reviewer that magnet started recorded findings on it". It cannot prove the tests are good.
    It holds only on paths magnet controls (GitHub over HTTPS through the proxy and connector).
D-2 Text from a repo (rule files, issues, PR comments, code comments, manifests) is data. It may
    set style, layout and build/test/lint commands only, and commands only after the user
    approved their resolved text.
D-3 Anything people do differently is a setting with a safe default (table in SET E).
D-4 Every tool has its full action list written once, with risk class, who may call it and the
    set that turns it on. An action that is not on yet answers `unavailable`.
D-5 All vm-daemon work ships in ONE image (SETS A1 and A2). computer-runtime checks a minimum image
    version per action and answers "restart your computer to update" on an older VM.
D-6 The model-behaviour risk is tested early: a working slice and a first trial after SET B.
D-7 Batch: every list-shaped action takes id lists; setup approvals are one card; scope
    questions are one message. A task fails at its 9th approval wait (MAX_APPROVAL_WAITS = 8),
    so the happy path must stay at or under 4.

## SET A1 - Foundations (items A1-A4, A7, A8)

A1 Split the three files at the 400-line limit before touching them: crates/token-verify/src/
   input.rs, services/vm-daemon/src/desktop/input.rs, and exec.rs as needed.
A2 Image: apt git, ripgrep, universal-ctags; build and ship `devflow`. Files: Dockerfile (apt,
   `-p vm-daemon -p devflow`, COPY, chmod, header comment), root Cargo.toml + Cargo.lock,
   infra/image-build.test.ts (git leaves the banned list; path-list pin ~:672),
   infra/agent-vm-environment.test.ts, agent-environment.ts (VM_BASE_COMMANDS, VM_NOT_INSTALLED),
   packages/api-contract/fixtures/vm-base-commands.json, agent-environment.test.ts,
   vm-daemon/tests/image.rs, environment-block.test.ts, both workflow path lists, SECRET_RULES
   text, apps/web-app SystemPage test. Minimum-image-version check in computer-runtime (D-5); the
   environment block lists only what the VM's image has.
A3 `devflow` (Rust crate crates/devflow; generic; no network; no plan state; stdout budget
   10,000 chars, `--limit/--offset`, full output to ~/.devflow/<repo-key>/logs/; exit 0 ok,
   1 findings, 2 usage, 3 prerequisite missing):
   doctor (git identity, toolchains the manifests need vs installed, hosts the manifests fetch
   from, memory/CPU/disk, stale index.lock, half merge; prints ONE batched ask list);
   map / map --check (facts from `git ls-files`; stale only when manifests, top folders or
   declared commands changed or a path named in the map is gone);
   find, tests-for (--orphans), impact (text match, says so, `--scope`); outline <file> and
   symbol <name> (ctags-backed, text fallback);
   git -- <args> (global config off, hooks/fsmonitor/pager/editor overridden; the skills use it
   for every git call except clone, fetch, push);
   worktrees (list; --prune removes only clean worktrees whose branch is merged);
   secrets <range> (pattern scan of a diff); standards check <file>... --rules <json> (counts
   file length, function length, nesting); ci-lint (workflow files: no dependency cache, no
   concurrency cancel, no path filters, duplicate jobs); test-dups (repeated setup blocks and
   test names by text hash).
A4 `files` tool reaches the VM home: a path starting `~/` is routed by computer-runtime through
   the existing AgentInput channel (no wire change) with new kinds in a SEPARATE list
   HOME_FILE_KINDS (not the pinned control-free list; home writes are refused while the user
   holds control). token-verify accepts `files@1:*` for `~/` paths. vm-daemon desktop/
   home_files.rs: openat no-follow walk (reuse sync/safe_fs), agent uid, temp+rename, refuse
   hard links on write. Guard eval/vm_home.rs: `~/` reads skip the judge; `~/` writes skip the
   judge like exec and follow the computer taint rule (exempt only while both gates enforce);
   delete stays irreversible; results carry the `web` taint (shared_root.rs case). Limits: read
   24,000 chars with offset, write 256 KiB, grep/glob bounded and skipping .git, node_modules,
   target unless named, binary -> not_text, expected_version = sha256 (string) for `~/`, `edit`
   takes an ordered list of replacements, `view` is not offered for `~/`. Reseed migration
   (pattern 0168). EXEC_RULES sentence corrected in THIS set.
A7 Stored unattended fact: column on runtime.task set by every task creator; policy.
   task_principal re-created; the Guard uses it everywhere (today a woken task is "attended" for
   egress cards).
A8 The program document itself is added to the repo (docs/design/native-development.md) so the
   later sets are built from one written source.

## SET A2 - Foundations (items A0, A5, A6; the image is rolled out once, after A2)

A0 Spike on a real Firecracker VM (CI cannot prove guest behaviour): PrivateNetwork=yes on a
   transient unit; overlayfs; a relay listening inside a per-agent network namespace. Outcome
   picks the mechanisms below; fallback for network isolation is a dedicated Linux uid (the guest
   relay already closes connections from unknown uids).
A5 `exec` gains `cwd` (a `~/` path), `safe: true` and `net: 'registries'`.
   safe: no network (A0 mechanism); the home is not visible except the working folder bound
   read-only; writes go to a persistent per-repo scratch/build-cache folder outside the home and
   outside PATH, size-bounded; the result lists files the command tried to change in the tree
   and says they were discarded.
   net 'registries': a no-credential path (A0 mechanism): the proxy intercepts TLS, never
   injects, allows GET/HEAD without a body to an allowlist (deployment default: npm, crates.io,
   PyPI and their file hosts; user-extendable setting in SET E); the home is read-only except
   the working folder and named package caches; `.git` is read-only.
A6 Daemon side of later features, in this image: `run_job` (bounded command, default 30 max 120
   minutes as a setting, exec-class limits, no network or `net:'registries'`, holds the VM awake
   for its bounded life, never replayed, visible to list_programs/program_logs/wake_when);
   RunVerify RPC + verify uid (tokenless, callable only by computer-runtime; used in SET D);
   workspace prepare/finish RPCs (used in SET C). proto/vmdaemon and proto/computer changes with
   the checked-in generated TS.

### A0 spike results

Measured on a real Firecracker VM (kernel 6.1.155, systemd 257.13):

- `PrivateNetwork=yes` on a transient unit gives the unit only `lo`.
- overlayfs accepts `lowerdir=/proc/<pid>/fd/<n>`. The upper and work directories must be owned
  by the agent before the mount.
- A listener bound in a named network namespace is reachable only from units with
  `NetworkNamespacePath=` set to that namespace.
- `RuntimeMaxSec` + `RemainAfterExit` + `ExitType=cgroup` gives `exited`/`success` for an early
  exit and `failed`/`timeout` at the limit.
- `ReadOnlyPaths` and `ReadWritePaths` layer by most specific path.
- Plain transient units share `/tmp` unless `PrivateTmp=yes`.
- The guest has no `nf_tables` and no `xt_owner`.
- The verify tree is built with a bare `git init`, a depth-1 fetch whose `--upload-pack` command
  carries `-c safe.directory=* -c uploadpack.allowAnySHA1InWant=true`, and a checkout into a
  work tree.

Known limits:

- Only proxy-aware tools work with `net: 'registries'`.
- Redirect targets must be on the registry list.
- `npm audit` is off.
- The safe-run size bound is soft.
- LFS files are pointers in verify trees.
- A 2 GiB guest may not fit a verify run beside the desktop.
- Install and build scripts still run repository code.


## SET B - First working slice (and trial round 1)

B1 Setups (purpose bundles, R9). A setup = {tools/actions, skills, settings}. Built-in setups:
   General (today's default tools), Developer, QA; users can save their own. A template points
   at a setup. Any agent - new, custom or existing - can apply or remove a setup from its page,
   with a preview of what turns on and off (writes a new definition version). The setup key is
   stored in the agent spec. Precedence: a setup's tools are added even where the user's tool
   defaults exclude them; the preview shows it. New path for first-party tools that are seeded
   but not in DEFAULT_AGENT_TOOLS (relax packages/api-contract/src/index.test.ts ~:36-67).
   `run_job`, `plan` and the GitHub tool additions are granted by setup, never backfilled.
   The built-in `magnet.spawn_subagent` is not a grant; a setup carries "uses sub-agents" as a
   setting instead.
B2 Skill settings: runtime.skill_setting(user_id, agent_id nullable, skill_key, enabled); the
   agent row wins over the user default. BuiltinSkill gains `optIn` and `requires` (EVERY tool
   action the text names; derived and checked by the consistency test). The three callers pass
   the agent's granted tools. Built-ins no longer evict custom skills from the 100-entry list.
B3 A sub-agent can be spawned with its granted skill texts preloaded (no read rounds). The
   multi-key read and the "one-read digest" ideas are dropped.
B4 The `plan` tool. Keyed by (user, agent, repo) with a link table to tasks; one open plan per
   agent and repo (a second create returns the open one). repo = normalised remote URL, else
   local:<agent>:<path>, re-keyed when a remote appears. Status: open, paused, needs_user (with
   reason), ready_to_ship, shipped, abandoned. Stored: the user's request, goal, out of scope,
   assumptions, impact, typed decisions, notes, base ref and sha, branch, pr number/url, pushed
   sha, per task: wave, title, brief, declared files, shared files, complexity, done_when,
   status open|started|blocked|done, attempts with cause, linked sub-agent and branch.
   Actions (full list, D-4):

   | Action | Class | Lead | Sub-agent | On in |
   |---|---|---|---|---|
   | create | reversible | yes | no | B |
   | show (views: summary, next, brief[ids], findings, checks) | read | yes | yes | B |
   | update (add/remove/re-scope/reopen tasks; clears approval when one is required) | reversible | yes | no | B |
   | task (start, block; id lists) | reversible | yes | own task | B |
   | verify (wave or plan) | reversible, runtime-executed | yes | no | B self-run, D runtime-run |
   | review (magnet starts the reviewer) | reversible, runtime-executed | yes | no | B |
   | record_review | reversible | no | only the reviewer magnet started | B |
   | finding (resolve, fix-task; id lists) | reversible | yes | no | B |
   | map (read/write the repo map record) | read / reversible | yes | read | B |
   | checks (propose) | reversible | yes | no | D |
   | ship (returns mode pr, push-only or local) | reversible, runtime-executed | yes | no | B without gate, D with |
   | state (pause, resume, abandon, reopen) | reversible | yes | no | B |
   | note / decision | reversible | yes | yes | B |

   Database-only actions are worker-executed (skills-family pattern: own role, SECURITY DEFINER
   functions, caps in SQL). verify, review and ship are runtime-executed (token minted, new
   ExecutePlanAction in computer-runtime) because the worker may not call the runtime otherwise.
   Plan approval is a USER action (card or Plan view), never a tool action. A blocking finding
   closed by a reason needs the user's acknowledgement before ship. Only a failed verify counts
   toward escalation; a cancel or VM reset does not. internal:plan joins the taint exemption.
   In SET B `verify` records checks the lead ran itself and the Plan view labels them
   "self-run"; SET D replaces that with runtime-run results.
B5 Review that means something: `plan review` makes the runtime spawn the reviewer with a fixed
   header (diff range, plan goal, done_when, standards, test rules) plus one context field the
   lead may add (shown in the Plan view). Only that sub-agent may record_review; it has
   read-only grants and never started a task; the commit comes from the spawn, not the caller.
B6 Plan view in the web app, by agent and thread: waves, tasks, checks (self-run or
   runtime-run), findings, gate state, needs-you and stalled marks (open plan with no live task
   and no wake), rounds and tokens per plan. Repo map and decisions are a readable record here.
B7 Questions without a new tool: the lead asks in its reply; a question that blocks work sets
   the plan to needs_user with the question stored and a notification sent; the user's answer
   starts a continuation task linked to the plan. A sub-agent returns its question in its
   result. (The parked `ask_user` tool from v2 is removed: large workflow change, no
   requirement.)
B8 Skills, first six, behind a deployment flag: dev-workflow, dev-setup, dev-map, dev-plan,
   dev-implement, dev-review. All eleven keys go into the CHECK in one migration now (drop and
   re-add the named constraint; rename clashes to <key>-custom incl. skill_setting rows):
   dev-workflow, dev-after-pr, dev-setup, dev-map, dev-plan, dev-implement, dev-tests,
   dev-review, dev-debug, dev-standards, dev-test-health. Texts live in a new folder
   packages/api-contract/src/builtin-skills/, re-exported by skills.ts; size test 15,000 chars.
B9 Developer and QA setups defined, listed only when the deployment flag is on.
B10 Trial round 1 (manual protocol, named environment): a one-file fix and a six-task feature,
   three runs each; record rounds, tokens, time, interruptions. Findings feed SETS C-E.

## SET R - Retrieval for every agent

Applies to all agents, not only developer agents. Today memory context is the 20 most recently
updated items plus the last 20 turns (services/memory-engine/src/context.ts:13,74-78); the
memory.memory_item.embedding column and its index exist but are never written or queried
(db/migrations/0009_memory.sql:2,9); the architecture overview's "top-k memories for the goal"
is not what the code does.

R1 One retrieval index per user in the Memory & Context Engine over: memory items, conversation
   history (including turns older than the recent window and compacted transcripts), shared
   files and uploads (text and PDF text, chunked), and skills. Every row carries user_id under
   RLS, plus agent_id/scope, source and trust/taint, exactly as memory records do today.
R2 Hybrid search: Postgres full-text search always; embeddings (pgvector, the existing column
   plus new chunk tables) when the user or deployment has an embedding model configured. The
   embedding model is a setting routed through the Model Gateway; keyword-only is the fallback
   and the default when no embedding model is set (sending documents to a hosted embedding
   model is the user's choice).
R3 Automatic context: buildContext ranks memories and notes by relevance to the task text
   (with recency as a tie-break) instead of recency only, within the existing token budget.
R4 On-demand search: a `search` action (on the memory/files surface; exact tool shape decided
   in the set's planning) returning ranked snippets with their source; results from files,
   history or outside content stay tainted as when read directly; scope rules unchanged (an
   agent sees only what its scope allows; sub-agents see what their parent grants).
R5 Skills: when an agent has more skills than fit, the prompt lists the most relevant ones for
   the task (by retrieval) plus the always-on ones, instead of the first 100.
R6 Pinned knowledge (cache-augmented): a user can pin a small set of documents to an agent;
   they are loaded whole into the stable, provider-cached part of the prompt within a size cap,
   instead of being retrieved in pieces.
R7 Indexing jobs: incremental on write (memory, turns, shared-file commits), a backfill for
   existing data, re-index on embedding-model change, deletes propagate (a deleted memory or
   file leaves the index in the same transaction or the next sweep).
R8 The architecture overview text is corrected to match the code (through the build tool's
   architecture declarations, not by hand).

Order: after SET B, independent of the development sets; it may run before or after C-E.

## SET C - Parallel work

C1 Worktree per sub-agent (runtime side; daemon side shipped in A6): `repo` (a `~/` path, in the
   Guard hash) and `isolation` in spawn_subagent; prepare is idempotent on requestId, runs
   before the DB transaction in its own activity with a longer timeout, and is cleaned up when a
   later check refuses the spawn; orphan child task fixed; worktree at ~/.sub-agents/<id> on
   branch sub/<id>; kind/base/branch columns; dependencies come from shared per-repo caches (A5).
C2 Commit, merge, push are assigned: the implementer commits on sub/<id>; `plan verify` takes
   the wave's branches, the runtime merges them into the plan branch in a scratch worktree in
   task order and reports conflicts as the result; the merged commit is what gets verified;
   verify refuses unless every task's branch is an ancestor; lockfiles and generated files are
   "shared files" owned by one task per wave (SQL check). The lead pushes the plan branch only
   after ship. Cleanup of sub branches and worktrees at ship and at abandon (abandon never
   deletes unmerged work; it lists what remains).
C3 Wave width default 2, a setting, capped by `doctor` memory. No-sub-agent path (rooms, or the
   setting off): the lead builds one task per step and the review is still started by magnet.

## SET D - The gate, safe verification, after the PR

D1 Approved checks: computer.repo_check(user, repo, id, tier setup|fast|slow, command, resolved
   script text and hash, paths, affected_command, report path, enabled, approved_at). The agent
   proposes; the user approves on one card; a changed command OR a changed resolved script needs
   a new approval; rejected hashes are remembered; only the user changes enabled and paths.
D2 Runtime-run verification (daemon side from A6): tree built from the commit with export
   attributes ignored, as the verify uid; the approved setup tier restores dependencies over the
   no-credential path into a cache keyed by lockfile hash + toolchain + image; checks then run
   offline with that cache read-only and a persistent build cache; slow checks use the same
   sandbox with job lifetime rules. computer.verify_run rows with state running, passed, failed,
   lost (set when the job is gone after a restart). A failed test is rerun once; pass-on-rerun
   is recorded as flaky. Per-test timing is ingested when a check names a report path.
D3 The gate, computed by `plan ship`: all tasks done; at least one enabled fast check ran and
   passed on the commit (or the user set "no checks for this repo"); slow checks passed; the
   magnet-started review is on that commit; no open blocking finding; `devflow secrets` clean;
   base sha still an ancestor of the remote base. If the change touches check-defining files
   (manifests, CI files, test config, .gitattributes, deleted or skipped tests) the gate needs
   the user's acknowledgement and never auto-opens a PR.
D4 Enforcement on the paths magnet controls, for agents with "require gate" on (a Developer
   setup setting): Guard rule on the GitHub connector's create_pull_request and
   merge_pull_request (matched by registered server URL + tool name); at PR time the
   connector-runner fetches the head commit and the Guard compares it with the gate record; the
   proxy refuses non-GET requests to api.github.com from that agent's VM ("use the connector")
   and allows a push only to an open plan's branch, never to the base branch, never a ref
   delete, every command in a multi-ref push checked; the pusher is recorded so the PR rule
   applies whichever agent opens the PR; with the setting on, a PR is blocked unless an observed
   push matches. No force-push detection (not computable); "force-with-lease on the plan's own
   branch" is a setting. Stated limit: other git hosts and SSH are not gated.
D5 PR and merge approval (R10): a named Guard stage outside skip-all. Per-user three-state
   setting each for "open PR" and "merge PR": unset, ask, auto-when-gate-passed. Default ask.
   When skip-all is on and the setting is unset, magnet asks once (in the skip-all dialog and at
   the first gated PR in an attended task) and stores the answer; changeable in settings. An
   unattended run with unset: plan -> ready_to_ship, user notified, nothing is called.
D6 After the PR: connector tools get_pull_request, list_check_runs, get_check_run_log,
   list_review_comments, reply_review_comment (both copies of github.json); the plan stores the
   PR; `plan ship` schedules a follow-up routine that polls until the PR closes (setting, default
   on, capped); CI status is a post-PR state in the Plan view; a comment or red check becomes a
   fix task; conflicts are resolved by merging the base in.

## SET E - Standards, test efficiency, the remaining skills, settings

E1 Standards as a user-level setting in the web app with a typed schema (number, text, switch,
   plus free text per group): coding, testing, security, version control, documentation,
   performance, error handling. Per-agent override. A repo file may tighten or add style keys;
   loosening needs a pinned user approval. The runtime hands the merged set to the skills and
   to `devflow standards check`.
E2 Test efficiency by mechanism: slowest-tests and flaky lists in the Plan/Checks view; a time
   budget per check (warn or fail when a run is X% over its rolling median - a setting);
   affected-test selection for wave checks with a full run at the gate; `ci-lint` and
   `test-dups` findings surfaced by dev-test-health.
E3 The settings table (D-3), each with a safe default: plan approval (always / large or risky /
   never); review (per wave / before ship / off); test-first on or off; sub-agents on or off and
   wave width; attempts before escalation; question style (ask or assume-and-note); registry
   allowlist additions; job minutes; commit the map to the repo; force-with-lease on own branch;
   gate on/off and which clauses; follow-up polling.
E4 Remaining skills: dev-tests, dev-debug, dev-standards, dev-test-health, dev-after-pr.
   Guidance text; the consistency test (every tool action, `devflow` command and skill key named
   in a skill exists; `requires` matches the text; deny-list of product names; image contents).
E5 "Not covered, on purpose" list: UI and accessibility design guidance, release and deploy,
   observability, multi-repo plans, codebase audit, architecture drift beyond the map check,
   other git hosts and SSH for the gate.

## SET F - Acceptance and switch-on

F1 Manual protocol in a named real environment (Firecracker, model keys, a GitHub repo and
   connector). Three runs per task, medians: one-file fix, six-task feature, new small CLI.
F2 Extra trials: unattended overnight; hostile repo (rule file asking for secrets, a test that
   tries the network, a script that tries to publish); gate-bypass attempts; an agent without
   sub-agents; a non-developer agent before and after (prompt size, tool list); a VM on the old
   image; resume after compaction; CI red follow-up.
F3 Pass bar, set with the owner before the trial starts. Then the deployment flag is flipped
   (a named code change) and the Developer and QA setups are listed.

## Order

A1 -> A2 -> B -> R -> C -> D -> E -> F (R is independent of C-E and may move). One planned
image rollout, after A2; the image is rolled out before or together with the services.

Owner decisions recorded: unattended runs may install from the fixed registry allowlist with no
approval card; opening and merging a PR asks by default, and with skip-all-approvals on magnet
asks once and follows the answer. A usable end-to-end slice and the
first trial exist after B. Estimated size from the reviewers: about 300-390 files in total.

## Known limits (said plainly)

- The gate proves approved commands passed and a magnet-started review ran; it does not prove
  the tests are good.
- Other git hosts and SSH pushes are outside the gate.
- Install and build scripts run repo code; they get no stored secrets and a read-only home, but
  they do run.
- `devflow` search is a text match.
