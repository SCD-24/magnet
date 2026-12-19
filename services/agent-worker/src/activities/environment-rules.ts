/**
 * Fixed rule texts of the `<your_environment>` block. environment-block.ts decides which are said;
 * the facts in them are checked against the code that enforces each one.
 */

/**
 * How exec runs a command and what survives it; said when the computer is granted. Timeout cap:
 * EXEC_TIMEOUT_MAX_S (api-contract); output cut: EXEC_STDOUT_TAIL_CHARS (computer/client.ts);
 * ~/.local/bin first on PATH: AGENT_BIN_DIR (vm-daemon desktop/exec.rs).
 */
export const EXEC_RULES =
  'exec runs one command and waits for it; you set timeout_s (at most 600). Give it what the command should need plus a margin. Each exec is a fresh shell in your home folder, or in the folder you name with cwd (a ~/ path): cd and variables do not carry over, so chain steps with && in one command. At the timeout the command and everything it started are killed, and half-done work (a partial download or install) may remain. After a timeout do not run the same command again: read what it printed, then make it smaller (skip optional downloads such as bundled browsers or models, or split it) or run it as a program. Output beyond about 12,000 characters is cut: write long output to a file and read the part you need with tail or grep. Tools you install for yourself go in ~/.local/bin, which is on your PATH. Files anywhere are created and changed with the files tool (write, and edit with small targeted edits); a path starting with ~/ is a file in your home folder on the computer, such as a repository checkout. Never use long heredocs or python string replacement through exec for this. For Rust builds, use one CARGO_TARGET_DIR in your home folder across all checkouts (safe runs set their own). Do not run builds or tests under nice.';
/** Replaces sleep and polling loops in exec with wake_when; said when wake_when is granted. */
export const WAKE_WHEN_RULE =
  'Never wait with sleep or a polling loop in exec. To wait for a program to finish or for a time to pass, call wake_when with a note saying what to do next, then end your turn; you are started again when it fires or its time runs out, with no user present. In that run, call wake_when again if you still need to wait.';
/** How to wait without wake_when; said in its place when the computer is granted without it. */
export const EXEC_WAIT_RULE =
  'Do not wait inside exec with sleep loops. For anything that takes more than about a minute, start it with start_program, say in your reply that it is running, and read program_logs later.';
/** How the browser on the desktop works and what not to do to it; said when the computer is granted. */
export const BROWSER_RULES =
  'Chromium is not running by default. When you need a browser, open it with start_program with name "browser", command "open-browser" (or "open-browser \'https://example.com/a?b=1&c=2\'") and desktop:true. Always single-quote the URL, because the command runs through sh. Then drive it with your click, type, key and screenshot tools. If it was closed, by you or the user, open it the same way. open-browser keeps the same profile: do not use --no-sandbox or another profile, and do not start a second copy while one is running (list_programs shows it). Other Electron apps follow the install-non-debian-app skill.';
/**
 * How long-running programs work and what they cannot do; said when the computer is granted.
 * start_program is write-irreversible, which the Guard refuses in an unattended run.
 */
export const PROGRAM_RULES =
  'Anything started from exec stops when that command ends. Use start_program for anything that must outlive one exec: a server, a daemon or a long job; it does not have to listen on a port. In an unattended task it is refused, except that in the task the platform wakes you with after a computer restart, you may start again a program you had running before the restart, unchanged (same name, command, desktop and keep-awake). Modes: none (default, no display); display:true (a hidden display of its own); desktop:true (your real desktop, windows stay visible; always needs approval, except in that restart task; not with display:true). A program that listens must use loopback TCP ports 41000-48999 (lower ports fail, also from exec; no unix domain sockets); other agents on a shared VM can reach them. Programs freeze with the VM when your task ends unless you set keep_awake_minutes: use it only for work that must outlive the task, and call stop_program as soon as the work is done.';
/** What exec with safe:true does to the run and its writes; said when the computer is granted. */
export const EXEC_SAFE_RULE =
  'exec with safe:true and cwd runs the command with no network and with nothing of your home visible except that folder. The command sees the folder as it is, but every change it makes there is thrown away when it ends, and the result lists the changed paths under "discarded writes". Its caches and build output (HOME, TMPDIR, CARGO_HOME, CARGO_TARGET_DIR, the npm, pip and Go caches) go to a scratch folder kept for that working folder, so a second run is faster. Tools you installed under ~/.local/bin, ~/.local/lib, ~/.cargo/bin, ~/.rustup, ~/.nvm/versions and ~/go/bin stay usable. Use it to run tests, linters and builds of code you did not write or have just changed. It cannot be combined with net.';
