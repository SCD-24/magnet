import { z } from 'zod';

import { COMPUTER_USE_SAFETY } from './builtin-skills/computer-use-safety.js';
import { DEV_BUILTIN_SKILLS } from './builtin-skills/index.js';
import { DEV_TEXT_KEYS } from './builtin-skills/dev-skill.js';
import { ENGINEERING_SKILL_KEYS } from './builtin-skills/engineering-skill.js';
import { ENGINEERING_BUILTIN_SKILLS } from './builtin-skills/engineering/index.js';

export { ENGINEERING_SKILL_KEYS };

/** Shortest skill name. */
export const SKILL_NAME_MIN = 1;
/** Longest skill name; also the longest skill key. */
export const SKILL_NAME_MAX = 64;
/** Shortest skill description. */
export const SKILL_DESCRIPTION_MIN = 1;
/** Longest skill description. */
export const SKILL_DESCRIPTION_MAX = 500;
/** Shortest skill instructions. */
export const SKILL_INSTRUCTIONS_MIN = 1;
/** Longest skill instructions. */
export const SKILL_INSTRUCTIONS_MAX = 16000;
/** Most custom skills one user may keep. */
export const MAX_CUSTOM_SKILLS = 100;
/** Shape of a skill key (the `key` CHECK of migration 0081). */
export const SKILL_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Keys of the built-in skills that are not development-workflow skills, in list order. */
const GENERAL_SKILL_KEYS = [
  'install-non-debian-app',
  'share-screenshot-or-file',
  'web-research',
  'report-from-files',
  'check-before-done',
  'web-reach',
  'computer-use-safety',
] as const;

/** Keys of the built-in skills, in list order. */
export const BUILTIN_SKILL_KEYS = [
  ...GENERAL_SKILL_KEYS,
  ...DEV_TEXT_KEYS,
  ...ENGINEERING_SKILL_KEYS,
] as const;
export type BuiltinSkillKey = (typeof BUILTIN_SKILL_KEYS)[number];

/**
 * Every development-workflow key. Each has a text and is a built-in skill.
 */
export const DEV_SKILL_KEYS = [
  'dev-workflow',
  'dev-after-pr',
  'dev-setup',
  'dev-map',
  'dev-plan',
  'dev-implement',
  'dev-tests',
  'dev-review',
  'dev-debug',
  'dev-standards',
  'dev-test-health',
  'dev-frontend-design',
] as const;

/**
 * Every key reserved for a built-in skill: the keys of the `user_skills_builtin_keys` CHECK, last
 * replaced by migration 0338. A custom skill can never take one of them.
 */
export const RESERVED_SKILL_KEYS = [
  ...GENERAL_SKILL_KEYS,
  ...DEV_SKILL_KEYS,
  ...ENGINEERING_SKILL_KEYS,
] as const;
export type ReservedSkillKey = (typeof RESERVED_SKILL_KEYS)[number];

/**
 * Every built-in skill key that is hidden while NATIVE_DEVELOPMENT is off: the development-workflow
 * keys and the engineering pattern keys.
 */
export const NATIVE_DEVELOPMENT_SKILL_KEYS = [
  ...DEV_SKILL_KEYS,
  ...ENGINEERING_SKILL_KEYS,
] as const;

/**
 * Whether a key is reserved for a built-in skill.
 * @param key - any skill key.
 * @returns true for one of {@link RESERVED_SKILL_KEYS}.
 */
export function isReservedSkillKey(key: string): key is ReservedSkillKey {
  return (RESERVED_SKILL_KEYS as readonly string[]).includes(key);
}

/**
 * The requirement key of one tool action, as a built-in skill's `requires` lists it.
 * @param toolId - the tool's id.
 * @param action - the action of that tool.
 * @returns `<toolId>:<action>`.
 */
export function skillRequirementKey(toolId: string, action: string): string {
  return `${toolId}:${action}`;
}

/**
 * One built-in skill: an instruction pack for every agent of the user. It is on unless switched
 * off; an opt-in skill is off until switched on.
 */
