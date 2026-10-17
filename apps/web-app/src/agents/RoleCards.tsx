import { useRef, type KeyboardEvent } from 'react';
import type { NewAgentRole } from '../api';
import { ROLE_OPTIONS, roleLogoSrc, type RoleOption } from './agentRoles';

const NEXT_KEYS = new Set(['ArrowRight', 'ArrowDown']);
const PREV_KEYS = new Set(['ArrowLeft', 'ArrowUp']);

/** Props of RoleCards. */
export interface RoleCardsProps {
  /** Id of the element that names the group. */
  labelledBy: string;
  value: NewAgentRole | null;
  disabled?: boolean;
  onChange: (role: NewAgentRole) => void;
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
  option: RoleOption;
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

/**
 * Role cards as one radio group: a single tab stop, arrow keys move and select.
 * @param props - group label id, selected role and change handler.
 * @returns the radio group.
 */
export function RoleCards({ labelledBy, value, disabled, onChange }: RoleCardsProps) {
  const group = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const target = arrowTarget(event.key, index, ROLE_OPTIONS.length);
    if (target === null) return;
    event.preventDefault();
    onChange(ROLE_OPTIONS[target].role);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[target]?.focus();
  };
  return (
    <div ref={group} role="radiogroup" aria-labelledby={labelledBy} className="role-cards">
      {ROLE_OPTIONS.map((option, index) => (
        <RoleCard
          key={option.role}
          option={option}
          checked={option.role === value}
          tabStop={option.role === value || (value === null && index === 0)}
          disabled={disabled}
          onSelect={() => onChange(option.role)}
          onKeyDown={(event) => onKeyDown(event, index)}
        />
      ))}
    </div>
  );
}
