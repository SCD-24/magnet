import { useEffect, useState } from 'react';
import type { Theme } from '@magnet/api-contract';
import { useTheme } from '../theme/ThemeProvider';

const OPTIONS: ReadonlyArray<{ value: Theme; label: string }> = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'auto', label: 'Auto' },
];

function readSystemDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function useSystemDark(): boolean {
  const [dark, setDark] = useState(readSystemDark);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setDark(mq.matches);
    update();
    if (typeof mq.addEventListener !== 'function') return undefined;
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return dark;
}

function ThemeSwatch({ value }: { value: Theme }) {
  return (
    <span className={`theme-swatch theme-swatch-${value}`} aria-hidden="true">
      <span className="theme-swatch-rail" />
      <span className="theme-swatch-main">
        <span className="theme-swatch-bar" />
        <span className="theme-swatch-line" />
      </span>
    </span>
  );
}

function ThemeOptions(props: { theme: Theme; onPick: (theme: Theme) => void }) {
  const { theme, onPick } = props;
  return (
    <fieldset className="settings-fieldset" aria-describedby="appearance-hint">
      <legend>Theme</legend>
      <div className="theme-cards">
        {OPTIONS.map(({ value, label }) => {
          const selected = theme === value;
          return (
            <label key={value} className="theme-card" data-selected={selected || undefined}>
              <ThemeSwatch value={value} />
              <span className="theme-card-head">
                <input
                  type="radio"
                  name="appearance-theme"
                  value={value}
                  checked={selected}
                  onChange={() => onPick(value)}
                />
                {label}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function AppearanceSection() {
  const { theme, setTheme, saving, error } = useTheme();
  const systemDark = useSystemDark();
  const resolved = systemDark ? 'dark' : 'light';
  return (
    <section id="appearance-theme" className="settings-section" aria-label="Appearance">
      <ThemeOptions theme={theme} onPick={setTheme} />
      <p id="appearance-hint" className="settings-help">
        {`Auto follows your device's light or dark setting (currently ${resolved}).`}
      </p>
      {saving && <p role="status">Saving…</p>}
      {error && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}
    </section>
  );
}
