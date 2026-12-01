import { FirstPartyToolSwitch, type FirstPartyToolSwitchProps } from './FirstPartyToolSwitch';

/** Props of QuestionsSection. */
export type QuestionsSectionProps = Pick<
  FirstPartyToolSwitchProps,
  'api' | 'agentId' | 'onUnauthorized'
>;

/**
 * Overview section with one switch that lets the agent ask the user questions (the `ask_user`
 * tool). Off by default; it is not given to existing agents. The switch appears once the agent's
 * tools are read; the heading and help line are always there.
 * @param props - backend, agent and unauthorized handler.
 * @returns the section.
 */
export function QuestionsSection(props: QuestionsSectionProps) {
  return (
    <section className="settings-section" aria-labelledby="questions-heading">
      <h3 id="questions-heading" tabIndex={-1} data-panel-section="questions">
        Questions
      </h3>
      <FirstPartyToolSwitch
        {...props}
        toolId="ask_user"
        label="Let this agent ask me questions"
        description="the questions setting"
      />
      <p className="settings-help">
        Lets this agent pause a task and ask you a question with options. It waits until you answer
        or the question expires. Questions show in the app. In Slack, Teams, email and text the
        agent asks in its reply instead.
      </p>
    </section>
  );
}
