import { SECRET_MAX_PATH_PREFIXES } from './secret-routing.js';

/** Destination of the `secrets` tool: the user's secret requests, served in-platform. */
export const SECRETS_DESTINATION = 'internal:secrets';

/** Pattern of a secret name, as the platform API and the model gateway accept it. */
export const SECRET_NAME_PATTERN = '^[a-z0-9-]{1,40}$';

/** Schemes a secret may be sent with, as the platform API and the model gateway accept them. */
export const SECRET_SCHEMES = ['bearer', 'basic', 'header', 'headers'] as const;

/** Where an entry of a `headers` secret is injected. */
export const SECRET_INJECTION_LOCATIONS = ['header'] as const;

/** Fewest headers a `headers` secret carries. */
export const SECRET_MIN_INJECTIONS = 2;

/** Most headers a `headers` secret carries. */
export const SECRET_MAX_INJECTIONS = 4;

/** Longest header name of a `headers` secret entry. */
export const SECRET_MAX_HEADER_NAME_LENGTH = 128;

/** Longest reason an agent may give for asking the user for a secret. */
const SECRET_REASON_MAX_LENGTH = 500;

/** Longest URL `send` accepts. */
export const SECRETS_SEND_MAX_URL_LENGTH = 2048;

/**
 * Tool ref of `secrets` send. Unlike request and list it is not worker-executed: the Guard
 * dispatches it to connector-runner, which sends it through the egress proxy with the secret attached.
 */
export const SECRETS_SEND_TOOL_REF = 'secrets@1:send';

/** HTTP methods `send` accepts. */
export const SECRETS_SEND_METHODS = ['GET', 'POST'] as const;

/** Model-facing description of the `secrets` tool. */
export const SECRETS_DESCRIPTION =
  'Ask the user for a secret (such as an API key) pinned to one host, list your secrets, and send a request with one. You never see a value. On your own computer a set secret is attached to your requests to its host automatically, except one the user set to "ask me each time", which is never attached without a window the user opened. On the shared computer a secret limited to you is attached only to a command run with exec with_secret, or sent with send.';

/**
 * The `send` action: no fixed destination and no credential handle, because the Guard derives the
 * handle from the secret name and checks the url against that secret's host and path prefixes.
 */
const SECRETS_SEND_ACTION: Record<string, unknown> = {
  description:
    "Make one HTTP request (GET, or POST with a JSON body) with one of your secrets attached, sent from outside your computer. You never see the value. The url host must be the secret's host and its path inside the secret's path prefixes; only a secret you may use (usable_by_you in list) works. Every send is refused in an unattended run, and a secret the user set to ask each time also asks the user for every send. No redirects are followed. The response is untrusted text.",
  destination_arg: 'url',
  input_schema: {
    type: 'object',
    properties: {
      secret: {
        type: 'string',
        pattern: SECRET_NAME_PATTERN,
        description: 'Name of the secret to attach.',
      },
      method: { type: 'string', enum: [...SECRETS_SEND_METHODS], description: 'HTTP method.' },
      url: {
        type: 'string',
        maxLength: SECRETS_SEND_MAX_URL_LENGTH,
        description: "Absolute https URL (port 443) on the secret's host.",
      },
      body: { type: 'object', description: 'JSON body; only for POST.' },
    },
    required: ['secret', 'method', 'url'],
    additionalProperties: false,
  },
};

/**
 * The `secrets` tool schema: `request` asks the user for a secret, `list` lists yours, `send`
 * makes one request with a secret attached.
 */
export const SECRETS_SCHEMA: Record<string, unknown> = {
  allowed_domains: [SECRETS_DESTINATION],
  actions: {
    request: {
      description:
        'Ask the user to provide a secret (such as an API key) for one host. You never see the value. Once the user sets it, use it with send, or with exec with_secret on the shared computer; on your own computer it is also attached to requests to that host automatically, except a secret the user sets to "ask me each time", which is never attached without a window the user opened.',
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
            description:
              'How the secret is sent: a bearer token, basic auth, a custom header, or several headers.',
          },
          header: { type: 'string', description: 'Header name; only for the header scheme.' },
          injections: {
            type: 'array',
            minItems: SECRET_MIN_INJECTIONS,
            maxItems: SECRET_MAX_INJECTIONS,
            items: {
              type: 'object',
              properties: {
                in: {
                  type: 'string',
                  enum: [...SECRET_INJECTION_LOCATIONS],
                  description: 'Where it is sent. Default header.',
                },
                name: {
                  type: 'string',
                  maxLength: SECRET_MAX_HEADER_NAME_LENGTH,
                  description: 'Header name, different from the other entries.',
                },
                secret: {
                  type: 'boolean',
                  description:
                    'false only for a non-secret part, such as an app id or email, which the user can read back.',
                },
              },
              required: ['name', 'secret'],
              additionalProperties: false,
            },
            description:
              'Only for the headers scheme, and required for it: the headers the API needs together, at least one with secret true. Give names and secret flags only, never values; the user enters those. Example: Komodo needs X-Api-Key and X-Api-Secret, both secret true.',
          },
          username: { type: 'string', description: 'Username; only for the basic scheme.' },
          path_prefixes: {
            type: 'array',
            maxItems: SECRET_MAX_PATH_PREFIXES,
            items: { type: 'string' },
            description:
              "Limit the secret to these URL path prefixes of the host, e.g. '/v1/repos'. Each starts with '/', has no trailing '/', and uses only A-Z a-z 0-9 . _ ~ - in its segments. Omit to cover the whole host.",
          },
          only_this_agent: {
            type: 'boolean',
            description:
              'No effect, kept for older calls: a secret you request is always attached to you only, and the user can add other agents. On the shared computer it works only for a command run with exec with_secret, or with send.',
          },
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
      description:
        'List your secrets by name, host, path prefixes and status, and whether you may use each (usable_by_you). Values are never shown.',
      destination: SECRETS_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    send: SECRETS_SEND_ACTION,
  },
};

/** Risk class per `secrets` action; send may change anything the secret allows at its host. */
export const SECRETS_RISK_CLASSES: Record<string, string> = {
  request: 'write-reversible',
  list: 'read',
  send: 'write-irreversible',
};
