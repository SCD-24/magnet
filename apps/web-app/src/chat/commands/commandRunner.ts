import type { ComposerIO } from './composerCommands';
import type { CommandHost } from './useCommandHost';

/** A composer stand-in for a command run from elsewhere in the UI: it has no text to change. */
const NO_COMPOSER: ComposerIO = {
  getText: () => '',
  setText: () => undefined,
  openFilePicker: () => false,
  focus: () => undefined,
  attached: () => ({ files: 0, commandPastes: 0 }),
};

/**
 * Runs a registered command from a control outside the composer (e.g. a reply's menu item), with
 * its notices in the open thread like a typed one.
 * @param host - the pane's command host.
 * @param name - the command name, without the '/'.
 * @returns the run, taking the argument text; undefined when the surface has no such command.
 */
export function commandRunner(
  host: CommandHost,
  name: string,
): ((argText: string) => void) | undefined {
  const { registry, surface } = host.composer;
  const command = registry.find(name, surface);
  if (!command) return undefined;
  return (text) => {
    const args = { text, raw: text };
    host.composer.execute({
      resolution: { kind: 'command', command, args },
      text: '',
      io: NO_COMPOSER,
    });
  };
}
