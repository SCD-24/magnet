import { isUnsupported, isUnsupportedNow, UNSUPPORTED_TEXT } from './apiErrors';
import { resetSkewState, setSkew } from './version/skewState';

const GENERIC = { code: 'not_found', message: 'not found' };

afterEach(() => {
  resetSkewState();
});

describe('isUnsupported', () => {
  it.each([
    [501, {}],
    [501, null],
    [404, GENERIC],
    [404, { code: 'not_found' }],
  ])('holds for status %i %j while the server is older', (status, body) => {
    expect(isUnsupported('server_older', status, body)).toBe(true);
  });

  it.each([
    [404, { code: 'not_found', message: 'agent not found' }],
    [404, { code: 'unknown_skill', message: 'not found' }],
    [404, { code: 'vm_not_found' }],
    [404, null],
    [404, {}],
    [500, GENERIC],
    [409, {}],
  ])('does not hold for status %i %j', (status, body) => {
    expect(isUnsupported('server_older', status, body)).toBe(false);
  });

  it.each(['none', 'web_older'] as const)('never holds with skew %s', (skew) => {
    expect(isUnsupported(skew, 501, {})).toBe(false);
    expect(isUnsupported(skew, 404, GENERIC)).toBe(false);
  });

  it('isUnsupportedNow reads the session skew', () => {
    expect(isUnsupportedNow(501, {})).toBe(false);
    setSkew('server_older');
    expect(isUnsupportedNow(501, {})).toBe(true);
  });

  it('names the text', () => {
    expect(UNSUPPORTED_TEXT).toBe("Your server doesn't support this yet.");
  });
});
