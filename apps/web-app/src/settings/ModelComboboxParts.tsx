import { labelOf, optionId, type Item, type ModelComboboxProps, type View } from './comboboxModel';
import type { Combobox } from './useCombobox';

interface OptionRowProps {
  id: string;
  item: Item;
  active: boolean;
  selected: boolean;
  onPick: () => void;
}

function OptionRow({ id, item, active, selected, onPick }: OptionRowProps) {
  return (
    // Keyboard handling lives on the combobox input (aria-activedescendant); rows stay unfocusable.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- input handles keys via aria-activedescendant
    <div
      id={id}
      role="option"
      aria-selected={selected}
      className="model-option"
      data-active={active || undefined}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onPick}
    >
      <span>{item.label}</span>
      {item.detail && (
        <>
          {' '}
          <span className="model-option-detail">{item.detail}</span>
        </>
      )}
    </div>
  );
}

/** Props shared by every group of rows. */
export interface RowProps {
  id: string;
  view: View;
  active?: Item;
  value: string;
  onPick: (item: Item) => void;
}

function ItemRows({ items, ...p }: RowProps & { items: Item[] }) {
  return (
    <>
      {items.map((item) => (
        <OptionRow
          key={`${item.value}|${item.label}`}
          id={optionId(p.id, p.view, item)}
          item={item}
          active={item === p.active}
          selected={item.value === p.value}
          onPick={() => p.onPick(item)}
        />
      ))}
    </>
  );
}

/** The listbox with the lead rows and the provider groups. */
export function Listbox(props: { label: string; open: boolean; rows: RowProps }) {
  const { label, open, rows } = props;
  const { id, view } = rows;
  return (
    <div
      id={`${id}-listbox`}
      role="listbox"
      aria-label={label}
      className="model-list"
      hidden={!open}
    >
      {open && <ItemRows {...rows} items={view.lead} />}
      {open &&
        view.groups.map(([provider, items], index) => (
          <div key={provider} role="group" aria-labelledby={`${id}-group-${index}`}>
            <div id={`${id}-group-${index}`} className="model-group-label">
              {provider}
            </div>
            <ItemRows {...rows} items={items} />
          </div>
        ))}
    </div>
  );
}

/** The editable combobox input. */
export function ComboInput(props: ModelComboboxProps & { combo: Combobox; active?: Item }) {
  const { id, models, value, disabled, invalid, describedBy, combo, active } = props;
  const { nav, view, handlers } = combo;
  return (
    <input
      id={id}
      type="text"
      role="combobox"
      autoComplete="off"
      aria-expanded={nav.open}
      aria-controls={`${id}-listbox`}
      aria-autocomplete="list"
      aria-activedescendant={active ? optionId(id, view, active) : undefined}
      aria-invalid={invalid}
      aria-describedby={describedBy}
      disabled={disabled}
      value={nav.query ?? labelOf(models, value)}
      {...handlers}
    />
  );
}
