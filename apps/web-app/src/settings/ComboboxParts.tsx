import { optionId, type ComboboxProps, type Item } from './comboboxModel';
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

interface ListboxProps {
  id: string;
  label: string;
  open: boolean;
  items: Item[];
  active?: Item;
  value: string;
  onPick: (item: Item) => void;
}

export function Listbox({ id, label, open, items, active, value, onPick }: ListboxProps) {
  return (
    <div
      id={`${id}-listbox`}
      role="listbox"
      aria-label={label}
      className="model-list"
      tabIndex={-1}
      onMouseDown={(event) => event.preventDefault()}
      hidden={!open}
    >
      {open &&
        items.map((item) => (
          <OptionRow
            key={`${item.value}|${item.label}`}
            id={optionId(id, items, item)}
            item={item}
            active={item === active}
            selected={item.value === value}
            onPick={() => onPick(item)}
          />
        ))}
    </div>
  );
}

export function ComboInput(props: ComboboxProps & { combo: ComboboxState; active?: Item }) {
  const { id, source, value, disabled, invalid, describedBy, placeholder } = props;
  const { nav, items, handlers } = props.combo;
  const activeId = props.active ? optionId(id, items, props.active) : undefined;
  const listId = `${id}-listbox`;
  const { ref, onMouseDown } = useDropdownInput({ nav, listId, activeId, value });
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
      placeholder={placeholder}
      disabled={disabled}
      value={nav.query ?? source.labelOf(value)}
      onMouseDown={onMouseDown}
      {...handlers}
    />
  );
}
