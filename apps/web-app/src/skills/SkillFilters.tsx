import type { SkillItem } from './skillsApi';

/** The filter a chip applies to the skill list. */
export type SkillFilter = 'all' | 'builtin' | 'own' | 'scoped';

const CHIPS: ReadonlyArray<{ filter: SkillFilter; label: string }> = [
  { filter: 'all', label: 'All' },
  { filter: 'builtin', label: 'Built-in' },
  { filter: 'own', label: 'Yours' },
  { filter: 'scoped', label: 'Limited to one agent' },
];

/**
 * Whether a skill passes a filter.
 * @param skill - the skill.
 * @param filter - the active filter.
 * @returns true when the skill is listed.
 */
export function matchesFilter(skill: SkillItem, filter: SkillFilter): boolean {
  if (filter === 'builtin') return skill.builtin;
  if (filter === 'own') return !skill.builtin;
  if (filter === 'scoped') return Boolean(skill.scope_agent_id);
  return true;
}

/** Props of SkillFilters. */
export interface SkillFiltersProps {
  active: SkillFilter;
  onChange: (filter: SkillFilter) => void;
}

/**
 * Filter chips above the skill list, as toggle buttons.
 * @param props - the active filter and its change handler.
 * @returns the chip group.
 */
export function SkillFilters({ active, onChange }: SkillFiltersProps) {
  return (
    <div className="skill-filters" role="group" aria-label="Filter skills">
      {CHIPS.map(({ filter, label }) => (
        <button
          key={filter}
          type="button"
          className="button button-sm skill-filter"
          aria-pressed={active === filter}
          onClick={() => onChange(filter)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
