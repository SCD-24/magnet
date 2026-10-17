import { enabledPlaceholderSections, type PlaceholderSectionDef } from './placeholderSections';

function PlaceholderSection({ id, title, description }: PlaceholderSectionDef) {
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
    </section>
  );
}

/**
 * Control-free "Coming soon" sections (Routines, Computer) for the agent panel body: a heading,
 * one line of text and a badge, with no toggle.
 * @returns the enabled placeholder sections.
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