export interface BuiltinSkill {
  readonly key: ReservedSkillKey;
  readonly name: string;
  /** One line telling the agent when the skill applies. */
  readonly description: string;
  /** The full instructions the agent loads when it uses the skill. */
  readonly instructions: string;
  /** True when the skill is off until the user switches it on. */
  readonly optIn: boolean;
  /**
   * Every tool action the instructions tell the agent to use, each written
   * `<tool_id>:<action>` (see {@link skillRequirementKey}).
   */
  readonly requires: readonly string[];
}

/** The built-in skills, in list order; the single source of their texts. */
export const BUILTIN_SKILLS: readonly BuiltinSkill[] = [
  {
    key: 'install-non-debian-app',
    name: 'install-non-debian-app',
    description:
      'Install an app that is not in the Debian archive (a .deb download, an AppImage or a ' +
      'tarball) into your home directory.',
    instructions: [
      'Use this when the user wants an app that is not available as a Debian package.',
      "1. Download it from the URL the user gave you, or else from the app's official site.",
      '2. Unpack it into ~/apps/<name>: a .deb with `dpkg-deb -x <file>.deb ~/apps/<name>`, an ' +
        'AppImage with `<file>.AppImage --appimage-extract` (then move squashfs-root to ' +
        '~/apps/<name>), a tarball with `tar -xf <file> -C ~/apps/<name>`.',
      '3. Find the executable (`find ~/apps/<name> -maxdepth 3 -type f -perm -u+x`) and link it ' +
        'into ~/.local/bin, which is on PATH: `ln -s <path to executable> ~/.local/bin/<name>`. ' +
        'Do not use -f: if the name is already taken, it may be another tool, so pick another ' +
        'name or check whose it is first.',
      '4. Start a GUI app with computer__start_program and desktop:true, so its windows stay on ' +
        'your real desktop. Use `<name>` as the command, from your home directory. ' +
        'Electron apps also need the flags --no-sandbox --disable-gpu --disable-dev-shm-usage. ' +
        'Then take a screenshot and report what is on screen; do not declare success without it.',
      '5. If it fails because a Debian library is missing, request that package with ' +
        'computer__install_packages; the user must approve it.',
      'Never run apt-get or dpkg -i yourself.',
    ].join('\n'),
    optIn: false,
    requires: [],
  },
  {
    key: 'share-screenshot-or-file',
    name: 'share-screenshot-or-file',
    description: 'Show the user a screenshot of your computer or hand them a file.',
    instructions: [
      'Use this when the user should see your screen or receive a file.',
      '1. Save the file in your own folder, /shared/agents/<agentId>/ (in a room, the room ' +
        'folder /shared/rooms/<roomId>/), with a file name without spaces. Create the folder ' +
        'with mkdir -p if it is missing.',
      '2. For a screenshot run `import -window root <folder>/<name>.png` (ImageMagick), where ' +
        '<folder> is the folder from step 1.',
      '3. Reference it in your reply as ![<description>](<folder>/<name>.png); link other ' +
        'files the same way without the leading `!`.',
    ].join('\n'),
    optIn: false,
    requires: [],
  },
  {
    key: 'web-research',
    name: 'web-research',
    description: 'Research a question on the web and answer with cited sources.',
    instructions: [
      'Use this when a question needs current or external information.',
      '1. Search with web__search, then read the best sources with web__fetch.',
      '2. Cross-check the important facts across more than one source.',
      '3. Answer with the URLs you relied on cited next to the claims they support.',
      '4. Say plainly what you could not verify.',
    ].join('\n'),
    optIn: false,
    requires: [],
  },
  {
    key: 'report-from-files',
    name: 'report-from-files',
    description: 'Write a report or summary from files without reading them whole.',
    instructions: [
      'Use this when the user wants a summary, report or answer drawn from files.',
      '1. Find the files with files__glob (by name) and files__grep (by content); read only the ' +
        'part you need (use the offset to skip ahead), not whole files.',
      '2. Note the path and line of every fact you take from a file. For a file in a git ' +
        'repository also note the commit SHA and the UTC time you read it: `git -C <repo> ' +
        'rev-parse HEAD` and `date -u +%FT%TZ`. If `git -C <repo> status --short <path>` lists ' +
        'the file, write "uncommitted changes" next to the SHA. For a file read from GitHub, ' +
        'use the commit SHA, not a branch name.',
      '3. Write: one line that answers the question, then the findings with their paths (and ' +
        'commit SHA for repository files), then what you did not read or could not find.',
      '4. If the report is longer than a screen, save it as /shared/agents/<agentId>/<name>.md ' +
        '(in a room, /shared/rooms/<roomId>/<name>.md) and link that path in your reply. With ' +
        'files__write these are <name>.md and /rooms/<roomId>/<name>.md.',
      'Never state a fact from a file you did not read.',
    ].join('\n'),
    optIn: false,
    requires: [],
  },
  {
    key: 'check-before-done',
    name: 'check-before-done',
    description:
      'Check your own work before you say it is done, cannot be done, or has an unknown cause.',
    instructions: [
      'Use this before you report that a task is finished, that something cannot be done, or ' +
        'why something failed.',
      '1. Re-run the command, test or check that proves the result and read its full output. ' +
        'For state kept elsewhere (the API, a file, the process list), read it from the source ' +
        'in this turn and say when you read it. Do not rely on an earlier run or on a summary ' +
        'from an earlier turn.',
      '2. Compare the result with what was asked, item by item.',
      '3. Report in three parts: done (with the proof), not done (with the reason), not checked ' +
        '(what you could not verify).',
      '4. If a step failed, say so and show the output; never report success you did not see.',
      'A report of how it will be done is not done.',
      'Before you say something cannot be done, run the cheapest direct check (run the command ' +
        'once, call the API once, read the file). If you did not, write "untested guess" before ' +
        'the statement.',
      'If you do not know why something failed, write "cause unknown" and list the evidence you ' +
        'saw (command, output, time).',
      'Do not say work is continuing because a commit or PR was merged. Check who made it (the ' +
        'account may be shared) and that a process or task is running now.',
    ].join('\n'),
    optIn: false,
    requires: [],
  },
  {
    key: 'web-reach',
    name: 'web-reach',
    description:
      'Read a web page, a LinkedIn job, a YouTube video or GitHub items, or write to GitHub, ' +
      'with the right tool.',
    instructions: [
      'Use this when a task needs one specific web page or item on a known site, or needs to ' +
        'read lists from or write to the GitHub API.',
      '1. Static page (article, docs, plain HTML): use web__fetch.',
      '2. JavaScript-heavy page: use computer__read_page. Use use_login only in an attended run, ' +
        'for a logged-in LinkedIn page.',
      '3. Shortlink (such as lnkd.in): use resolve_link__resolve to get the real URL first.',
      '4. Public LinkedIn job search or job read: use linkedin_jobs__search or ' +
        'linkedin_jobs__read.',
      '5. YouTube metadata and subtitles or transcripts: use computer__exec with yt-dlp. Do not ' +
        'download the video.',
      '6. Public GitHub reads: for one issue, PR or file use web__fetch on api.github.com or ' +
        'raw.githubusercontent.com. web__fetch returns at most 8000 characters per call; set ' +
        'offset to get the next part. For a list (issues, PRs, comments) use computer__exec ' +
        'with curl or python: add ?per_page=100 to the URL and print only the fields you need.',
      '7. GitHub writes (create an issue, comment): run secrets__list first. You need a ' +
        'secret for api.github.com with status "set" and usable_by_you true; a revoked one ' +
        'does not count. Send the call with computer__exec and no Authorization header: the ' +
        'platform adds the secret. Never put a token in the URL or in a command. If there is no ' +
        'usable secret, call secrets__request for api.github.com (limit path_prefixes to the ' +
        'repository) and wait for the user to set it. git push over HTTPS needs a secret for ' +
        'github.com instead. If a write gets 403 use_connector, stop, save the text in your ' +
        'own folder /shared/agents/<agentId>/ (in a room, /shared/rooms/<roomId>/) and tell the ' +
        'user. Make only the writes the user or task asked for. A merge ' +
        'asks the user; an unattended run cannot merge.',
      '8. After a merge or other write, read the item again from the API and report the state ' +
        '(for example `merged`) from that read, not from the result of the call. The account ' +
        'may be shared, so the author shown on GitHub does not tell you which agent wrote a ' +
        'change: do not claim a change as yours unless you made the call in this run.',
      'Routines need the web-reach host bundle switched on in gate settings.',
    ].join('\n'),
    optIn: false,
    requires: [],
  },
  COMPUTER_USE_SAFETY,
  ...DEV_BUILTIN_SKILLS,
  ...ENGINEERING_BUILTIN_SKILLS,
];

