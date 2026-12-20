import type { ComposerIO } from './composerCommands';
import type { CommandHost } from './useCommandHost';

const NO_COMPOSER: ComposerIO = {
  getText: () => '',
  setText: () => undefined,
  openFilePicker: () => false,
  focus: () => undefined,
  attached: () => ({ files: 0, commandPastes: 0 }),
};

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
