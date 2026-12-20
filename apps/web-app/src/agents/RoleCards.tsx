import { GENERAL_SETUP_KEY } from '@magnet/api-contract/setups';
import { useRef, type KeyboardEvent } from 'react';
import { roleLogoSrc, type StartOption } from './agentRoles';

const NEXT_KEYS = new Set(['ArrowRight', 'ArrowDown']);
const PREV_KEYS = new Set(['ArrowLeft', 'ArrowUp']);

export interface RoleCardsProps {
  labelledBy: string;
  options: readonly StartOption[];
  value: string | null;
  disabled?: boolean;
  onChange: (key: string) => void;
  setupTitles?: Readonly<Record<string, string>>;
}

export function arrowTarget(key: string, index: number, count: number): number | null {
  if (NEXT_KEYS.has(key)) return (index + 1) % count;
  if (PREV_KEYS.has(key)) return (index + count - 1) % count;
  return null;
}

interface RoleCardProps {
  option: StartOption;
  setupTitle?: string;
  checked: boolean;
  tabStop: boolean;
  disabled?: boolean;
  onSelect: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}

function RoleCard(props: RoleCardProps) {
  const { option, setupTitle, checked, tabStop, disabled, onSelect, onKeyDown } = props;
  const showSetup = setupTitle !== undefined && option.setupKey !== GENERAL_SETUP_KEY;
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
        {showSetup && <span className="role-card-desc">{`Setup: ${setupTitle}`}</span>}
      </span>
    </button>
  );
}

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

export function RoleCards(props: RoleCardsProps) {
  const { labelledBy, options, value, disabled, onChange, setupTitles } = props;
  const { group, onKeyDown } = useArrowKeys(options, onChange);
  const picked = options.some((option) => option.key === value);
  return (
    <div ref={group} role="radiogroup" aria-labelledby={labelledBy} className="role-cards">
      {options.map((option, index) => (
        <RoleCard
          key={option.key}
          option={option}
          setupTitle={setupTitles?.[option.setupKey]}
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
