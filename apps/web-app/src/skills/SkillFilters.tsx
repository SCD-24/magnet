import type { SkillItem } from './skillsApi';

export type SkillFilter = 'all' | 'builtin' | 'own' | 'scoped';
export type SkillStatusFilter = 'all' | 'on' | 'off' | 'customized';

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

export function matchesStatus(skill: SkillItem, status: SkillStatusFilter): boolean {
  if (status === 'on') return skill.defaultEnabled !== false;
  if (status === 'off') return skill.defaultEnabled === false;
  if (status === 'customized') return skill.customized;
  return true;
}

export function matchesSkillQuery(skill: SkillItem, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const hay = [
    skill.name,
    skill.key,
    skill.description,
    skill.instructions,
    skill.scope_agent_name ?? '',
  ]
    .join(' ')
    .toLowerCase();
  return query
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => hay.includes(term));
}

export interface SkillFiltersProps {
  active: SkillFilter;
  onChange: (filter: SkillFilter) => void;
  counts?: Partial<Record<SkillFilter, number>>;
}

export function SkillFilters({ active, onChange, counts }: SkillFiltersProps) {
  return (
    <div className="skill-filters" role="group" aria-label="Filter skills">
      {CHIPS.map(({ filter, label }) => {
        const count = counts?.[filter];
        return (
          <button
            key={filter}
            type="button"
            className="button button-sm skill-filter"
            aria-pressed={active === filter}
            onClick={() => onChange(filter)}
          >
            {label}
            {count !== undefined && (
              <span className="settings-filter-count" aria-hidden="true">
                {count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
