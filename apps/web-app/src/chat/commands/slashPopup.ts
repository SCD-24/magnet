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

/** Id of the command listbox, which the textarea controls while it is open. */
export const SLASH_LIST_ID = 'composer-commands';

/** How a command is picked: Tab completes its name; Enter or a click runs it when it can. */
export type PickMode = 'complete' | 'run';

/** The commands a composer offers. */
export interface SlashSource {
  surface: Surface;
  registry: CommandRegistry;
}

/**
 * Id of one option of the command listbox.
 * @param index - the option's position.
 * @returns the element id.
 */
export function slashOptionId(index: number): string {
  return `${SLASH_LIST_ID}-${String(index)}`;
}

/**
 * The partial command name before the caret, offered only while the command name is the whole
 * draft ('/' and no whitespace): picking one then replaces or clears nothing else the user wrote.
 * @param text - the composer text.
 * @param caret - the caret position.
 * @returns the name typed so far (empty after a lone '/'), or null when no name is being typed.
 */
export function slashQueryAt(text: string, caret: number): string | null {
  if (caret < 1 || !text.startsWith('/') || text.startsWith('//') || /\s/.test(text)) return null;
  return text.slice(1, caret);
}

/**
 * Whether a command needs arguments before it can run: it has a hint not wrapped in '[ ]'.
 * @param command - the command.
 * @returns true when picking it should complete its name instead of running it.
 */
export function needsArgs(command: SlashCommand): boolean {
  const hint = command.argsHint?.trim() ?? '';
  return hint !== '' && !hint.startsWith('[');
}

/**
 * The composer text with the typed name replaced by the command's, the arguments kept.
 * @param text - the composer text, starting with '/'.
 * @param command - the picked command.
 * @returns '/name ' followed by whatever came after the typed name.
 */
export function completedText(text: string, command: SlashCommand): string {
  const rest = text.replace(/^\/\S*/, '');
  return `/${command.name}${/^\s/.test(rest) ? rest : ` ${rest}`}`;
}

/** What Composer needs from the command popup. */
export interface SlashControl {
  options: readonly SlashCommand[];
  active: number;
  open: boolean;
  /** Call with the text and caret after a change or click. */
  onCaret: (text: string, caret: number) => void;
  /** Moves, closes or picks in the open list; true when the key was consumed. */
  onKeyDown: (
    event: KeyboardEvent,
    pick: (command: SlashCommand, mode: PickMode) => void,
  ) => boolean;
  /** Puts '/name ' in the composer, caret after the name and space. */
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

/** Puts the caret after the completed name once the controlled textarea shows the new text. */
function useCaret(value: string, input: RefObject<HTMLTextAreaElement | null>) {
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caret.current === null) return;
    input.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [value, input]);
  return caret;
}

/** Completes a command's name in the box and puts the caret after it. */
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

/** The query and the text it was read from: once the text changes another way, it is stale. */
interface Query {
  name: string | null;
  text: string;
}

const CLOSED: Query = { name: null, text: '' };

function useOptions(source: SlashSource | undefined, value: string) {
  const [query, setQuery] = useState<Query>(CLOSED);
  const [active, setActive] = useState(0);
  // A draft, example prompt or command that replaced the text closes the list.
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
    // Shift+Enter is a newline and Shift+Tab moves focus back, as without the list.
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

/**
 * Command autocomplete for a textarea: a draft that is only '/' and a partial name offers the
 * surface's commands whose name or an alias starts with it, until whitespace is typed.
 * @param source - the registry and surface; undefined disables the popup.
 * @param value - current text.
 * @param setValue - replaces the text.
 * @param input - the textarea, to place the caret after a completion.
 * @returns state and handlers.
 */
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
