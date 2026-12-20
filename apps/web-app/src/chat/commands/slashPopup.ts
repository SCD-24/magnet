import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
  type TextareaHTMLAttributes,
} from 'react';
import type { CommandRegistry } from './registry';
import type { SlashCommand, Surface } from './types';

export const SLASH_LIST_ID = 'composer-commands';

export type PickMode = 'complete' | 'run';

export interface SlashSource {
  surface: Surface;
  registry: CommandRegistry;
}

export function slashOptionId(index: number): string {
  return `${SLASH_LIST_ID}-${String(index)}`;
}

export function slashQueryAt(text: string, caret: number): string | null {
  if (caret < 1 || !text.startsWith('/') || text.startsWith('//') || /\s/.test(text)) return null;
  return text.slice(1, caret);
}

export function needsArgs(command: SlashCommand): boolean {
  const hint = command.argsHint?.trim() ?? '';
  return hint !== '' && !hint.startsWith('[');
}

export function completedText(text: string, command: SlashCommand): string {
  const rest = text.replace(/^\/\S*/, '');
  return `/${command.name}${/^\s/.test(rest) ? rest : ` ${rest}`}`;
}

export interface SlashControl {
  options: readonly SlashCommand[];
  active: number;
  open: boolean;
  onCaret: (text: string, caret: number) => void;
  onKeyDown: (
    event: KeyboardEvent,
    pick: (command: SlashCommand, mode: PickMode) => void,
  ) => boolean;
  complete: (command: SlashCommand) => void;
  close: () => void;
  inputProps: TextareaHTMLAttributes<HTMLTextAreaElement>;
}

type KeyAction = 'next' | 'prev' | 'close' | PickMode;

const KEY_ACTIONS: Readonly<Record<string, KeyAction>> = {
  ArrowDown: 'next',
  ArrowUp: 'prev',
  Escape: 'close',
  Enter: 'run',
  Tab: 'complete',
};

function useCaret(value: string, input: RefObject<HTMLTextAreaElement | null>) {
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caret.current === null) return;
    input.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [value, input]);
  return caret;
}

function useComplete(
  value: string,
  setValue: (text: string) => void,
  input: RefObject<HTMLTextAreaElement | null>,
  close: () => void,
) {
  const caret = useCaret(value, input);
  return (command: SlashCommand): void => {
    caret.current = `/${command.name} `.length;
    setValue(completedText(value, command));
    close();
    input.current?.focus();
  };
}

interface Query {
  name: string | null;
  text: string;
}

const CLOSED: Query = { name: null, text: '' };

function useOptions(source: SlashSource | undefined, value: string) {
  const [query, setQuery] = useState<Query>(CLOSED);
  const [active, setActive] = useState(0);
  const name = query.text === value ? query.name : null;
  const options = source && name !== null ? source.registry.match(name, source.surface) : [];
  const onCaret = (text: string, caret: number): void => {
    setQuery({ name: source ? slashQueryAt(text, caret) : null, text });
    setActive(0);
  };
  return { options, active, setActive, onCaret, close: () => setQuery(CLOSED) };
}

type OptionsState = ReturnType<typeof useOptions>;

function keyHandler(state: OptionsState): SlashControl['onKeyDown'] {
  const { options, active, setActive, close } = state;
  return (event, pick) => {
    const open = options.length > 0 && !event.nativeEvent.isComposing && !event.shiftKey;
    const action = open ? KEY_ACTIONS[event.key] : undefined;
    if (!action) return false;
    event.preventDefault();
    if (action === 'close') close();
    else if (action === 'next' || action === 'prev') {
      const step = action === 'next' ? 1 : -1;
      setActive((active + step + options.length) % options.length);
    } else pick(options[Math.min(active, options.length - 1)], action);
    return true;
  };
}

function inputAttributes(
  enabled: boolean,
  open: boolean,
  activeIndex: number,
): TextareaHTMLAttributes<HTMLTextAreaElement> {
  if (!enabled) return {};
  return {
    'aria-autocomplete': 'list',
    'aria-controls': open ? SLASH_LIST_ID : undefined,
    'aria-activedescendant': open ? slashOptionId(activeIndex) : undefined,
  };
}

export function useSlashPopup(
  source: SlashSource | undefined,
  value: string,
  setValue: (text: string) => void,
  input: RefObject<HTMLTextAreaElement | null>,
): SlashControl {
  const state = useOptions(source, value);
  const { options, active, onCaret, close } = state;
  const complete = useComplete(value, setValue, input, close);
  const open = options.length > 0;
  const activeIndex = Math.min(active, options.length - 1);
  const inputProps = inputAttributes(source !== undefined, open, activeIndex);
  return {
    options,
    active,
    open,
    onCaret,
    onKeyDown: keyHandler(state),
    complete,
    close,
    inputProps,
  };
}
