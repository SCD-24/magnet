export interface VmBaseCommand {
  readonly command: string;
  readonly package: string | null;
}

const base = (command: string): VmBaseCommand => ({ command, package: null });
const installed = (command: string, pkg: string = command): VmBaseCommand => ({
  command,
  package: pkg,
});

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
  installed('git'),
  installed('rg', 'ripgrep'),
  installed('ctags', 'universal-ctags'),
  base('devflow'),
  installed('chromium'),
  base('open-browser'),
  installed('import', 'imagemagick'),
];

export const VM_NOT_INSTALLED: readonly string[] = [
  'gcc',
  'g++',
  'clang',
  'make',
  'cmake',
  'node',
  'npm',
  'docker',
  'podman',
  'playwright',
  'selenium',
  'sudo',
];

export const VM_FACTS: readonly string[] = [
  'Your desktop (Xvfb) is already running and DISPLAY is set for every exec command; start_program programs have no display unless you set display:true or desktop:true. Never install or start Xvfb.',
  'Your home folder (~) survives computer resets; everything outside it is restored from the image.',
  'Programs you started come back after a restart of the computer. If one did not, start the same program again in the task the platform wakes you with.',
  'Packages the user approved through install_packages are put back after a reset (at once, or when the user confirms), so check with dpkg -s before you ask for one again.',
  'You have no root and no sudo.',
  "System packages can only be installed with the computer tool's install_packages action, which always needs the user's approval.",
];

export const ROOT_FACTS: readonly string[] = [
  'exec and programs run without root and there is no sudo.',
  'The user has allowed exec_root for you: it runs one command as root, asks the user each time unless they skip approvals, and reaches apt mirrors only. Use it only for system changes exec cannot make.',
];
