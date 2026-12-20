export const SKILLS_DESTINATION = 'internal:skills';

const SKILL_KEY_PATTERN = '^[a-z0-9][a-z0-9-]{0,63}$';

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
    propose: {
      description:
        'Draft a new skill, or a change to one of yours (kind update), for the user to review; nothing changes until they accept. Call it before your final reply when the user corrected how you work or you found a procedure worth repeating. Only in a task the user gave you directly.',
      destination: SKILLS_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            pattern: SKILL_KEY_PATTERN,
            description:
              'Key of the skill: a new key for kind new, the key of an existing skill for kind update.',
          },
          name: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            description: 'Short name of the skill.',
          },
          description: {
            type: 'string',
            minLength: 1,
            maxLength: 500,
            description: 'One sentence on when to use the skill.',
          },
          instructions: {
            type: 'string',
            minLength: 1,
            maxLength: 16000,
            description: 'The full instructions of the skill.',
          },
          kind: {
            type: 'string',
            enum: ['new', 'update'],
            description: 'new for a new skill, update for a change to an existing one.',
          },
        },
        required: ['key', 'name', 'description', 'instructions', 'kind'],
        additionalProperties: false,
      },
    },
  },
};

export const SKILLS_DESCRIPTION =
  'Load the full instructions of one of your skills by its key (read), or draft a new skill or a change to one for the user to review (propose). Your skills are listed in your environment.';

export const SKILLS_RISK_CLASSES: Record<string, string> = {
  read: 'read',
  propose: 'write-reversible',
};
