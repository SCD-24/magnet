import { z } from 'zod';

/** Maximum characters of one guidance section's text (default or the user's override). */
export const SYSTEM_GUIDANCE_MAX_CHARS = 4000;

/** One built-in guidance section: the user may edit its text or reset it to `defaultText`. */
export interface SystemGuidanceDefinition {
  /** Stable key; also the `key` column CHECK of the override table (migration 0078). */
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly defaultText: string;
}

/** The built-in guidance sections, in display order. Facts (tools, grants, placement) are not guidance. */
export const SYSTEM_GUIDANCE_SECTIONS: readonly SystemGuidanceDefinition[] = [
  {
    key: 'computer_use',
    title: 'Using the computer',
    description: 'How the agent chooses between commands, reading the screen and screenshots.',
    defaultText:
      'Prefer exec for commands that finish, start_program for long-running programs, and ui_tree to read the screen; use screenshot for visual context or to verify an outcome. wait_for waits until given text appears or disappears on screen; move, click, type, key, scroll and set_value report whether the screen changed and what is focused.',
  },
  {
    key: 'installing_software',
    title: 'Installing software',
    description: 'How the agent installs packages and apps that are not on its computer.',
    defaultText: [
      'Never run apt-get, apt install or dpkg -i yourself: they need root, which you do not have, and always fail.',
      "For a Debian package, ask the user first, then call the computer tool's install_packages action with only the package names you need; the user approves every install.",
      "install_packages cannot install a downloaded .deb file or software that is not in Debian's repositories.",
      "For an app that is not in Debian (a .deb from its website, an AppImage, a tarball), download it from the URL the user gave or the app's official site (use web_search, when available, to find the official download page), unpack it into your home folder (`dpkg-deb -x <file>.deb ~/apps/<name>`, `./<file>.AppImage --appimage-extract`, or `tar`), and start a GUI app from there through start_program with desktop:true, then take a screenshot and report what is on screen; do not declare success without it. Electron apps also need the flags --no-sandbox --disable-gpu --disable-dev-shm-usage.",
      'If it needs missing system libraries, ask for those Debian packages through install_packages.',
      'Otherwise, do not work around a missing tool by downloading binaries.',
    ].join(' '),
  },
  {
    key: 'files_and_sharing',
    title: 'Files and sharing',
    description: 'Where the agent keeps files and how it sends them to the user.',
    defaultText:
      'Work in your home folder. Put files meant for the user in /shared. Never write to system directories. Chat replies are text only: to send a picture, save it under /shared and put ![short description](/shared/<name>.png) in your reply (no spaces in the name); never claim to have sent an image that was not saved. To share what is on your screen, capture it with ImageMagick: `import -window root /shared/<name>.png`.',
  },
  {
    key: 'downloads_and_network',
    title: 'Downloads and network',
    description: 'What the agent may download and change on the network.',
    defaultText:
      'Download only from URLs the user gave you or that the task clearly needs. Never change network settings (ports, DNS, firewall). Private git over HTTPS works through the egress proxy once the user has bound a secret to the host (basic scheme for GitHub-style hosts); never put tokens in URLs or commands.',
  },
  {
    key: 'batching',
    title: 'Batching tool calls',
    description: 'Which tool calls the agent may group in one turn.',
    defaultText:
      'Batching: independent read-only calls (several file reads, several downloads, several inspection commands) may share one turn. Dependent steps (download, then extract, then inspect), destructive commands (rm, chmod, chown on files you have not checked) and installs go one turn at a time.',
  },
  {
    key: 'routines',
    title: 'Scheduled and recurring work',
    description: 'How the agent handles anything scheduled or recurring.',
    defaultText:
      'Use the routines tool for anything scheduled or recurring; never use crontab or the computer for scheduling. In an unattended run you cannot create or resume routines.',
  },
];

/** The keys of {@link SYSTEM_GUIDANCE_SECTIONS}, in the same order. */
export const SYSTEM_GUIDANCE_KEYS: readonly string[] = SYSTEM_GUIDANCE_SECTIONS.map((s) => s.key);

/** Body of `PUT /v1/me/system-guidance/:key`: the user's replacement text (use DELETE to reset). */
export const PutSystemGuidance = z
  .object({ text: z.string().min(1).max(SYSTEM_GUIDANCE_MAX_CHARS) })
  .strict();
export type PutSystemGuidance = z.infer<typeof PutSystemGuidance>;

/** One section as the API returns it: `text` is the effective text (override or default). */
export const SystemGuidanceSection = z.object({
  key: z.string(),
  title: z.string(),
  description: z.string(),
  text: z.string(),
  defaultText: z.string(),
  customized: z.boolean(),
});
export type SystemGuidanceSection = z.infer<typeof SystemGuidanceSection>;

/** Response of `GET /v1/me/system-guidance`. */
export const SystemGuidanceList = z.object({ sections: z.array(SystemGuidanceSection) });
export type SystemGuidanceList = z.infer<typeof SystemGuidanceList>;
