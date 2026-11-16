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
  installed('git'),
  installed('rg', 'ripgrep'),
  installed('ctags', 'universal-ctags'),
  base('devflow'),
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
  'Your home folder (~) survives computer resets; everything outside it is restored from the image.',
  'Programs you started come back after a restart of the computer. If one did not, start the same program again in the task the platform wakes you with.',
  'Packages the user approved through install_packages are put back after a reset (at once, or when the user confirms), so check with dpkg -s before you ask for one again.',
  'You have no root and no sudo.',
  "System packages can only be installed with the computer tool's install_packages action, which always needs the user's approval.",
];

/**
 * The privilege facts for an agent the user has allowed exec_root, said in place of the
 * no-root fact of {@link VM_FACTS}.
 */
export const ROOT_FACTS: readonly string[] = [
  'exec and programs run without root and there is no sudo.',
  'The user has allowed exec_root for you: it runs one command as root, asks the user each time unless they skip approvals, and reaches apt mirrors only. Use it only for system changes exec cannot make.',
];