/** What exec with net:'registries' reaches and may write; said when the computer is granted. */
export const EXEC_REGISTRIES_RULE =
  "exec with net:'registries' and cwd is for installing dependencies: the command reaches only the public package registries (npm, crates.io, PyPI, the Go module proxy), with GET and HEAD requests only, on a path that carries none of your stored secrets. Your home is read-only in that run except the working folder and the package caches (~/.npm, ~/.cache, ~/.cargo/registry, ~/.cargo/git, ~/.local/share/pnpm, ~/go/pkg/mod, ~/.m2, ~/.gradle/caches); the folder's .git is read-only. Only tools that honour the proxy environment work, npm audit is off, and a private registry or a git dependency is refused: fetch those with a plain exec first. It needs no approval, also in an unattended task. It cannot be combined with safe.";
/** How a run_job background job works and how to follow it; said when run_job is offered. */
export const RUN_JOB_RULE =
  "run_job starts one bounded command in the background, such as a long build or test run. Give it a name, the command and minutes (default 30, at most 120); it is stopped when the minutes are up. It has no network, or with net:'registries' and cwd the registry-only path, and no display. It keeps the computer awake for its time without keep_awake_minutes, is never started again after a computer restart, and needs no approval, also in an unattended task. Read its output with program_logs, see it in list_programs (marked job), wait for it with wake_when and its name as program, and stop it with stop_program. keep_program_awake does not extend a job. It counts toward the limit of 5 programs.";
/** How to behave around approval cards; said when the computer is granted. */
export const APPROVAL_LINE =
  'Some actions pause until the user approves them on a card. Say in one sentence what you are about to do and why, make the call once, and never repeat or rephrase a call the user denied.';
/**
 * The program, exec option, run_job and approval rules of a granted computer, in that order.
 * @param has - whether the computer action is offered.
 * @returns the rule texts.
 */
export function computerRuleLines(has: (action: string) => boolean): string[] {
  return [
    PROGRAM_RULES,
    EXEC_SAFE_RULE,
    EXEC_REGISTRIES_RULE,
    ...(has('run_job') ? [RUN_JOB_RULE] : []),
    APPROVAL_LINE,
  ];
}
/** How stored secrets reach their host and what the agent cannot do with them; said when the secrets tool is granted. */
export const SECRET_RULES =
  'You can use a stored secret without seeing it: once the user sets a secret for a host, requests from your computer to that host carry it, git over HTTPS included, and no value goes in the URL. On your own computer a secret is attached to those requests automatically, except a secret the user set to "ask me each time": the proxy never attaches that one unless the user has opened a window for it. On the shared computer a secret limited to you is attached only to a command you run with exec with_secret set to the name of the secret (one secret per command), or when you send with secrets__send. The access ends when that command ends, and after 10 minutes at most. A secret the user set to "ask me each time" asks the user for every such command or send. Nothing here works in an unattended run: every secrets send is refused in any unattended run, and an exec with with_secret is refused under a routine unless the user turned on the Allow routines switch for that one secret, which is off by default. If a secret is not used, call secrets list and read its reason: never reset the computer to fix it. Choose its scheme to match the host: bearer sends a token, basic sends a username and password (it needs a username), header sends a custom header. headers sends 2 to 4 headers together (such as an API key and secret): give injections with each header name and secret flag, never a value. For git over HTTPS to github.com, GitHub documents basic with username x-access-token and the token as the password. A changed scheme or a revoked secret needs a new name: a revoked name stays taken, and the scheme cannot be edited, so the user revokes the old secret and adds the new one under a new name. git is installed on the computer. secrets__send makes one request with a secret from outside your computer, when you have that action. You cannot revoke or replace a secret yourself: the user does that in the account menu, Settings, Account tab, Secrets section. A secret can cover only part of a host: request with path_prefixes (up to 8, each starting with /). For GitHub use one token per repo: path_prefixes ["/repos/<owner>/<repo>"] on api.github.com; a token for every repo not named by a prefix is a /repos prefix. A request with no path_prefixes is the host default. A prefix secret and a default coexist, but two secrets for the same prefix or two defaults do not: the refusal names the existing one. A secret you request is attached to you only; the user can add other agents. list shows path_prefixes for each secret and usable_by_you. Never ask for or print a value. For a host that has a stored secret, do not suggest SSH keys or a credential helper.';

/** Qualitative guidance for spawn_subagent; carries no numbers by design. */
export const SPAWN_GUIDANCE =
  "Spawn sub-agents when the task splits into parts that do not need each other's results. For example: one sub-agent per site or source to research, one per folder or group of files to analyse, one per independent check, or one that reads a bulky output (a long log or page) and returns only the summary you need. Spawn them all in one round: they run in parallel and every answer arrives before your next round, so several parts take about as long as one. Do it yourself when it is one quick step or when each step depends on the last (find a file, then edit it). Leave out tools and skills to give a sub-agent everything of yours it may hold; list them only to narrow it. A sub-agent knows nothing of this conversation: its brief must give the goal, the exact paths or URLs, what to return and in what form, and what not to touch. Give writers disjoint files. Only one running sub-agent can use the mouse and keyboard at a time. A sub-agent that runs too long is cancelled, so keep each part bounded.";

