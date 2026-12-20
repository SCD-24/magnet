export const GEMINI_API_HOST = 'generativelanguage.googleapis.com';

export const DEFAULT_GEMINI_ORIGIN = `https://${GEMINI_API_HOST}`;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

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

export function validateGeminiOrigin(raw: string): string {
  const url = parse(raw);
  const bare = url.username === '' && url.password === '' && url.search === '' && url.hash === '';
  if (!bare || !(isGeminiOrigin(url) || isLoopback(url))) throw new Error(INVALID_BASE_URL);
  return raw.replace(/\/+$/, '');
}

export function isValidGeminiOrigin(raw: string): boolean {
  try {
    validateGeminiOrigin(raw);
    return true;
  } catch {
    return false;
  }
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidGeminiModelId(model: string): boolean {
  return MODEL_ID.test(model);
}
