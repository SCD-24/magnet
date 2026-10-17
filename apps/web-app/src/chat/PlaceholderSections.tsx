import { enabledPlaceholderSections, type PlaceholderSectionDef } from './placeholderSections';

function PlaceholderBlock({ id, title, description }: PlaceholderSectionDef) {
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
    </section>
  );
}

/**
 * One control-free "Coming soon" section, for its own agent panel tab.
 * @param props - id of the section ('routines').
 * @returns the section, or nothing when its flag is off.
 */
export function PlaceholderSection({ id }: { id: 'routines' }) {
  const section = enabledPlaceholderSections().find((def) => def.id === id);
  if (!section) return null;
  return <PlaceholderBlock {...section} />;
}

/**
 * Control-free "Coming soon" sections (Routines) for the agent panel body: a heading, one line of
 * text and a badge, with no toggle.
 * @returns the enabled placeholder sections.
 */
export function PlaceholderSections() {
  return (
    <>
      {enabledPlaceholderSections().map((section) => (
        <PlaceholderBlock key={section.id} {...section} />
      ))}
    </>
  );
}
