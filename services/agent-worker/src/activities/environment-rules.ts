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
  'exec runs one command and waits for it; you set timeout_s (at most 600). Give it what the command should need plus a margin. Each exec is a fresh shell in your home folder: cd and variables do not carry over, so chain steps with && in one command. At the timeout the command and everything it started are killed, and half-done work (a partial download or install) may remain. After a timeout do not run the same command again: read what it printed, then make it smaller (skip optional downloads such as bundled browsers or models, or split it) or run it as a program. Output beyond about 12,000 characters is cut: write long output to a file and read the part you need with tail or grep. Tools you install for yourself go in ~/.local/bin, which is on your PATH. Files anywhere are created and changed with the files tool (write, and edit with small targeted edits); a path starting with ~/ is a file in your home folder on the computer, such as a repository checkout. Never use long heredocs or python string replacement through exec for this. For Rust builds, use one CARGO_TARGET_DIR in your home folder across all checkouts. Do not run builds or tests under nice.';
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
/** How to behave around approval cards; said when the computer is granted. */
export const APPROVAL_LINE =
  'Some actions pause until the user approves them on a card. Say in one sentence what you are about to do and why, make the call once, and never repeat or rephrase a call the user denied.';
/** How stored secrets reach their host and what the agent cannot do with them; said when the secrets tool is granted. */
export const SECRET_RULES =
  'You can use a stored secret without seeing it: once the user sets a secret for a host, requests from your computer to that host carry it automatically, git over HTTPS included, and no value goes in the URL. Choose its scheme to match the host: bearer sends a token, basic sends a username and password (it needs a username), header sends a custom header. For git over HTTPS to github.com, GitHub documents basic with username x-access-token and the token as the password. A changed scheme or a revoked secret needs a new name: a revoked name stays taken, and the scheme cannot be edited, so the user revokes the old secret and adds the new one under a new name. git is installed on the computer. You cannot revoke or replace a secret yourself: the user does that in the account menu, Settings, Account tab, Secrets section. A secret can cover only part of a host: request with path_prefixes (up to 8, each starting with /). For GitHub use one token per repo: path_prefixes ["/repos/<owner>/<repo>"] on api.github.com; a token for every repo not named by a prefix is a /repos prefix. A request with no path_prefixes is the host default. A prefix secret and a default coexist, but two secrets for the same prefix or two defaults do not: the refusal names the existing one. Set only_this_agent to true to keep a secret to this agent; otherwise every agent of the user can use it. list shows path_prefixes for each secret and usable_by_you. Never ask for or print a value. For a host that has a stored secret, do not suggest SSH keys or a credential helper.';

/** Qualitative guidance for spawn_subagent; carries no numbers by design. */
export const SPAWN_GUIDANCE =
  "Spawn sub-agents when the task splits into parts that do not need each other's results: several sources or sites to research, several files or folders to analyse, several independent checks, or one part whose bulky output (logs, long pages) you only need summarised. Spawn them all in one round: they run in parallel and every answer arrives before your next round, so several parts take about as long as one. Do it yourself when it is one quick step or when each step depends on the last. A sub-agent knows nothing of this conversation: its brief must give the goal, the exact paths or URLs, what to return and in what form, and what not to touch. Give writers disjoint files. Only one running sub-agent can use the mouse and keyboard at a time. A sub-agent that runs too long is cancelled, so keep each part bounded.";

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

/** Start of the VM fact that says there is no root; replaced by ROOT_FACTS with exec_root. */
export const NO_ROOT_FACT_START = 'You have no root';
/** Start of the VM fact that says only install_packages installs system packages; dropped with exec_root. */
export const INSTALL_ONLY_FACT_START = 'System packages can only be installed';
/**
 * Actions the Guard refuses in an unattended run, each with how the unattended block names it:
 * write-irreversible ones (policy-guard eval/hard.rs `unattended`), skills propose
 * (eval/skills_propose.rs), routine create and resume (worker routines/executor.ts). Routine
 * actions share one item, said once.
 */
export const UNATTENDED_REFUSALS: readonly (readonly [string, string, string])[] = [
  ['computer', 'install_packages', 'install_packages'],
  [
    'computer',
    'start_program',
    'start_program (so no browser or desktop apps; the one exception: in the task the platform wakes you with after a computer restart, you may start again a program you had running before the restart, unchanged (same name, command, desktop and keep-awake))',
  ],
  ['computer', 'exec_root', 'exec_root'],
  ['files', 'delete', 'deleting files'],
  ['routines', 'create', 'creating, resuming or deleting routines'],
  ['routines', 'resume', 'creating, resuming or deleting routines'],
  ['routines', 'delete', 'creating, resuming or deleting routines'],
  ['skills', 'propose', 'proposing skills'],
];
