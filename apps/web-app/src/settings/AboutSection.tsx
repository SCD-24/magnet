/**
 * About section: a short description of Magnet.
 * @returns the about section.
 */
export function AboutSection() {
  return (
    <>
      <section id="about-app" className="settings-section" aria-labelledby="about-heading">
        <h3 id="about-heading">About Magnet</h3>
        <p className="settings-help">
          Chat with your agents, approve their actions and manage how they reach you.
        </p>
      </section>
      <UpdateSteps />
    </>
  );
}

/** How a self-hosted stack is brought up to date, matching the README's self-host steps. */
function UpdateSteps() {
  return (
    <section id="about-update" className="settings-section" aria-labelledby="about-update-heading">
      <h3 id="about-update-heading">How to update</h3>
      <p className="settings-help">With Docker Compose, from your Magnet checkout:</p>
      <ol className="settings-help">
        <li>Pull the new code, for example with git pull.</li>
        <li>
          Rebuild and restart with <code>docker compose up -d --build</code>.
        </li>
      </ol>
      <p className="settings-help">With Kubernetes, redeploy the new image.</p>
    </section>
  );
}
