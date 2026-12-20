import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
  type TextareaHTMLAttributes,
} from 'react';

const LIST_ID = 'composer-mentions';
const TOKEN = /(^|\s)@(?<query>[a-z0-9-]*)$/i;
const ANY_MENTION = /(^|\s)@[a-z0-9-]+/i;

export function hasMention(text: string): boolean {
  return ANY_MENTION.test(text);
}

interface Token {
  start: number;
  end: number;
  query: string;
}

function tokenAt(text: string, caret: number): Token | null {
  const match = TOKEN.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match.groups?.query ?? '';
  return { start: caret - query.length - 1, end: caret, query };
}

function optionId(index: number): string {
  return `${LIST_ID}-${String(index)}`;
}

export interface MentionControl {
  options: readonly string[];
  active: number;
  open: boolean;
  choose: (handle: string) => void;
  onCaret: (text: string, caret: number) => void;
  onKeyDown: (event: KeyboardEvent) => boolean;
  inputProps: TextareaHTMLAttributes<HTMLTextAreaElement>;
}

type KeyAction = 'next' | 'prev' | 'close' | 'choose';

const KEY_ACTIONS: Readonly<Record<string, KeyAction>> = {
  ArrowDown: 'next',
  ArrowUp: 'prev',
  Escape: 'close',
  Enter: 'choose',
  Tab: 'choose',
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

function useMentionOptions(handles: readonly string[] | undefined) {
  const [token, setToken] = useState<Token | null>(null);
  const [active, setActive] = useState(0);
  const query = token?.query.toLowerCase() ?? '';
  const options = token && handles ? handles.filter((h) => h.toLowerCase().startsWith(query)) : [];
  const onCaret = (text: string, at: number): void => {
    setToken(handles ? tokenAt(text, at) : null);
    setActive(0);
  };
  return { token, setToken, active, setActive, options, onCaret };
}

type OptionsState = ReturnType<typeof useMentionOptions>;

function useKeys(state: OptionsState, choose: (handle: string) => void) {
  const { options, active, setActive, setToken } = state;
  const last = options.length - 1;
  return (event: KeyboardEvent): boolean => {
    const action =
      options.length > 0 && !event.nativeEvent.isComposing ? KEY_ACTIONS[event.key] : undefined;
    if (!action) return false;
    if (action === 'close') setToken(null);
    else if (action === 'choose') choose(options[Math.min(active, last)]);
    else setActive((active + (action === 'next' ? 1 : -1) + options.length) % options.length);
    event.preventDefault();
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
    'aria-controls': open ? LIST_ID : undefined,
    'aria-activedescendant': open ? optionId(activeIndex) : undefined,
  };
}

export function useMentions(
  handles: readonly string[] | undefined,
  value: string,
  setValue: (text: string) => void,
  input: RefObject<HTMLTextAreaElement | null>,
): MentionControl {
  const caret = useCaret(value, input);
  const state = useMentionOptions(handles);
  const { token, setToken, active, options, onCaret } = state;
  const choose = (handle: string): void => {
    if (!token) return;
    const inserted = `@${handle} `;
    caret.current = token.start + inserted.length;
    setValue(value.slice(0, token.start) + inserted + value.slice(token.end));
    setToken(null);
    input.current?.focus();
  };
  const onKeyDown = useKeys(state, choose);
  const open = options.length > 0;
  const activeIndex = Math.min(active, options.length - 1);
  const inputProps = inputAttributes(handles !== undefined, open, activeIndex);
  return { options, active, open, choose, onCaret, onKeyDown, inputProps };
}

export function MentionList({ control }: { control: MentionControl }) {
  if (!control.open) return null;
  return (
    <ul id={LIST_ID} className="mention-list" role="listbox" aria-label="Mention a member">
      {control.options.map((handle, index) => (
        <li
          key={handle}
          id={optionId(index)}
          role="option"
          className="mention-option"
          aria-selected={index === control.active}
          onMouseDown={(event) => {
            event.preventDefault();
            control.choose(handle);
          }}
        >
          @{handle}
        </li>
      ))}
    </ul>
  );
}
