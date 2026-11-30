import { useEffect } from 'react';
import { SLASH_LIST_ID, slashOptionId, type PickMode, type SlashControl } from './slashPopup';
import type { SlashCommand } from './types';

interface OptionProps {
  command: SlashCommand;
  index: number;
  selected: boolean;
  onPick: (command: SlashCommand, mode: PickMode) => void;
}

function Option({ command, index, selected, onPick }: OptionProps) {
  const aliases = command.aliases ?? [];
  return (
    <li
      id={slashOptionId(index)}
      role="option"
      className="mention-option slash-option"
      aria-selected={selected}
      onMouseDown={(event) => {
        event.preventDefault();
        onPick(command, 'run');
      }}
    >
      <span className="slash-option-name">{`/${command.name}`}</span>
      {command.argsHint !== undefined && (
        <span className="slash-option-args">{` ${command.argsHint}`}</span>
      )}
      {aliases.length > 0 && (
        <span className="slash-option-aliases">{` (also ${aliases.map((a) => `/${a}`).join(', ')})`}</span>
      )}
      <span className="slash-option-description">{command.description}</span>
    </li>
  );
}

/** Keeps the highlighted option visible while the arrow keys move through a long list. */
function useActiveInView(open: boolean, active: number): void {
  useEffect(() => {
    if (!open) return;
    document.getElementById(slashOptionId(active))?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active]);
}

/**
 * The listbox of commands above the composer box: name, argument hint, aliases and one line.
 * @param props - the control from useSlashPopup and what picking an option does.
 * @returns the list, or nothing while closed.
 */
export function SlashList({
  control,
  onPick,
}: {
  control: SlashControl;
  onPick: (command: SlashCommand, mode: PickMode) => void;
}) {
  const activeIndex = Math.min(control.active, control.options.length - 1);
  useActiveInView(control.open, activeIndex);
  if (!control.open) return null;
  return (
    <ul id={SLASH_LIST_ID} className="mention-list slash-list" role="listbox" aria-label="Commands">
      {control.options.map((command, index) => (
        <Option
          key={command.name}
          command={command}
          index={index}
          selected={index === activeIndex}
          onPick={onPick}
        />
      ))}
    </ul>
  );
}
