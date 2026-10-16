import { statusText, type ModelComboboxProps } from './comboboxModel';
import { ComboInput, Listbox } from './ModelComboboxParts';
import { useCombobox } from './useCombobox';

export type { ModelComboboxProps } from './comboboxModel';

/**
 * Searchable, provider-grouped model picker following the ARIA 1.2 editable combobox pattern.
 * @param props - label, catalogue, draft and saved pins, and the change handler.
 * @returns the combobox.
 */
export function ModelCombobox(props: ModelComboboxProps) {
  const { id, label, value } = props;
  const combo = useCombobox(props);
  const { nav, view, select } = combo;
  const active = nav.open ? view.flat[nav.active] : undefined;
  const rows = { id, view, active, value, onPick: select };
  return (
    <div className="field model-combobox">
      <label htmlFor={id}>{label}</label>
      <ComboInput {...props} combo={combo} active={active} />
      <Listbox label={label} open={nav.open} rows={rows} />
      <p role="status" className="settings-help">
        {nav.open ? statusText(view) : ''}
      </p>
    </div>
  );
}
