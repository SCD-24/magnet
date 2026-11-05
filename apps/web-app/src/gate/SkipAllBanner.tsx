import type { MouseEvent } from 'react';
import { useSettingsOpener } from '../settingsOpener';
import { useGate } from './GateContext';

const LABEL = 'Skip all approvals is on';
/** `/settings#skip-all` opens the Account tab, where the section lives while the gate enforces. */
const SETTING_HREF = '/settings#skip-all';

/**
 * Shown in every chat while skip-all is on, above the scrolling list so it stays in view.
 * @returns the banner, or nothing.
 */
export function SkipAllBanner() {
  const { status } = useGate();
  const open = useSettingsOpener();
  if (status.mode !== 'enforce' || !status.skipAll) return null;
  const onClick = (event: MouseEvent): void => {
    if (!open) return;
    event.preventDefault();
    open({ tab: 'account', row: 'skip-all' });
  };
  return (
    <section className="gate-banner" aria-label={LABEL}>
      <p>
        Approvals are skipped for outside sites. Some actions still ask.{' '}
        <a href={SETTING_HREF} onClick={onClick}>
          Change this setting
        </a>
      </p>
    </section>
  );
}
