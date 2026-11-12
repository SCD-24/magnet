import type { Logger } from './logger.js';

const PLAINTEXT_PREFIX = 'http://';

/**
 * Startup check of gRPC peer URL settings: an http:// peer is plaintext, so it logs one
 * warning outside production and is refused when NODE_ENV is production. https:// and unset
 * values pass. Neither the warning nor the error carries the URL, only the setting name.
 * @param settings - gRPC peer URL settings by name (for example `{ REGISTRY_URL: config.REGISTRY_URL }`).
 * @param logger - logger used for the warning.
 * @throws Error naming the first http:// setting when NODE_ENV is production.
 */
export function checkPeerUrls(settings: Record<string, string | undefined>, logger: Logger): void {
  for (const [setting, url] of Object.entries(settings)) {
    if (url === undefined || !url.startsWith(PLAINTEXT_PREFIX)) continue;
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        `${setting} is not https while NODE_ENV=production; gRPC peers must use https with mTLS`,
      );
    }
    logger.warn(
      { event: 'grpc_peer_plaintext', setting },
      'gRPC peer URL is not https; the connection is not encrypted or mutually authenticated',
    );
  }
}
