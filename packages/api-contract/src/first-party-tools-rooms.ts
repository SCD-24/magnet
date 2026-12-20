export const ROOMS_DESTINATION = 'internal:rooms';

export const ROOMS_READ_DEFAULT_LIMIT = 20;
export const ROOMS_READ_MAX_LIMIT = 50;
export const ROOMS_POST_MAX_CHARS = 4000;

function roomsAction(
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = [],
): Record<string, unknown> {
  return {
    description,
    destination: ROOMS_DESTINATION,
    input_schema: { type: 'object', properties, required, additionalProperties: false },
  };
}

export const ROOMS_SCHEMA: Record<string, unknown> = {
  allowed_domains: [ROOMS_DESTINATION],
  actions: {
    list: roomsAction('List the rooms you are a member of, with their ids and titles.'),
    read: roomsAction(
      'Read recent messages of one of your rooms, oldest first. Each message has id, author, ' +
        'role, created_at and text. When older messages exist the result has a before cursor: ' +
        'pass it as before to read the page of older messages.',
      {
        room_id: { type: 'string', description: 'Id of one of your rooms, from list.' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: ROOMS_READ_MAX_LIMIT,
          description: `Most messages to return. Default ${ROOMS_READ_DEFAULT_LIMIT}.`,
        },
        before: {
          type: 'string',
          description: 'Message id: return only messages older than this one.',
        },
      },
      ['room_id'],
    ),
    post: roomsAction(
      'Post a message to one of your rooms, as you. Everyone in the room can see it, so post ' +
        'only what the user asked you to share there.',
      {
        room_id: { type: 'string', description: 'Id of one of your rooms, from list.' },
        text: {
          type: 'string',
          minLength: 1,
          maxLength: ROOMS_POST_MAX_CHARS,
          description: 'The message text.',
        },
      },
      ['room_id', 'text'],
    ),
  },
};

export const ROOMS_DESCRIPTION =
  'List the rooms you belong to, read their recent messages and post to them on demand. ' +
  'Limited to rooms you are a member of. Nothing is loaded automatically. ' +
  'Offered on one-to-one chat turns only: a turn in a room does not have this tool.';

export const ROOMS_RISK_CLASSES: Record<string, string> = {
  list: 'read',
  read: 'read',
  post: 'write-reversible',
};
