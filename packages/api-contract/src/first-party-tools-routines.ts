/** Destination of the `routines` tool: the agent's own routines, served in-platform. */
export const ROUTINES_DESTINATION = 'internal:routines';

/** Longest routine name, as the platform API accepts. */
const ROUTINE_NAME_MAX = 120;
/** Longest routine prompt in characters, as the platform API accepts. */
const ROUTINE_PROMPT_MAX = 16384;

const NAME_PROPERTY = { type: 'string', minLength: 1, maxLength: ROUTINE_NAME_MAX };
const CRON_PROPERTY = {
  type: 'string',
  description: 'Five-field cron expression, for example 0 9 * * 1-5.',
};
const TIMEZONE_PROPERTY = {
  type: 'string',
  description: 'IANA timezone name, for example Europe/Berlin. Ask the user when unknown.',
};
const PROMPT_PROPERTY = {
  type: 'string',
  minLength: 1,
  maxLength: ROUTINE_PROMPT_MAX,
  description: 'The instruction the agent receives each time the routine fires.',
};
const DELIVERY_PROPERTY = {
  type: 'string',
  enum: ['chat', 'room', 'runs'],
  description:
    "Where each run's result is posted: chat (your chat with the user, the default), room (a " +
    'room you are in; set room_id) or runs (run history only).',
};
const ROOM_ID_PROPERTY = {
  type: 'string',
  minLength: 1,
  description: 'Id of the room to post results in. Required when delivery is room.',
};
const ROUTINE_ID_PROPERTY = { type: 'string', description: 'Id of one of your routines.' };

/** One `routines` action: a strict object over `properties`. */
function routinesAction(
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = [],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    description,
    destination: ROUTINES_DESTINATION,
    input_schema: { type: 'object', properties, required, additionalProperties: false, ...extra },
  };
}

const byId = { routine_id: ROUTINE_ID_PROPERTY };

/** The `routines` tool schema: every action is scoped to the calling agent's own routines. */
export const ROUTINES_SCHEMA: Record<string, unknown> = {
  allowed_domains: [ROUTINES_DESTINATION],
  actions: {
    list: routinesAction('List your routines with their schedule, prompt and next fire time.'),
    create: routinesAction(
      'Create a routine that runs a prompt on a cron schedule.',
      {
        name: NAME_PROPERTY,
        cron: CRON_PROPERTY,
        timezone: TIMEZONE_PROPERTY,
        prompt: PROMPT_PROPERTY,
        enabled: { type: 'boolean', description: 'Start enabled. Default true.' },
        delivery: DELIVERY_PROPERTY,
        room_id: ROOM_ID_PROPERTY,
      },
      ['name', 'cron', 'timezone', 'prompt'],
    ),
    update: routinesAction(
      'Change the name, schedule, timezone, prompt or delivery of one of your routines.',
      {
        ...byId,
        name: NAME_PROPERTY,
        cron: CRON_PROPERTY,
        timezone: TIMEZONE_PROPERTY,
        prompt: PROMPT_PROPERTY,
        delivery: DELIVERY_PROPERTY,
        room_id: ROOM_ID_PROPERTY,
      },
      ['routine_id'],
      { minProperties: 2 },
    ),
    pause: routinesAction('Pause one of your routines so it stops firing.', byId, ['routine_id']),
    resume: routinesAction('Resume one of your paused routines.', byId, ['routine_id']),
    delete: routinesAction('Delete one of your routines.', byId, ['routine_id']),
  },
};

/** Model-facing description of the `routines` tool. */
export const ROUTINES_DESCRIPTION =
  'The platform runs your routines unattended on a cron schedule. Use this tool to set up ' +
  'recurring work; never use crontab or the computer tool for that. Ask the user for their IANA ' +
  'timezone when you do not know it.';

/** Risk class per `routines` action. */
export const ROUTINES_RISK_CLASSES: Record<string, string> = {
  list: 'read',
  create: 'write-reversible',
  update: 'write-reversible',
  pause: 'write-reversible',
  resume: 'write-reversible',
  delete: 'write-irreversible',
};
