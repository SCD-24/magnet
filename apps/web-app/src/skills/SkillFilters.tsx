import type { SkillItem } from './skillsApi';

export type SkillFilter = 'all' | 'builtin' | 'own' | 'scoped';

const CHIPS: ReadonlyArray<{ filter: SkillFilter; label: string }> = [
  { filter: 'all', label: 'All' },
  { filter: 'builtin', label: 'Built-in' },
  { filter: 'own', label: 'Yours' },
  { filter: 'scoped', label: 'Limited to one agent' },
];

export function matchesFilter(skill: SkillItem, filter: SkillFilter): boolean {
  if (filter === 'builtin') return skill.builtin;
  if (filter === 'own') return !skill.builtin;
  if (filter === 'scoped') return Boolean(skill.scope_agent_id);
  return true;
}

export interface SkillFiltersProps {
  active: SkillFilter;
  onChange: (filter: SkillFilter) => void;
}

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
