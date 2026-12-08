import type { ToolRisk } from './tool-catalog.js';

/** Every action a first-party tool has ever had, by tool id, with its risk class. */
export type FirstPartyActionsEver = Readonly<Record<string, Readonly<Record<string, ToolRisk>>>>;

/**
 * Every first-party action that has ever shipped in a seed, with the risk class it had (#841).
 * Stored agent definitions are immutable, so a spec can name any of these for good. The list is
 * frozen history, not a view of the seeds: when a seed gains an action, add it here in the same
 * change (a test fails otherwise); when a seed renames or removes one, leave it here and add an
 * entry to FIRST_PARTY_ACTION_RENAMES. Its keys are what a rename-map entry is checked against,
 * so a mistyped old name cannot pass, and its risk class is what a rename must not exceed.
 * Never reuse a removed or renamed action name, and never change a recorded class: a stored spec
 * keeps naming the old action, so a reused name would widen its grants. A test (#952) fails when a
 * current seed action's risk differs from the one recorded here; give the new action a new name.
 * Seeded from the seeds at origin/main f71f4559; no action had been renamed or removed by then.
 */
export const FIRST_PARTY_ACTIONS_EVER: FirstPartyActionsEver = {
  web_fetch: {
    fetch: 'read',
  },
  web_search: {
    search: 'read',
  },
  files: {
    read: 'read',
    view: 'read',
    list: 'read',
    write: 'write-reversible',
    delete: 'write-irreversible',
    grep: 'read',
    glob: 'read',
    edit: 'write-reversible',
  },
  computer: {
    move: 'write-reversible',
    click: 'write-reversible',
    type: 'write-reversible',
    key: 'write-reversible',
    scroll: 'write-reversible',
    exec: 'write-reversible',
    exec_root: 'write-irreversible',
    wait_for: 'read',
    set_value: 'write-reversible',
    ui_tree: 'read',
    screenshot: 'read',
    install_packages: 'write-irreversible',
    start_program: 'write-irreversible',
    list_programs: 'read',
    program_logs: 'read',
    stop_program: 'write-reversible',
    keep_program_awake: 'write-reversible',
    wake_when: 'write-reversible',
    list_wakes: 'read',
    cancel_wake: 'write-reversible',
    run_job: 'write-reversible',
    read_page: 'read',
  },
  routines: {
    list: 'read',
    create: 'write-reversible',
    update: 'write-reversible',
    pause: 'write-reversible',
    resume: 'write-reversible',
    delete: 'write-irreversible',
  },
  skills: {
    read: 'read',
    propose: 'write-reversible',
  },
  secrets: {
    request: 'write-reversible',
    list: 'read',
    send: 'write-irreversible',
  },
  rooms: {
    list: 'read',
    read: 'read',
    post: 'write-reversible',
  },
  plan: {
    create: 'write-reversible',
    show: 'read',
    update: 'write-reversible',
    task: 'write-reversible',
    verify: 'write-reversible',
    review: 'write-reversible',
    record_review: 'write-reversible',
    finding: 'write-reversible',
    map: 'write-reversible',
    checks: 'write-reversible',
    ship: 'write-reversible',
    state: 'write-reversible',
    note: 'write-reversible',
    decision: 'write-reversible',
  },
  memory: {
    search: 'read',
  },
  resolve_link: {
    resolve: 'read',
  },
  linkedin_jobs: {
    search: 'read',
    read: 'read',
  },
  ask_user: {
    ask: 'write-reversible',
  },
  work_item: {
    create: 'write-reversible',
    show: 'read',
    list: 'read',
    fact: 'write-reversible',
    state: 'write-reversible',
    handoff: 'write-reversible',
    update: 'write-reversible',
  },
};
