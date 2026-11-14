/**
 * Facts about the agent VM image (`deploy/docker/agent-vm.Dockerfile`), the source of the
 * generated environment description agents receive. Not user-editable. The command list is
 * mirrored in `fixtures/vm-base-commands.json` (read by the Rust image tests) and kept in sync
 * by `agent-environment.test.ts`; `infra/agent-vm-environment.test.ts` checks it against the Dockerfile.
 */

/** A command agents may rely on. */
export interface VmBaseCommand {
  readonly command: string;
  /** Package the Dockerfile installs explicitly; null when no explicit install provides it. */
  readonly package: string | null;
}

const base = (command: string): VmBaseCommand => ({ command, package: null });
const installed = (command: string, pkg: string = command): VmBaseCommand => ({
  command,
  package: pkg,
});

/** Every command present in the built image. */
export const VM_BASE_COMMANDS: readonly VmBaseCommand[] = [
  ...[
    'bash',
    'sh',
    'ps',
    'top',
    'df',
    'du',
    'uname',
    'hostname',
    'ls',
    'find',
    'grep',
    'cat',
    'head',
    'tail',
    'cp',
    'mv',
    'rm',
    'mkdir',
    'chmod',
    'chown',
    'tar',
    'gzip',
  ].map(base),
  installed('zip'),
  installed('unzip'),
  installed('nano'),
  installed('curl'),
  installed('wget'),
  ...['python3', 'dpkg', 'apt-cache', 'dpkg-deb'].map(base),
  installed('Xvfb', 'xvfb'),
  installed('xdotool'),
  installed('chromium'),
  base('open-browser'),
  installed('import', 'imagemagick'),
];

/** Tools that are deliberately absent from the image. */
export const VM_NOT_INSTALLED: readonly string[] = [
  'gcc',
  'g++',
  'clang',
  'make',
  'cmake',
  'git',
  'node',
  'npm',
  'docker',
  'podman',
  'playwright',
  'selenium',
  'sudo',
];

/** Short statements about the VM that agents have got wrong without them. */
export const VM_FACTS: readonly string[] = [
  'Your desktop (Xvfb) is already running and DISPLAY is set for every exec command; start_program programs have no display unless you set display:true or desktop:true. Never install or start Xvfb.',
  'Your home folder /home survives computer resets; everything outside it is restored from the image on a reset.',
  'You have no root and no sudo.',
  "System packages can only be installed with the computer tool's install_packages action, which always needs the user's approval.",
  'The computer tool has a wait_for action that waits until text appears or disappears on screen; its input actions report whether the screen changed and which element has focus.',
  'start_program with keep_awake_minutes keeps the VM awake past your task until a check; answer it with keep_program_awake or stop_program, or the VM sleeps and the program freezes.',
  'To wait for a program or for time to pass, call wake_when and end your turn instead of sleeping in exec; you are started again when it fires.',
  'Chromium is installed but not running; open-browser starts it on your desktop through start_program with desktop:true.',
];
