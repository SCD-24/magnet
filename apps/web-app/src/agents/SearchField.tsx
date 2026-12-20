export interface SearchFieldProps {
  id: string;
  className: string;
  noun: string;
  value: string;
  onChange: (value: string) => void;
}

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
