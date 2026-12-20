import type { Logger } from './logger.js';

const PLAINTEXT_PREFIX = 'http://';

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
