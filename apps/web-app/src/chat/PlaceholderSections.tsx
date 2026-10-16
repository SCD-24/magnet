import { useState } from 'react';
import { enabledPlaceholderSections, type PlaceholderSectionDef } from './placeholderSections';

interface ToggleProps {
  title: string;
  bodyId: string;
  open: boolean;
  onToggle: () => void;
}

function Toggle({ title, bodyId, open, onToggle }: ToggleProps) {
  return (
    <button
      type="button"
      className="placeholder-toggle"
      aria-expanded={open}
      aria-controls={bodyId}
      onClick={onToggle}
    >
      <span className="placeholder-chevron" aria-hidden="true" />
      {title}
    </button>
  );
}

function PlaceholderSection({ id, title, description }: PlaceholderSectionDef) {
  const [open, setOpen] = useState(false);
  const bodyId = `${id}-body`;
  return (
    <section
      className="settings-section placeholder-section"
      aria-labelledby={`${id}-heading`}
      data-testid={`placeholder-${id}`}
    >
      <h3 id={`${id}-heading`}>
        <Toggle title={title} bodyId={bodyId} open={open} onToggle={() => setOpen((v) => !v)} />
        <span className="placeholder-tag">Coming soon</span>
      </h3>
      <p id={bodyId} className="settings-help" hidden={!open}>
        {description}
      </p>
    </section>
  );
}

/**
 * Collapsible, control-free "Coming soon" sections (Routines, Computer) for the agent panel body.
 * @returns the enabled placeholder sections, collapsed initially.
 */
export function PlaceholderSections() {
  return (
    <>
      {enabledPlaceholderSections().map((section) => (
        <PlaceholderSection key={section.id} {...section} />
      ))}
    </>
  );
}
