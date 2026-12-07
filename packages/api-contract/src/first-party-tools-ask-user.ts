import { QUESTION_MAX_OPTIONS, QUESTION_OPTION_ID_MAX } from '@magnet/runtime-contracts';

/** Tool id of the `ask_user` tool. */
export const ASK_USER_TOOL_ID = 'ask_user';

/** Internal destination of the `ask_user` tool: no network host. */
export const ASK_USER_DESTINATION = 'internal:ask_user';

/**
 * Bounds of the question.asked payload (packages/runtime-contracts/src/question-events.ts) that it
 * does not export. A test checks them against questionAskedPayloadSchema.
 */
export const ASK_USER_QUESTION_MAX = 2000;
/** Longest option label, as question-events.ts LABEL_MAX. */
export const ASK_USER_LABEL_MAX = 200;
/** Longest option description, as question-events.ts DESCRIPTION_MAX. */
export const ASK_USER_DESCRIPTION_MAX = 500;
/** Longest time to live, in minutes: QUESTION_TTL_MAX_MINUTES of the agent worker (one week). */
export const ASK_USER_TTL_MAX_MINUTES = 10_080;
/** Time to live when the model sets none: QUESTION_TTL_DEFAULT_MINUTES of the agent worker. */
export const ASK_USER_TTL_DEFAULT_MINUTES = 1440;

/**
 * The `ask_user` tool schema: `ask` puts one option question to the user and the task waits for
 * the answer. Its only allowed domain is the internal destination.
 */
export const ASK_USER_SCHEMA: Record<string, unknown> = {
  allowed_domains: [ASK_USER_DESTINATION],
  actions: {
    ask: {
      description:
        'Ask the user one question with options to choose from. Use it only when you cannot go on without the user and a wrong guess would cost them work or cannot be undone. Do not ask what you can find out yourself or what the user already said. Give 2 to 6 short options (a few words each, no numbering), one question per call, and never put secrets in it. The task pauses until the user answers or the question expires; the answer comes back as the tool result.',
      destination: ASK_USER_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            minLength: 1,
            maxLength: ASK_USER_QUESTION_MAX,
            description: 'The question, in plain words.',
          },
          options: {
            type: 'array',
            minItems: 1,
            maxItems: QUESTION_MAX_OPTIONS,
            items: {
              type: 'object',
              properties: {
                id: {
                  type: 'string',
                  minLength: 1,
                  maxLength: QUESTION_OPTION_ID_MAX,
                  description: 'Short id of the option, unique in this question.',
                },
                label: {
                  type: 'string',
                  minLength: 1,
                  maxLength: ASK_USER_LABEL_MAX,
                  description: 'What the user sees on the option.',
                },
                description: {
                  type: 'string',
                  maxLength: ASK_USER_DESCRIPTION_MAX,
                  description: 'Optional line that explains the option.',
                },
              },
              required: ['id', 'label'],
              additionalProperties: false,
            },
            description: 'The choices: give 2 to 6 short options, each with its own id.',
          },
          multiple: {
            type: 'boolean',
            description: 'Set true to let the user choose more than one option. Default false.',
          },
          ttl_minutes: {
            type: 'integer',
            minimum: 1,
            maximum: ASK_USER_TTL_MAX_MINUTES,
            description: `Minutes until the question expires, 1 to ${String(ASK_USER_TTL_MAX_MINUTES)}. Default ${String(ASK_USER_TTL_DEFAULT_MINUTES)}.`,
          },
        },
        required: ['question', 'options'],
        additionalProperties: false,
      },
    },
  },
};

/**
 * Description of the `ask_user` tool, shown as the help line of its switch on the tools pages
 * (the #958 design spec, section 1). The wording for the model is the `ask` action description.
 */
export const ASK_USER_DESCRIPTION =
  'Lets this agent pause a task and ask you a question with options. It waits until you answer or the question expires. Questions show in the app. In Slack, Teams, email and text the agent asks in its reply instead.';

/** Risk class per `ask_user` action. */
export const ASK_USER_RISK_CLASSES: Record<string, string> = {
  ask: 'write-reversible',
};