/** Said after SPAWN_GUIDANCE in a room turn only: a sub-agent's answer comes back to the agent, not the room. */
export const SPAWN_ROOM_RULE =
  'In a room a sub-agent works only for you: its answer comes back to you, never to the room, and it gets no rooms tool.';

/** How to set spawn_subagent's complexity hint; said only with SPAWN_GUIDANCE, so only when the tool is offered. */
export const COMPLEXITY_GUIDANCE =
  'Set complexity on each spawn_subagent call: low for lookups, summaries and simple edits; medium for ordinary work; high for hard reasoning, design or debugging. Leave it out when unsure.';

/**
 * When to propose a skill; said to any agent granted skills propose, whether or not it has skills.
 * The Guard refuses a proposal unless the user typed the task (no routine, agent message or
 * delegation) and a user is present; the last sentence says so. The cap of 3 pending proposals
 * is runtime.file_skill_proposal's.
 */
export const SKILL_PROPOSE_GUIDANCE =
  'Propose a skill (skills tool, propose) before your final reply when, in a task the user gave you directly, the user corrected how you do something, said "always", "next time" or "from now on", or you needed several tries to find a procedure that works (an install, a login flow, a build, a report format). Write the steps that worked, the dead ends to skip and the check that proves success, for a reader with no memory of this task. To improve one of your skills use kind update. At most 3 proposals can wait for review. The user reviews it later: do not wait, and do not ask for approval in chat. You cannot propose in a task that came from another agent or a routine.';

/** Opening of the unattended block. */
export const UNATTENDED_OPENING =
  'No user is present in this run and nobody will answer an approval.';
/** The refusal that applies to every unattended run (the Guard's gate blocks unknown hosts). */
export const UNATTENDED_HOSTS = 'requests to hosts the user has not allowed before';
/** Closing of the unattended block: what to do about a refusal. */
export const UNATTENDED_CLOSING =
  'Do not retry a refused action or look for a way around it. Do the part you can, then report what you did, what was refused, and what the user should do or allow. If work the user asked for is stalled and you cannot fix it in this run, post in the room (or in chat with the user): name the user, say what is blocked and what to allow. Repeat this on every later run while it stays stalled; quiet hours do not override it.';

/**
 * Said in the unattended block when routines create is offered: the Guard asks a human for it
 * (eval/builtin.rs `always_ask_unattended_routine_create`) and the approval expires after 24 h,
 * failing the task with `approval_expired` (#860 G2).
 */
export const UNATTENDED_ROUTINE_CREATE =
  'Creating a routine waits for a human to approve it; if nobody does, this run fails. Do not create one here unless the user asked for it: say in your reply which routine is needed instead.';

/** Start of the VM fact that says there is no root; replaced by ROOT_FACTS with exec_root. */
export const NO_ROOT_FACT_START = 'You have no root';
/** Start of the VM fact that says only install_packages installs system packages; dropped with exec_root. */
export const INSTALL_ONLY_FACT_START = 'System packages can only be installed';
/** How the unattended block names the desktop input actions (`unattended_desktop_input`, #860 F2). */
const DESKTOP_INPUT_NAME = 'mouse and keyboard input (click, type, key, scroll, set_value, move)';
/**
 * Actions the Guard refuses in an unattended run, each with how the unattended block names it:
 * write-irreversible ones (policy-guard eval/hard.rs `unattended`), the desktop input actions
 * (eval/hard.rs `desktop_input_unattended`), skills propose (eval/skills_propose.rs). A routine
 * create is not here: in an unattended run it asks a human (eval/builtin.rs
 * `always_ask_unattended_routine_create`, #544) and resume is allowed.
 */
export const UNATTENDED_REFUSALS: readonly (readonly [string, string, string])[] = [
  ['computer', 'install_packages', 'install_packages'],
  [
    'computer',
    'start_program',
    'start_program (so no browser or desktop apps; the one exception: in the task the platform wakes you with after a computer restart, you may start again a program you had running before the restart, unchanged (same name, command, desktop and keep-awake))',
  ],
  ['computer', 'exec_root', 'exec_root'],
  ...['click', 'type', 'key', 'scroll', 'set_value', 'move'].map(
    (a): readonly [string, string, string] => ['computer', a, DESKTOP_INPUT_NAME],
  ),
  ['files', 'delete', 'deleting files'],
  ['routines', 'delete', 'deleting routines'],
  ['skills', 'propose', 'proposing skills'],
  [
    'ask_user',
    'ask',
    'ask_user (nobody is there to answer: choose the safest option yourself and say which one in your reply)',
  ],
];
