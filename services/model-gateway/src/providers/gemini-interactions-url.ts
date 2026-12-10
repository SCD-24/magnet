/** The only host the Gemini API key is ever sent to. */
export const GEMINI_API_HOST = 'generativelanguage.googleapis.com';

/** Default Gemini Interactions API origin. */
export const DEFAULT_GEMINI_ORIGIN = `https://${GEMINI_API_HOST}`;

/** Hosts a development or test stub may use instead of Google (the key never leaves the machine). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Fixed message: the offending value is never echoed. */
const INVALID_BASE_URL =
  'GEMINI_INTERACTIONS_BASE_URL must be https://generativelanguage.googleapis.com or a loopback address';

function parse(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new Error(INVALID_BASE_URL);
  }
}

function isGeminiOrigin(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    url.hostname === GEMINI_API_HOST &&
    url.port === '' &&
    url.pathname === '/'
  );
}

function isLoopback(url: URL): boolean {
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(url.hostname)
  );
}

/**
 * Validate the base URL the Gemini api key is sent to: the Google API origin itself, or a
 * loopback address (dev and test stubs). Anything else (another host, credentials, a query or a
 * fragment in the URL) is refused so a misconfiguration can never send the key elsewhere.
 * @param raw - the configured base URL.
 * @returns the base URL without a trailing slash.
 * @throws Error with a fixed message when the URL is not acceptable.
 */
export function validateGeminiOrigin(raw: string): string {
  const url = parse(raw);
  const bare = url.username === '' && url.password === '' && url.search === '' && url.hash === '';
  if (!bare || !(isGeminiOrigin(url) || isLoopback(url))) throw new Error(INVALID_BASE_URL);
  return raw.replace(/\/+$/, '');
}

/**
 * Whether a base URL passes {@link validateGeminiOrigin}.
 * @param raw - the configured base URL.
 * @returns true when acceptable.
 */
export function isValidGeminiOrigin(raw: string): boolean {
  try {
    validateGeminiOrigin(raw);
    return true;
  } catch {
    return false;
  }
}

/** Model ids put in a request: lowercase letters, digits, dots, dashes, underscores. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Whether a string is a plausible Gemini model id (no slash, colon, whitespace or other
 * character that could alter a request path or body structure).
 * @param model - the model id.
 * @returns true when safe to send.
 */
export function isValidGeminiModelId(model: string): boolean {
  return MODEL_ID.test(model);
}
