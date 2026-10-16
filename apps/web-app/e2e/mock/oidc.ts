import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ISSUER,
  STATUS_BAD_REQUEST,
  STATUS_OK,
  readBody,
  redirect,
  sendJson,
  type Handler,
} from './http.js';

export const ACCESS_TOKEN = 'e2e-access-token';
const EXPIRES_IN = 3600;
const SUBJECT = 'e2e-user';
const MS_PER_SECOND = 1000;

/** Nonce remembered per authorization code. */
const nonces = new Map<string, string | null>();

function discovery(): Record<string, unknown> {
  return {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    jwks_uri: `${ISSUER}/jwks`,
    end_session_endpoint: `${ISSUER}/logout`,
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
  };
}

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function idToken(clientId: string, nonce: string | null): string {
  const iat = Math.floor(Date.now() / MS_PER_SECOND);
  const claims = { iss: ISSUER, aud: clientId, sub: SUBJECT, iat, exp: iat + EXPIRES_IN };
  const payload = nonce ? { ...claims, nonce } : claims;
  return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(payload)}.`;
}

function authorize(res: ServerResponse, url: URL): void {
  const target = url.searchParams.get('redirect_uri');
  if (!target) return sendJson(res, STATUS_BAD_REQUEST, { error: 'invalid_request' });
  const code = randomUUID();
  nonces.set(code, url.searchParams.get('nonce'));
  const back = new URL(target);
  back.searchParams.set('code', code);
  back.searchParams.set('state', url.searchParams.get('state') ?? '');
  redirect(res, back.toString());
}

async function token(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const form = new URLSearchParams(await readBody(req));
  const code = form.get('code') ?? '';
  const nonce = nonces.get(code) ?? null;
  nonces.delete(code);
  sendJson(res, STATUS_OK, {
    access_token: ACCESS_TOKEN,
    token_type: 'Bearer',
    expires_in: EXPIRES_IN,
    scope: 'openid profile',
    id_token: idToken(form.get('client_id') ?? '', nonce),
  });
}

function logout(res: ServerResponse, url: URL): void {
  redirect(res, url.searchParams.get('post_logout_redirect_uri') ?? '/');
}

/**
 * Serves the stubbed OIDC provider under /oidc.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the provider.
 */
export const handleOidc: Handler = (req, res, url) => {
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /oidc/.well-known/openid-configuration') sendJson(res, STATUS_OK, discovery());
  else if (route === 'GET /oidc/authorize') authorize(res, url);
  else if (route === 'POST /oidc/token') void token(req, res);
  else if (route === 'GET /oidc/jwks') sendJson(res, STATUS_OK, { keys: [] });
  else if (route === 'GET /oidc/logout') logout(res, url);
  else return false;
  return true;
};
