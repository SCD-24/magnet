import type { IncomingMessage, ServerResponse } from 'node:http';

export const DEFAULT_PORT = 4010;
export const STATUS_OK = 200;
export const STATUS_CREATED = 201;
export const STATUS_ACCEPTED = 202;
export const STATUS_NO_CONTENT = 204;
export const STATUS_FOUND = 302;
export const STATUS_BAD_REQUEST = 400;
export const STATUS_UNAUTHORIZED = 401;
export const STATUS_NOT_FOUND = 404;
export const STATUS_CONFLICT = 409;
export const STATUS_UNPROCESSABLE = 422;

/** Port the mock listens on; also part of the issuer URL. */
export const PORT = Number(process.env.PORT ?? DEFAULT_PORT);
export const ORIGIN = `http://localhost:${PORT}`;
export const ISSUER = `${ORIGIN}/oidc`;

/** Handles a request; returns true when it answered. */
export type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

/**
 * Writes a JSON response.
 * @param res - the response.
 * @param status - HTTP status.
 * @param body - value to serialise.
 */
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * Writes a 302 redirect.
 * @param res - the response.
 * @param location - target URL.
 */
export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(STATUS_FOUND, { Location: location });
  res.end();
}

/**
 * Reads a request body as text.
 * @param req - the request.
 * @returns the body.
 */
export async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}
