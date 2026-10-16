/**
 * Appearance settings: explains how the theme is chosen.
 * @returns the theme section.
 */
export function AppearanceSection() {
  return (
    <section
      id="appearance-theme"
      className="settings-section"
      aria-labelledby="appearance-heading"
    >
      <h3 id="appearance-heading">Theme</h3>
      <p className="settings-help">
        Magnet follows your device&apos;s light or dark setting; a manual theme switch is not
        available yet.
      </p>
    </section>
  );
}
