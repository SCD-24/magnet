import {
  MEMORY_DESTINATION,
  RETRIEVAL_SOURCES,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  SEARCH_QUERY_MAX,
} from './retrieval.js';

/**
 * The `memory` tool schema: `search` looks through the agent's memory, older conversation, shared
 * files and skills. Its only allowed domain is the internal destination.
 */
export const MEMORY_SCHEMA: Record<string, unknown> = {
  allowed_domains: [MEMORY_DESTINATION],
  actions: {
    search: {
      description:
        'Search what you remember, older conversation, shared files and your skills by meaning or keyword. Always name the sources to search. Results from history and files count as outside content, so later changes may then need approval; results from memory and skills do not. A result is a snippet with a reference; read the source for the whole text.',
      destination: MEMORY_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            maxLength: SEARCH_QUERY_MAX,
            description: 'What to look for, in plain words or keywords.',
          },
          sources: {
            type: 'array',
            minItems: 1,
            maxItems: RETRIEVAL_SOURCES.length,
            uniqueItems: true,
            items: { type: 'string', enum: [...RETRIEVAL_SOURCES] },
            description:
              'Where to search: memory (what you remember), history (older conversation), files (shared files), skills (your skills). Name each source once.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: SEARCH_LIMIT_MAX,
            description: `Most results to return. Default ${String(SEARCH_LIMIT_DEFAULT)}.`,
          },
        },
        required: ['query', 'sources'],
        additionalProperties: false,
      },
    },
  },
};

/** Model-facing description of the `memory` tool. */
export const MEMORY_DESCRIPTION =
  'Search what you remember, older conversation, shared files and your skills by meaning or keyword (search). Each result is a snippet with a reference to its source.';

/** Risk class per `memory` action. */
export const MEMORY_RISK_CLASSES: Record<string, string> = {
  search: 'read',
};
