import { useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import {
  filterEmbeddingOptions,
  formatEmbeddingDetail,
  nextOptionIndex,
  optionsForProvider,
} from './embeddingModelsModel';
import type { EmbeddingModelOption } from './knowledgeApi';

export interface EmbeddingModelComboboxProps {
  id: string;
  provider: string;
  unavailable?: boolean;
  value: string;
  models: EmbeddingModelOption[];
  loading: boolean;
  degraded: boolean;
  onChange: (model: string) => void;
}

interface Nav {
  open: boolean;
  filtering: boolean;
  active: number;
}

const CLOSED: Nav = { open: false, filtering: false, active: 0 };

interface NoteContext {
  provider: string;
  loading: boolean;
  open: boolean;
  shownCount: number;
  hidden: number;
  value: string;
  degraded: boolean;
  usingFallback: boolean;
  unavailable: boolean;
}

const DEGRADED_NOTE = 'Showing common models — live provider list unavailable.';

function statusNote(c: NoteContext): string {
  if (c.provider === '' || c.unavailable) return '';
  if (c.loading) return 'Loading models…';
  if (c.open && c.shownCount === 0 && c.value.trim() !== '') {
    return 'Custom model ID — press Save to use it.';
  }
  if (c.open && c.hidden > 0) {
    const more = `${c.hidden} more – keep typing to narrow the list.`;
    return c.degraded || c.usingFallback ? `${DEGRADED_NOTE} ${more}` : more;
  }
  return c.degraded || c.usingFallback ? DEGRADED_NOTE : '';
}

interface OptionRowProps {
  id: string;
  option: EmbeddingModelOption;
  active: boolean;
  selected: boolean;
  onPick: () => void;
}

function EmbeddingOptionRow({ id, option, active, selected, onPick }: OptionRowProps) {
  const detail = formatEmbeddingDetail(option);
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = row.current;
    if (active && el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [active]);
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- input handles keys via aria-activedescendant
    <div
      id={id}
      ref={row}
      role="option"
      aria-selected={selected}
      className="model-option"
      data-active={active || undefined}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onPick}
    >
      <span>{option.display_name}</span>
      {detail !== '' && (
        <>
          {' '}
          <span className="model-option-detail">{detail}</span>
        </>
      )}
    </div>
  );
}

function handleComboKey(
  event: KeyboardEvent<HTMLInputElement>,
  nav: Nav,
  shown: EmbeddingModelOption[],
  openList: () => void,
  pick: (model: string) => void,
  setNav: (next: Nav) => void,
): void {
  if (event.key === 'Escape' && nav.open) {
    event.preventDefault();
    event.stopPropagation();
    return setNav(CLOSED);
  }
  if (event.key === 'Enter' && nav.open && shown.length > 0) {
    event.preventDefault();
    const chosen = shown[nav.active];
    return chosen ? pick(chosen.model) : setNav(CLOSED);
  }
  if (!nav.open && event.key === 'ArrowDown') {
    event.preventDefault();
    return openList();
  }
  const next = nav.open ? nextOptionIndex(event.key, nav.active, shown.length) : null;
  if (next === null) return;
  event.preventDefault();
  setNav({ ...nav, active: next });
}

function EmbeddingListbox({
  id,
  open,
  shown,
  activeIndex,
  value,
  onPick,
}: {
  id: string;
  open: boolean;
  shown: EmbeddingModelOption[];
  activeIndex: number;
  value: string;
  onPick: (model: string) => void;
}) {
  return (
    <div
      id={`${id}-listbox`}
      role="listbox"
      aria-label="Model"
      className="model-list"
      hidden={!open}
    >
      {open &&
        shown.map((option, index) => (
          <EmbeddingOptionRow
            key={option.model}
            id={`${id}-option-${index}`}
            option={option}
            active={index === activeIndex}
            selected={option.model === value}
            onPick={() => onPick(option.model)}
          />
        ))}
    </div>
  );
}

function useEmbeddingCombobox(props: EmbeddingModelComboboxProps) {
  const { provider, unavailable = false, value, models, loading, degraded, onChange } = props;
  const [nav, setNav] = useState<Nav>(CLOSED);
  const { options, usingFallback } = useMemo(
    () =>
      unavailable
        ? { options: [], usingFallback: false }
        : optionsForProvider(models, provider, loading),
    [models, provider, loading, unavailable],
  );
  const { shown, hidden } = useMemo(
    () => filterEmbeddingOptions(options, nav.filtering ? value : ''),
    [options, nav.filtering, value],
  );
  const open = nav.open && provider !== '' && shown.length > 0;
  const note = statusNote({
    provider,
    loading,
    open: nav.open,
    shownCount: shown.length,
    hidden,
    value,
    degraded,
    usingFallback,
    unavailable,
  });
  const openList = (): void => {
    if (provider === '' || nav.open) return;
    const at = options.findIndex((o) => o.model === value);
    setNav({ open: true, filtering: false, active: Math.max(at, 0) });
  };
  const pick = (model: string): void => {
    onChange(model);
    setNav(CLOSED);
  };
  const onInput = (event: ChangeEvent<HTMLInputElement>): void => {
    const typed = event.target.value;
    onChange(typed);
    const wanted = typed.trim().toLowerCase();
    const { shown: matches } = filterEmbeddingOptions(options, typed);
    const exact = matches.findIndex((o) => o.model.toLowerCase() === wanted);
    setNav({ open: true, filtering: true, active: exact });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void =>
    handleComboKey(event, nav, shown, openList, pick, setNav);
  return {
    open,
    shown,
    activeIndex: nav.active,
    note,
    pick,
    inputHandlers: {
      onFocus: openList,
      onClick: openList,
      onBlur: () => setNav(CLOSED),
      onChange: onInput,
      onKeyDown,
    },
  };
}

export function EmbeddingModelCombobox(props: EmbeddingModelComboboxProps) {
  const { id, unavailable = false, value } = props;
  const combo = useEmbeddingCombobox(props);
  const statusId = `${id}-status`;
  const activeId =
    combo.open && combo.shown[combo.activeIndex] ? `${id}-option-${combo.activeIndex}` : undefined;
  return (
    <div className="field model-combobox">
      <label htmlFor={id}>Model</label>
      <input
        id={id}
        type="text"
        role="combobox"
        autoComplete="off"
        disabled={unavailable}
        placeholder="Search or enter a model…"
        aria-expanded={combo.open}
        aria-controls={`${id}-listbox`}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        aria-describedby={combo.note !== '' ? statusId : undefined}
        value={value}
        {...combo.inputHandlers}
      />
      <EmbeddingListbox
        id={id}
        open={combo.open}
        shown={combo.shown}
        activeIndex={combo.activeIndex}
        value={value}
        onPick={combo.pick}
      />
      <p id={statusId} aria-live="polite" className="settings-help">
        {combo.note}
      </p>
    </div>
  );
}