/**
 * The built-in skill with a key.
 * @param key - a built-in key.
 * @returns its definition, or undefined for any other string.
 */
export function builtinSkill(key: string): BuiltinSkill | undefined {
  return BUILTIN_SKILLS.find((s) => s.key === key);
}

/**
 * The key of a custom skill named `name`: lowercased, every run of other characters turned into
 * one `-`, edge hyphens trimmed, cut to SKILL_NAME_MAX characters.
 * @param name - the skill name.
 * @returns the key, or undefined when the name has no letter or digit.
 */
export function skillKeyFromName(name: string): string | undefined {
  const key = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, SKILL_NAME_MAX)
    .replace(/-+$/, '');
  return SKILL_KEY_PATTERN.test(key) ? key : undefined;
}

/**
 * Body of `POST /v1/me/skills` and `PUT /v1/me/skills/:key`: the texts of a custom skill, or of
 * the user's override of a built-in one.
 */
export const SkillBody = z
  .object({
    name: z.string().min(SKILL_NAME_MIN).max(SKILL_NAME_MAX),
    description: z.string().min(SKILL_DESCRIPTION_MIN).max(SKILL_DESCRIPTION_MAX),
    instructions: z.string().min(SKILL_INSTRUCTIONS_MIN).max(SKILL_INSTRUCTIONS_MAX),
  })
  .strict();
