/** Props of {@link SearchField}. */
export interface SearchFieldProps {
  id: string;
  /** Class of the wrapper, next to `field`. */
  className: string;
  /** What is searched, for the hidden label ("agents"). */
  noun: string;
  value: string;
  onChange: (value: string) => void;
}

/**
 * A search box above a list. Escape clears the text first and only then reaches the panel.
 * @param props - the id, wrapper class, what is searched, the text and the change handler.
 * @returns the field.
 */
export function SearchField(props: SearchFieldProps) {
  const { id, className, noun, value, onChange } = props;
  return (
    <div className={className + ' field'}>
      <label htmlFor={id} className="visually-hidden">
        {'Search ' + noun}
      </label>
      <input
        id={id}
        type="search"
        placeholder={'Search ' + noun + '…'}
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
    </div>
  );
}
