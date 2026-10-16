/**
 * About section: a short description of Magnet.
 * @returns the about section.
 */
export function AboutSection() {
  return (
    <section id="about-app" className="settings-section" aria-labelledby="about-heading">
      <h3 id="about-heading">About Magnet</h3>
      <p className="settings-help">
        Chat with your agents, approve their actions and manage how they reach you.
      </p>
    </section>
  );
}
