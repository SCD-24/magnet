import { enabledPlaceholderSections, type PlaceholderSectionDef } from './placeholderSections';

interface SectionProps extends PlaceholderSectionDef {
  /** Adds a 'Shared files' link to the Computer section. */
  onOpenSharedFiles?: () => void;
}

function PlaceholderSection({ id, title, description, onOpenSharedFiles }: SectionProps) {
  return (
    <section
      className="settings-section placeholder-section"
      aria-labelledby={`${id}-heading`}
      data-testid={`placeholder-${id}`}
    >
      <div className="placeholder-head">
        <h3 id={`${id}-heading`}>{title}</h3>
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
 * Control-free "Coming soon" sections (Routines, Computer) for the agent panel body: a heading,
 * one line of text and a badge, with no toggle.
 * @param props - optional callback; when given the Computer section links to Shared files.
 * @returns the enabled placeholder sections.
 */
export function PlaceholderSections({ onOpenSharedFiles }: { onOpenSharedFiles?: () => void }) {
  return (
    <>
      {enabledPlaceholderSections().map((section) => (
        <PlaceholderSection key={section.id} {...section} onOpenSharedFiles={onOpenSharedFiles} />
      ))}
    </>
  );
}
