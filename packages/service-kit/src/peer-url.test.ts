import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from './logger.js';
import { checkPeerUrls } from './peer-url.js';

const PLAIN = 'http://agent-registry:4101';
const SECURE = 'https://agent-registry:4101';

function silentLogger() {
  const logger = createLogger('test', 'silent');
  return { logger, warn: vi.spyOn(logger, 'warn') };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('checkPeerUrls', () => {
  it('warns once per http:// setting outside production, naming the setting and not the URL', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const { logger, warn } = silentLogger();
    checkPeerUrls({ REGISTRY_URL: PLAIN, GUARD_URL: SECURE }, logger);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls[0]);
    expect(logged).toContain('REGISTRY_URL');
    expect(logged).not.toContain(PLAIN);
  });

  it('refuses an http:// setting in production, naming the setting and not the URL', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { logger } = silentLogger();
    let message = '';
    try {
      checkPeerUrls({ REGISTRY_URL: PLAIN }, logger);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('REGISTRY_URL');
    expect(message).not.toContain(PLAIN);
  });

  it('passes https:// and unset settings in production without a warning', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { logger, warn } = silentLogger();
    expect(() =>
      checkPeerUrls({ REGISTRY_URL: SECURE, GUARD_URL: undefined }, logger),
    ).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });
});
