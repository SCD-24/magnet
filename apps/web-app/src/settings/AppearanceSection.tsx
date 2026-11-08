import type { Theme } from '@magnet/api-contract';
import { useTheme } from '../theme/ThemeProvider';

const OPTIONS: ReadonlyArray<{ value: Theme; label: string }> = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'auto', label: 'Auto' },
];

function ThemeOptions(props: { theme: Theme; onPick: (theme: Theme) => void }) {
  const { theme, onPick } = props;
  return (
    <fieldset className="settings-fieldset" aria-describedby="appearance-hint">
      <legend>Theme</legend>
      {OPTIONS.map(({ value, label }) => (
        <label key={value} className="settings-radio">
          <input
            type="radio"
            name="appearance-theme"
            value={value}
            checked={theme === value}
            onChange={() => onPick(value)}
          />
          {label}
        </label>
      ))}
    </fieldset>
  );
}

/**
 * Appearance settings: a Light, Dark or Auto theme choice read from the theme context.
 * @returns the theme section.
 */
export function AppearanceSection() {
  const { theme, setTheme, saving, error } = useTheme();
  return (
    <section
      id="appearance-theme"
      className="settings-section"
      aria-labelledby="appearance-heading"
    >
      <h3 id="appearance-heading">Theme</h3>
      <ThemeOptions theme={theme} onPick={setTheme} />
      <p id="appearance-hint" className="settings-help">
        Auto follows your device&apos;s light or dark setting.
      </p>
      {saving && <p role="status">Saving...</p>}
      {error && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}
    </section>
  );
}
