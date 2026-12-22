export const DECISION_TOOL_ID = 'decision';

export const DECISION_DESTINATION = 'internal:decision';

export const DECISION_TEXT_MAX = 1000;
export const DECISION_THREAD_MAX = 50;

export const DECISION_SCHEMA: Record<string, unknown> = {
  allowed_domains: [DECISION_DESTINATION],
  actions: {
    record: {
      description:
        'Record one decision you and the user agreed in this thread, so it is kept verbatim when the thread is compacted. At most 1,000 characters; at most 50 per thread.',
      destination: DECISION_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            minLength: 1,
            maxLength: DECISION_TEXT_MAX,
            description: 'The decision, in plain words, as agreed.',
          },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
};

export const DECISION_DESCRIPTION =
  'Lets this agent keep the decisions you agree in a thread word for word, so they survive when the thread is compacted.';

export const DECISION_RISK_CLASSES: Record<string, string> = {
  record: 'write-reversible',
};
