/** Destination of the `skills` tool: the agent's own skills, served in-platform. */
export const SKILLS_DESTINATION = 'internal:skills';

/** Pattern of a skill key, as the platform API accepts it. */
const SKILL_KEY_PATTERN = '^[a-z0-9][a-z0-9-]{0,63}$';

/** The `skills` tool schema: one read action that loads a skill's full instructions. */
export const SKILLS_SCHEMA: Record<string, unknown> = {
  allowed_domains: [SKILLS_DESTINATION],
  actions: {
    read: {
      description: 'Load the full instructions of one of your skills by its key.',
      destination: SKILLS_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            pattern: SKILL_KEY_PATTERN,
            description: 'Key of one of your skills.',
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
  },
};

/** Model-facing description of the `skills` tool. */
export const SKILLS_DESCRIPTION =
  'Load the full instructions of one of your skills by its key. Your skills are listed in your environment.';

/** Risk class per `skills` action. */
export const SKILLS_RISK_CLASSES: Record<string, string> = {
  read: 'read',
};