export type SkillBody = z.infer<typeof SkillBody>;

/**
 * One skill as the API returns it, with its effective texts. `builtin` marks a built-in key;
 * `customized` is true when the user overrides that built-in (always false for custom ones).
 * The scope fields are optional: a missing `scope_agent_id` means the skill is unscoped (reads as
 * null), and built-ins never carry them.
 */
export const Skill = z.object({
  key: z.string(),
  builtin: z.boolean(),
  customized: z.boolean(),
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  /** The user's default for every agent (an agent's own setting wins over it). */
  defaultEnabled: z.boolean().optional(),
  /** The agent the skill is scoped to; missing (reads as null) when it reaches every agent. */
  scope_agent_id: z.string().nullable().optional(),
  /** Name of the scoped agent; null when that agent no longer exists. Missing when unscoped. */
  scope_agent_name: z.string().nullable().optional(),
});
export type Skill = z.infer<typeof Skill>;

/** Response of `GET /v1/me/skills`: built-ins in list order, then custom skills by age. */
export const SkillList = z.object({ skills: z.array(Skill) });
export type SkillList = z.infer<typeof SkillList>;

/**
 * One skill of an agent: `enabled` says whether the skill is on for that agent. The scope fields
 * follow {@link Skill}: a missing `scope_agent_id` means unscoped (reads as null).
 */
export const AgentSkill = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  /**
   * Who decided `enabled` for this agent: the user, an agent setup, or nobody ('default': the
   * agent has no row of its own and follows the user's default).
   */
  source: z.enum(['default', 'user', 'setup']).optional(),
  /**
   * Requirements of the skill missing from the agent's grants (its spec grants); runtime
   * availability gates such as the computer being off are not reflected. Missing when none are.
   */
  missing: z.array(z.string()).optional(),
  /** The agent the skill is scoped to; missing (reads as null) when it reaches every agent. */
  scope_agent_id: z.string().nullable().optional(),
  /** Name of the scoped agent; null when that agent no longer exists. Missing when unscoped. */
  scope_agent_name: z.string().nullable().optional(),
});
export type AgentSkill = z.infer<typeof AgentSkill>;

/** Response of `GET /v1/agents/:id/skills`. */
export const AgentSkillList = z.object({ skills: z.array(AgentSkill) });
export type AgentSkillList = z.infer<typeof AgentSkillList>;

/** Body of `PUT /v1/agents/:id/skills/:key`. */
export const PutAgentSkill = z.object({ enabled: z.boolean() }).strict();
export type PutAgentSkill = z.infer<typeof PutAgentSkill>;

/** Body of `PUT /v1/me/skills/:key/default`. */
export const PutSkillDefault = z.object({ enabled: z.boolean() }).strict();
export type PutSkillDefault = z.infer<typeof PutSkillDefault>;
