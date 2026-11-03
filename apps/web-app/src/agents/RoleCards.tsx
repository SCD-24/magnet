import { useRef, type KeyboardEvent } from 'react';
import { roleLogoSrc, type StartOption } from './agentRoles';

const NEXT_KEYS = new Set(['ArrowRight', 'ArrowDown']);
const PREV_KEYS = new Set(['ArrowLeft', 'ArrowUp']);

/** Props of RoleCards. */
export interface RoleCardsProps {
  /** Id of the element that names the group. */
  labelledBy: string;
  /** The cards, in order: the user's agent definitions, then Start from scratch. */
  options: readonly StartOption[];
  /** Key of the picked card, or null. */
  value: string | null;
  disabled?: boolean;
  onChange: (key: string) => void;
}

/**
 * Index the arrow key moves to, wrapping at the ends; null for any other key.
 * @param key - the pressed key.
 * @param index - the current card.
 * @param count - number of cards.
 * @returns the target index or null.
 */
export function arrowTarget(key: string, index: number, count: number): number | null {
  if (NEXT_KEYS.has(key)) return (index + 1) % count;
  if (PREV_KEYS.has(key)) return (index + count - 1) % count;
  return null;
}

interface RoleCardProps {
  option: StartOption;
  checked: boolean;
  tabStop: boolean;
  disabled?: boolean;
  onSelect: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}

function RoleCard({ option, checked, tabStop, disabled, onSelect, onKeyDown }: RoleCardProps) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      tabIndex={tabStop ? 0 : -1}
      className="role-card"
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      <img className="role-card-logo" src={roleLogoSrc(option)} alt="" />
      <span className="role-card-text">
        <span className="role-card-name">{option.label}</span>
        <span className="role-card-desc">{option.description}</span>
      </span>
    </button>
  );
}

/** Arrow keys move focus and selection between the cards, wrapping at the ends. */
function useArrowKeys(options: readonly StartOption[], onChange: (key: string) => void) {
  const group = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const target = arrowTarget(event.key, index, options.length);
    if (target === null) return;
    event.preventDefault();
    onChange(options[target].key);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[target]?.focus();
  };
  return { group, onKeyDown };
}

/**
 * Definition cards as one radio group: a single tab stop, arrow keys move and select.
 * @param props - group label id, the cards, the picked key and change handler.
 * @returns the radio group.
 */
export function RoleCards({ labelledBy, options, value, disabled, onChange }: RoleCardsProps) {
  const { group, onKeyDown } = useArrowKeys(options, onChange);
  // The first card is the tab stop until a listed card is picked.
  const picked = options.some((option) => option.key === value);
  return (
    <div ref={group} role="radiogroup" aria-labelledby={labelledBy} className="role-cards">
      {options.map((option, index) => (
        <RoleCard
          key={option.key}
          option={option}
          checked={option.key === value}
          tabStop={option.key === value || (!picked && index === 0)}
          disabled={disabled}
          onSelect={() => onChange(option.key)}
          onKeyDown={(event) => onKeyDown(event, index)}
        />
      ))}
    </div>
  );
}
