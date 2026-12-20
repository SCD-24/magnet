const LINKEDIN_JOBS_HOST = 'www.linkedin.com';
const LINKEDIN_JOBS_SEARCH_DESTINATION = `https://${LINKEDIN_JOBS_HOST}/jobs-guest/jobs/api/seeMoreJobPostings/search`;
const LINKEDIN_JOBS_POSTING_DESTINATION = `https://${LINKEDIN_JOBS_HOST}/jobs-guest/jobs/api/jobPosting`;
const LINKEDIN_JOBS_MAX_LIMIT = 25;

export const RESOLVE_LINK_SCHEMA: Record<string, unknown> = {
  allowed_domains: ['*'],
  actions: {
    resolve: {
      description:
        'GET one URL and return the final target without following a redirect to another host. ' +
        'Parses the LinkedIn lnkd.in interstitial to the link it points at.',
      destination_arg: 'url',
      max_redirects: 3,
      input_schema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Absolute http or https URL to resolve.' },
        },
        required: ['url'],
        additionalProperties: false,
      },
    },
  },
};

export const LINKEDIN_JOBS_SCHEMA: Record<string, unknown> = {
  allowed_domains: [LINKEDIN_JOBS_HOST],
  actions: {
    search: {
      description:
        'Search public LinkedIn job postings and return title, company, location and URL.',
      destination: LINKEDIN_JOBS_SEARCH_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          keywords: { type: 'string', description: 'Job title or skills to search for.' },
          location: { type: 'string', description: 'Place to search in.' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: LINKEDIN_JOBS_MAX_LIMIT,
            description: `Most results to return, 1 to ${LINKEDIN_JOBS_MAX_LIMIT}.`,
          },
          start: {
            type: 'integer',
            minimum: 0,
            description: 'Result offset to start from, for paging. Default 0.',
          },
        },
        required: ['keywords'],
        additionalProperties: false,
      },
    },
    read: {
      description: 'Read one public LinkedIn job posting by URL or job id and return its text.',
      destination: LINKEDIN_JOBS_POSTING_DESTINATION,
      input_schema: {
        type: 'object',
        properties: {
          job_url: {
            type: 'string',
            description: `A LinkedIn job URL (https://${LINKEDIN_JOBS_HOST}/jobs/view/<id> or the slugged form) or the numeric job id.`,
          },
        },
        required: ['job_url'],
        additionalProperties: false,
      },
    },
  },
};
