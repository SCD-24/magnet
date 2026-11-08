import type { IncomingMessage, ServerResponse } from 'node:http';
import { STATUS_BAD_REQUEST, STATUS_OK, readBody, sendJson } from './http.js';

const PREFERENCES_PATH = '/v1/me/preferences';
const THEMES = ['auto', 'light', 'dark'];

let theme = 'auto';

/** Forgets the saved theme preference, restoring 'auto'. */
export function resetPreferences(): void {
  theme = 'auto';
}

function parseTheme(raw: string): string | undefined {
  try {
    const value = (JSON.parse(raw) as { theme?: unknown } | null)?.theme;
    return typeof value === 'string' && THEMES.includes(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function save(res: ServerResponse, raw: string): void {
  const next = parseTheme(raw);
  if (next === undefined) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_theme' });
    return;
  }
  theme = next;
  sendJson(res, STATUS_OK, { theme });
}

/**
 * Serves GET and PUT /v1/me/preferences with the theme kept in memory.
 * @param req - the request.
 * @param res - the response.
 * @param pathname - the request path.
 * @returns true when the route was handled.
 */
export function handlePreferences(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): boolean {
  if (pathname !== PREFERENCES_PATH) return false;
  if (req.method === 'GET') {
    sendJson(res, STATUS_OK, { theme });
    return true;
  }
  if (req.method !== 'PUT') return false;
  void readBody(req).then((raw) => save(res, raw));
  return true;
}
