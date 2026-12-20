import { FirstPartyToolSwitch, type FirstPartyToolSwitchProps } from './FirstPartyToolSwitch';

export type QuestionsSectionProps = Pick<
  FirstPartyToolSwitchProps,
  'api' | 'agentId' | 'onUnauthorized'
>;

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
