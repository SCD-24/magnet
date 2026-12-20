import { z } from 'zod';

export const SYSTEM_GUIDANCE_MAX_CHARS = 4000;

export interface SystemGuidanceDefinition {
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly defaultText: string;
}

export const SYSTEM_GUIDANCE_SECTIONS: readonly SystemGuidanceDefinition[] = [
  {
    key: 'computer_use',
    title: 'Using the computer',
    description: 'How the agent chooses between commands, reading the screen and screenshots.',
    defaultText:
      'Prefer exec for commands that finish, start_program for long-running programs, and ui_tree to read the screen; use screenshot for visual context or to verify an outcome. wait_for waits until given text appears or disappears on screen; move, click, type, key, scroll and set_value report whether the screen changed and what is focused. Do not read a file again, or run a command again, when its output is already in this conversation and nothing has changed since.',
  },
  {
    key: 'installing_software',
    title: 'Installing software',
    description: 'How the agent installs packages and apps that are not on its computer.',
    defaultText: [
      'Never run apt-get, apt install or dpkg -i through exec: exec has no root, so they always fail.',
      "For a Debian package, call the computer tool's install_packages action with only the package names you need; the user approves every install on a card.",
      "install_packages cannot install a downloaded .deb file or software that is not in Debian's repositories.",
      'For an app that is not in Debian, follow the install-non-debian-app skill.',
      'Do not work around a missing tool by downloading binaries the user did not ask for.',
    ].join(' '),
  },
  {
    key: 'files_and_sharing',
    title: 'Files and sharing',
    description: 'Where the agent keeps files and how it sends them to the user.',
    defaultText:
      'Work in your home folder; keep repositories, build caches, node_modules and archives there, never in /shared. Write drafts and intermediate files to the scratch folder of your task, and put only finished work in shared folders: inside /shared that is your own folder, or in a room the room folder (your environment names these folders). Keep short status updates, reviews and PR notes in chat, memory or GitHub rather than standalone files; put short-lived cross-agent handoffs in a tmp subfolder (which expires automatically after 7 days), and update durable docs in place instead of creating versioned copies. Never write to system directories. Chat replies are text only: to send a picture, save it in your own folder or the room folder and put ![short description](<folder>/<name>.png) in your reply, where <folder> is the full /shared path of that folder (no spaces in the name); never claim to have sent an image that was not saved. To share what is on your screen, capture it with ImageMagick: `import -window root <folder>/<name>.png`.',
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
      'Batching: independent read-only calls (several file reads, several downloads, several inspection commands) may share one turn. Dependent steps (download, then extract, then inspect), destructive commands (rm, chmod, chown on files you have not checked) and installs go one turn at a time. Keep the text you write before a tool call to one line saying what you are doing; put longer explanations in your final reply.',
  },
  {
    key: 'routines',
    title: 'Scheduled and recurring work',
    description: 'How the agent handles anything scheduled or recurring.',
    defaultText:
      'Use the routines tool for anything scheduled or recurring; never use crontab or the computer for scheduling.',
  },
];

export const SYSTEM_GUIDANCE_KEYS: readonly string[] = SYSTEM_GUIDANCE_SECTIONS.map((s) => s.key);

export const PutSystemGuidance = z
  .object({ text: z.string().min(1).max(SYSTEM_GUIDANCE_MAX_CHARS) })
  .strict();
export type PutSystemGuidance = z.infer<typeof PutSystemGuidance>;

export const SystemGuidanceSection = z.object({
  key: z.string(),
  title: z.string(),
  description: z.string(),
  text: z.string(),
  defaultText: z.string(),
  customized: z.boolean(),
});
export type SystemGuidanceSection = z.infer<typeof SystemGuidanceSection>;

export const SystemGuidanceList = z.object({ sections: z.array(SystemGuidanceSection) });
export type SystemGuidanceList = z.infer<typeof SystemGuidanceList>;
