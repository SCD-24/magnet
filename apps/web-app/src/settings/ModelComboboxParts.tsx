import { optionId, type ComboboxProps, type Item, type View } from './comboboxModel';
import type { ComboboxState } from './useCombobox';
import { useDropdownInput } from './useDropdownInput';

interface OptionRowProps {
  id: string;
  item: Item;
  active: boolean;
  selected: boolean;
  onPick: () => void;
}

function OptionRow({ id, item, active, selected, onPick }: OptionRowProps) {
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- input handles keys via aria-activedescendant
    <div
      id={id}
      role="option"
      aria-selected={selected}
      aria-disabled={item.disabled}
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

interface ListboxProps {
  label: string;
  open: boolean;
  rows: RowProps;
  dropdown?: boolean;
}

export function Listbox({ label, open, rows, dropdown }: ListboxProps) {
  const { id, view } = rows;
  return (
    <div
      id={`${id}-listbox`}
      role="listbox"
      aria-label={label}
      className="model-list"
      tabIndex={dropdown ? -1 : undefined}
      onMouseDown={dropdown ? (event) => event.preventDefault() : undefined}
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

export function ComboInput(props: ComboboxProps & { combo: ComboboxState; active?: Item }) {
  const { id, source, value, disabled, invalid, describedBy, dropdown = false } = props;
  const { nav, view, handlers } = props.combo;
  const activeId = props.active ? optionId(id, view, props.active) : undefined;
  const listId = `${id}-listbox`;
  const dropdownInput = { enabled: dropdown, nav, listId, activeId, value };
  const { ref, onMouseDown } = useDropdownInput(dropdownInput);
  return (
    <input
      ref={ref}
      id={id}
      type="text"
      role="combobox"
      autoComplete="off"
      aria-expanded={nav.open}
      aria-controls={listId}
      aria-autocomplete="list"
      aria-activedescendant={activeId}
      aria-invalid={invalid}
      aria-describedby={describedBy}
      disabled={disabled}
      value={nav.query ?? source.labelOf(value)}
      onMouseDown={onMouseDown}
      {...handlers}
    />
  );
}
