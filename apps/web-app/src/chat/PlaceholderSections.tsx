import { enabledPlaceholderSections, type PlaceholderSectionDef } from './placeholderSections';

interface SectionProps extends PlaceholderSectionDef {
  /** Adds a 'Shared files' link to the Computer section. */
  onOpenSharedFiles?: () => void;
}

function PlaceholderBlock({ id, title, description, onOpenSharedFiles }: SectionProps) {
  return (
    <section
      className="settings-section placeholder-section"
      aria-labelledby={`${id}-heading`}
      data-testid={`placeholder-${id}`}
    >
      <div className="placeholder-head">
        <h3 id={`${id}-heading`} tabIndex={-1} data-panel-section={id}>
          {title}
        </h3>
        <span className="placeholder-tag">Coming soon</span>
      </div>
      <p className="settings-help">{description}</p>
      {id === 'computer' && onOpenSharedFiles && (
        <button type="button" className="button button-sm" onClick={onOpenSharedFiles}>
          Shared files
        </button>
      )}
    </section>
  );
}

/**
 * One control-free "Coming soon" section, for its own agent panel tab.
 * @param props - id of the section ('routines' or 'computer') and, for Computer, an optional Shared files callback.
 * @returns the section, or nothing when its flag is off.
 */
export function PlaceholderSection({
  id,
  onOpenSharedFiles,
}: {
  id: 'routines' | 'computer';
  onOpenSharedFiles?: () => void;
}) {
  const section = enabledPlaceholderSections().find((def) => def.id === id);
  if (!section) return null;
  return <PlaceholderBlock {...section} onOpenSharedFiles={onOpenSharedFiles} />;
}

/**
 * Control-free "Coming soon" sections (Routines, Computer) for the agent panel body: a heading,
 * one line of text and a badge, with no toggle.
 * @param props - optional callback; when given the Computer section links to Shared files.
 * @returns the enabled placeholder sections.
 */
export function PlaceholderSections({ onOpenSharedFiles }: { onOpenSharedFiles?: () => void }) {
  return (
    <>
      {enabledPlaceholderSections().map((section) => (
        <PlaceholderBlock key={section.id} {...section} onOpenSharedFiles={onOpenSharedFiles} />
      ))}
    </>
  );
}
