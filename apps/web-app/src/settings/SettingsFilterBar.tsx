import { useId, type ReactNode } from 'react';

export interface FilterOption<Id extends string = string> {
  readonly id: Id;
  readonly label: string;
  readonly count?: number;
}

export interface SettingsFilterBarProps<Id extends string = string> {
  searchLabel?: string;
  searchPlaceholder?: string;
  query?: string;
  onQueryChange?: (value: string) => void;
  filters?: ReadonlyArray<FilterOption<Id>>;
  activeFilter?: Id;
  onFilterChange?: (id: Id) => void;
  filterGroupLabel?: string;
  summary?: string;
  extra?: ReactNode;
}

function SearchBox({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="settings-filter-search">
      <label htmlFor={id} className="visually-hidden">
        {label}
      </label>
      <input
        id={id}
        type="search"
        className="input settings-filter-input"
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && value) {
            event.preventDefault();
            event.stopPropagation();
            onChange('');
          }
        }}
      />
      {value && (
        <button
          type="button"
          className="settings-filter-clear"
          aria-label={`Clear ${label.toLowerCase()}`}
          onClick={() => onChange('')}
        >
          ×
        </button>
      )}
    </div>
  );
}

function FilterChips<Id extends string>({
  filters,
  active,
  groupLabel,
  onSelect,
}: {
  filters: ReadonlyArray<FilterOption<Id>>;
  active: Id;
  groupLabel: string;
  onSelect: (id: Id) => void;
}) {
  return (
    <div className="skill-filters" role="group" aria-label={groupLabel}>
      {filters.map((option) => (
        <button
          key={option.id}
          type="button"
          className="button button-sm skill-filter"
          aria-pressed={active === option.id}
          onClick={() => onSelect(option.id)}
        >
          {option.label}
          {option.count !== undefined && (
            <span className="settings-filter-count" aria-hidden="true">
              {option.count}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

export function SettingsFilterBar<Id extends string = string>(props: SettingsFilterBarProps<Id>) {
  const hasSearch = props.query !== undefined && props.onQueryChange !== undefined;
  const hasFilters =
    props.filters !== undefined &&
    props.filters.length > 0 &&
    props.activeFilter !== undefined &&
    props.onFilterChange !== undefined;
  return (
    <div className="settings-filter-bar">
      {(hasSearch || props.extra) && (
        <div className="settings-filter-row">
          {hasSearch && (
            <SearchBox
              label={props.searchLabel ?? 'Filter'}
              placeholder={props.searchPlaceholder ?? 'Filter…'}
              value={props.query as string}
              onChange={props.onQueryChange as (value: string) => void}
            />
          )}
          {props.extra && <div className="settings-filter-extra">{props.extra}</div>}
        </div>
      )}
      {(hasFilters || props.summary) && (
        <div className="settings-filter-meta">
          {hasFilters && (
            <FilterChips
              filters={props.filters as ReadonlyArray<FilterOption<Id>>}
              active={props.activeFilter as Id}
              groupLabel={props.filterGroupLabel ?? 'Filter items'}
              onSelect={props.onFilterChange as (id: Id) => void}
            />
          )}
          {props.summary && <p className="settings-filter-summary">{props.summary}</p>}
        </div>
      )}
    </div>
  );
}
