/** Destination of the `secrets` tool: the user's secret requests, served in-platform. */
export const SECRETS_DESTINATION = 'internal:secrets';

/** Pattern of a secret name, as the platform API and the model gateway accept it. */
export const SECRET_NAME_PATTERN = '^[a-z0-9-]{1,40}$';

/** Schemes a secret may be sent with, as the platform API and the model gateway accept them. */
export const SECRET_SCHEMES = ['bearer', 'basic', 'header'] as const;

/** Longest reason an agent may give for asking the user for a secret. */
const SECRET_REASON_MAX_LENGTH = 500;

/** Model-facing description of the `secrets` tool. */
export const SECRETS_DESCRIPTION =
  'Ask the user for a secret (such as an API key) pinned to one host, and list your secrets. You never see a value; once a secret is set, requests to its host from your computer carry it automatically.';

/** The `secrets` tool schema: `request` asks the user for a secret, `list` lists yours. */
export const SECRETS_SCHEMA: Record<string, unknown> = {
  allowed_domains: [SECRETS_DESTINATION],
  actions: {
    request: {
      description:
        'Ask the user to provide a secret (such as an API key) for one host. You never see the value: once the user sets it, requests to that host from your computer carry it automatically.',
      destination: SECRETS_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            pattern: SECRET_NAME_PATTERN,
            description: 'Short name of the secret.',
          },
          host: { type: 'string', description: 'The one host the secret may be sent to.' },
          scheme: {
            type: 'string',
            enum: [...SECRET_SCHEMES],
            description: 'How the secret is sent: a bearer token, basic auth, or a custom header.',
          },
          header: { type: 'string', description: 'Header name; only for the header scheme.' },
          username: { type: 'string', description: 'Username; only for the basic scheme.' },
          reason: {
            type: 'string',
            maxLength: SECRET_REASON_MAX_LENGTH,
            description: 'Why you need it, shown to the user.',
          },
        },
        required: ['name', 'host', 'scheme', 'reason'],
        additionalProperties: false,
      },
    },
    list: {
      description: 'List your secrets by name, host and status. Values are never shown.',
      destination: SECRETS_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
};

/** Risk class per `secrets` action. */
export const SECRETS_RISK_CLASSES: Record<string, string> = {
  request: 'write-reversible',
  list: 'read',
};
